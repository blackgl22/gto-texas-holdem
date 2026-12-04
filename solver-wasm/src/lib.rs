//! WebAssembly FFI Entrypoint for `gto-solver-wasm`.
//! Zero-copy shared linear memory buffers allow TypeScript (`Node.js` & `Browser`) to write
//! 1,326-combo ranges directly into Wasm memory, step PCFR+ iterations under an exact wall-clock
//! time budget (`800ms ~ 10s`), and read out solved strategies & action EVs with minimal FFI calls.

pub mod cards;
pub mod evaluator;
pub mod isomorphism;
pub mod pcfr;
pub mod tree;

use std::sync::Mutex;

use cards::{card_tables, COMBO_COUNT};
use evaluator::{eval_tables, evaluate_mask64};
use pcfr::{solve_subgame_pcfr, SolveOutput, SolverSession, MAX_BRANCH_ACTIONS};
use tree::{build_subgame_tree, SubgameParams};

pub struct WasmIoState {
    pub board_buf: [u8; 5],
    pub range0_buf: [f32; COMBO_COUNT],
    pub range1_buf: [f32; COMBO_COUNT],
    pub out_action_kinds: [u8; MAX_BRANCH_ACTIONS],
    pub out_action_targets: [f32; MAX_BRANCH_ACTIONS],
    pub out_strategy: Vec<f32>,
    pub out_action_ev: Vec<f32>,
    /// `[num_actions, decision_nodes, active_combos, iterations_run]`
    pub out_meta_u32: [u32; 4],
    /// `[exploitability_pct, pot_base]`
    pub out_meta_f32: [f32; 2],
    pub active_session: Option<SolverSession>,
}

static IO_STATE: Mutex<Option<WasmIoState>> = Mutex::new(None);

fn with_io<R>(f: impl FnOnce(&mut WasmIoState) -> R) -> R {
    let mut guard = IO_STATE.lock().unwrap();
    let state = guard.get_or_insert_with(|| WasmIoState {
        board_buf: [0u8; 5],
        range0_buf: [0.0f32; COMBO_COUNT],
        range1_buf: [0.0f32; COMBO_COUNT],
        out_action_kinds: [0u8; MAX_BRANCH_ACTIONS],
        out_action_targets: [0.0f32; MAX_BRANCH_ACTIONS],
        out_strategy: vec![0.0f32; MAX_BRANCH_ACTIONS * COMBO_COUNT],
        out_action_ev: vec![0.0f32; MAX_BRANCH_ACTIONS * COMBO_COUNT],
        out_meta_u32: [0u32; 4],
        out_meta_f32: [0.0f32; 2],
        active_session: None,
    });
    f(state)
}

fn write_output(io: &mut WasmIoState, solved: SolveOutput, pot_base: f32) -> u32 {
    let num_actions = solved.root_actions.len().min(MAX_BRANCH_ACTIONS);
    for a in 0..num_actions {
        io.out_action_kinds[a] = solved.root_actions[a].kind;
        io.out_action_targets[a] = solved.root_actions[a].target_subgame_inv;
    }
    let copy_len = num_actions * COMBO_COUNT;
    io.out_strategy[..copy_len].copy_from_slice(&solved.root_strategy[..copy_len]);
    io.out_action_ev[..copy_len].copy_from_slice(&solved.root_action_ev[..copy_len]);

    io.out_meta_u32 = [
        num_actions as u32,
        solved.decision_nodes,
        solved.active_combos,
        solved.iterations_run,
    ];
    io.out_meta_f32 = [solved.exploitability_pct, pot_base];
    num_actions as u32
}

/// Initializes static lookup tables (`CardTables` + `EvalTables` + `WasmIoState`).
#[no_mangle]
pub extern "C" fn wasm_init() {
    let _ = card_tables();
    let _ = eval_tables();
    with_io(|_| {});
}

#[no_mangle]
pub extern "C" fn wasm_board_ptr() -> *mut u8 {
    with_io(|s| s.board_buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_range0_ptr() -> *mut f32 {
    with_io(|s| s.range0_buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_range1_ptr() -> *mut f32 {
    with_io(|s| s.range1_buf.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_action_kinds_ptr() -> *const u8 {
    with_io(|s| s.out_action_kinds.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_action_targets_ptr() -> *const f32 {
    with_io(|s| s.out_action_targets.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_strategy_ptr() -> *const f32 {
    with_io(|s| s.out_strategy.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_action_ev_ptr() -> *const f32 {
    with_io(|s| s.out_action_ev.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_meta_u32_ptr() -> *const u32 {
    with_io(|s| s.out_meta_u32.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_out_meta_f32_ptr() -> *const f32 {
    with_io(|s| s.out_meta_f32.as_ptr())
}

/// Evaluates `5..=7` card indices (`0..51`) for parity verification against TS `evaluator.ts`.
#[no_mangle]
pub extern "C" fn wasm_eval_cards(
    c0: u32,
    c1: u32,
    c2: u32,
    c3: u32,
    c4: u32,
    c5: i32,
    c6: i32,
) -> u32 {
    let ct = card_tables();
    let et = eval_tables();
    let mut mask = ct.card_mask64[c0 as usize]
        | ct.card_mask64[c1 as usize]
        | ct.card_mask64[c2 as usize]
        | ct.card_mask64[c3 as usize]
        | ct.card_mask64[c4 as usize];
    if c5 >= 0 {
        mask |= ct.card_mask64[c5 as usize];
    }
    if c6 >= 0 {
        mask |= ct.card_mask64[c6 as usize];
    }
    evaluate_mask64(mask, et)
}

/// Builds the subgame tree into `active_session` for anytime time-budgeted iteration stepping.
/// Returns `decision_count`.
#[no_mangle]
pub extern "C" fn wasm_prepare_subgame(
    board_len: u32,
    pot: f32,
    to_call: f32,
    stack0: f32,
    stack1: f32,
    min_raise_inc: f32,
    can_raise_root: u32,
    is_closing_check_root: u32,
    root_actor_is_ip_postflop: u32,
    force_include_combo: i32,
    max_active_combos: u32,
    enable_isomorphism: u32,
) -> u32 {
    with_io(|io| {
        io.active_session = None;
        let b_len = (board_len as usize).clamp(3, 5);
        let params = SubgameParams {
            board: io.board_buf[..b_len].to_vec(),
            pot,
            to_call,
            stack0,
            stack1,
            min_raise_inc,
            can_raise_root: can_raise_root != 0,
            is_closing_check_root: is_closing_check_root != 0,
            root_actor_is_ip_postflop: root_actor_is_ip_postflop != 0,
            force_include_combo,
            max_active_combos: (max_active_combos as usize).clamp(16, COMBO_COUNT),
            enable_isomorphism: enable_isomorphism != 0,
            range0: io.range0_buf,
            range1: io.range1_buf,
        };

        let tree = build_subgame_tree(&params);
        let decision_count = tree.decision_count;
        io.active_session = Some(SolverSession::new(tree));
        decision_count
    })
}

/// Steps `batch_iters` PCFR+ iterations on the active session. Returns cumulative `iterations_done`.
#[no_mangle]
pub extern "C" fn wasm_step_iterations(batch_iters: u32) -> u32 {
    with_io(|io| match io.active_session.as_mut() {
        Some(sess) => sess.step(batch_iters),
        None => 0,
    })
}

/// Finalizes the active session, populates output buffers, frees session memory, and returns `num_root_actions`.
#[no_mangle]
pub extern "C" fn wasm_finalize_subgame(compute_exploitability: u32) -> u32 {
    with_io(|io| match io.active_session.take() {
        Some(sess) => {
            let pot_base = sess.tree.pot_base;
            let solved = sess.finalize(compute_exploitability != 0);
            write_output(io, solved, pot_base)
        }
        None => 0,
    })
}

/// One-shot convenience solver (`prepare` + `step(max_iterations)` + `finalize`).
#[no_mangle]
pub extern "C" fn wasm_solve_subgame(
    board_len: u32,
    pot: f32,
    to_call: f32,
    stack0: f32,
    stack1: f32,
    min_raise_inc: f32,
    can_raise_root: u32,
    is_closing_check_root: u32,
    root_actor_is_ip_postflop: u32,
    force_include_combo: i32,
    max_active_combos: u32,
    max_iterations: u32,
    enable_isomorphism: u32,
    compute_exploitability: u32,
) -> u32 {
    with_io(|io| {
        io.active_session = None;
        let b_len = (board_len as usize).clamp(3, 5);
        let params = SubgameParams {
            board: io.board_buf[..b_len].to_vec(),
            pot,
            to_call,
            stack0,
            stack1,
            min_raise_inc,
            can_raise_root: can_raise_root != 0,
            is_closing_check_root: is_closing_check_root != 0,
            root_actor_is_ip_postflop: root_actor_is_ip_postflop != 0,
            force_include_combo,
            max_active_combos: (max_active_combos as usize).clamp(16, COMBO_COUNT),
            enable_isomorphism: enable_isomorphism != 0,
            range0: io.range0_buf,
            range1: io.range1_buf,
        };

        let tree = build_subgame_tree(&params);
        let pot_base = tree.pot_base;
        let solved = solve_subgame_pcfr(tree, max_iterations, compute_exploitability != 0);
        write_output(io, solved, pot_base)
    })
}
