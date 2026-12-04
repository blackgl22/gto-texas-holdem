//! Predictive Discounted CFR+ (PDCFR+) Engine with WebAssembly SIMD128 Acceleration,
//! Zero-Heap Traversal Scratchpads, Sparse Card-Removal Indexing, Zero-Reach Pruning,
//! and Exact Best-Response Exploitability.

use crate::cards::COMBO_COUNT;
use crate::tree::{ActiveCombos, ArenaNode, PrecomputedShowdown, SubgameTree, TreeAction};

pub const MAX_TREE_DEPTH: usize = 24;
pub const MAX_BRANCH_ACTIONS: usize = 7;
const FLOP_RIVER_SWEEPS_PER_ITER: usize = 8;
const FLOP_ALLIN_SWEEPS_PER_ITER: usize = 24;
/// Optimistic prediction weight `\lambda` in PDCFR+ (`\tilde{R} = max(0, R + \lambda * g)`).
const PREDICTIVE_LAMBDA: f32 = 1.0;

pub struct SolveOutput {
    pub root_actions: Vec<TreeAction>,
    /// `[num_root_actions * COMBO_COUNT]`: converged average Nash probability per global combo.
    pub root_strategy: Vec<f32>,
    /// `[num_root_actions * COMBO_COUNT]`: net chip EV from root decision point per global combo.
    pub root_action_ev: Vec<f32>,
    /// Exact Best-Response NashConv / Exploitability as `% of pot` (`0.0` if skipped).
    pub exploitability_pct: f32,
    pub iterations_run: u32,
    pub decision_nodes: u32,
    pub active_combos: u32,
}

struct SolverBuffers {
    regrets: Vec<f32>,
    prev_inst_regrets: Vec<f32>,
    strat_sums: Vec<f32>,
    card_buf: [f32; 52],
    reach_scratch: Vec<Vec<f32>>,
    chance_reach0: Vec<Vec<f32>>,
    chance_reach1: Vec<Vec<f32>>,
    chance_ev_tmp: Vec<Vec<f32>>,
    chance_accum_ev: Vec<Vec<f32>>,
    rollout_opp_tmp: Vec<f32>,
    rollout_ev_tmp: Vec<f32>,
    pos_sum_tmp: Vec<f32>,
    child_evs: Vec<Vec<Vec<f32>>>,
    strat_scratch: Vec<Vec<f32>>,
}

impl SolverBuffers {
    fn new(total_slots: usize, stride: usize) -> Self {
        let len = total_slots * stride;
        Self {
            regrets: vec![0.0f32; len],
            prev_inst_regrets: vec![0.0f32; len],
            strat_sums: vec![0.0f32; len],
            card_buf: [0.0f32; 52],
            reach_scratch: (0..MAX_TREE_DEPTH).map(|_| vec![0.0f32; stride]).collect(),
            chance_reach0: (0..4).map(|_| vec![0.0f32; stride]).collect(),
            chance_reach1: (0..4).map(|_| vec![0.0f32; stride]).collect(),
            chance_ev_tmp: (0..4).map(|_| vec![0.0f32; stride]).collect(),
            chance_accum_ev: (0..4).map(|_| vec![0.0f32; stride]).collect(),
            rollout_opp_tmp: vec![0.0f32; stride],
            rollout_ev_tmp: vec![0.0f32; stride],
            pos_sum_tmp: vec![0.0f32; stride],
            child_evs: (0..MAX_TREE_DEPTH)
                .map(|_| (0..MAX_BRANCH_ACTIONS).map(|_| vec![0.0f32; stride]).collect())
                .collect(),
            strat_scratch: (0..MAX_TREE_DEPTH)
                .map(|_| vec![0.0f32; MAX_BRANCH_ACTIONS * stride])
                .collect(),
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod simd_ops {
    use core::arch::wasm32::*;

    #[inline(always)]
    pub fn mul_slices_and_check_nonzero(dst: &mut [f32], a: &[f32], b: &[f32], stride: usize) -> bool {
        let mut i = 0usize;
        unsafe {
            let mut max_v = f32x4_splat(0.0);
            let pa = a.as_ptr();
            let pb = b.as_ptr();
            let pd = dst.as_mut_ptr();
            while i < stride {
                let prod = f32x4_mul(
                    v128_load(pa.add(i) as *const v128),
                    v128_load(pb.add(i) as *const v128),
                );
                v128_store(pd.add(i) as *mut v128, prod);
                max_v = f32x4_max(max_v, prod);
                i += 4;
            }
            let m0 = f32x4_extract_lane::<0>(max_v)
                .max(f32x4_extract_lane::<1>(max_v))
                .max(f32x4_extract_lane::<2>(max_v))
                .max(f32x4_extract_lane::<3>(max_v));
            m0 > 1e-11
        }
    }

    #[inline(always)]
    pub fn add_slices(acc: &mut [f32], src: &[f32], stride: usize) {
        let mut i = 0usize;
        unsafe {
            let pa = acc.as_mut_ptr();
            let ps = src.as_ptr();
            while i < stride {
                let va = v128_load(pa.add(i) as *const v128);
                let vs = v128_load(ps.add(i) as *const v128);
                v128_store(pa.add(i) as *mut v128, f32x4_add(va, vs));
                i += 4;
            }
        }
    }

    #[inline(always)]
    pub fn fmadd_slices(acc: &mut [f32], strat: &[f32], ev: &[f32], stride: usize) {
        let mut i = 0usize;
        unsafe {
            let p_acc = acc.as_mut_ptr();
            let p_st = strat.as_ptr();
            let p_ev = ev.as_ptr();
            while i < stride {
                let va = v128_load(p_acc.add(i) as *const v128);
                let vs = v128_load(p_st.add(i) as *const v128);
                let ve = v128_load(p_ev.add(i) as *const v128);
                v128_store(p_acc.add(i) as *mut v128, f32x4_add(va, f32x4_mul(vs, ve)));
                i += 4;
            }
        }
    }

    #[inline(always)]
    pub fn compute_pdcfr_strategy_simd(
        regrets: &[f32],
        prev_inst: &[f32],
        slot_offset: usize,
        num_actions: usize,
        count: usize,
        stride: usize,
        lambda: f32,
        pos_sum_buf: &mut [f32],
        out_strat: &mut [f32],
    ) {
        let inv_a = 1.0 / (num_actions as f32);
        let base_slot = slot_offset * stride;
        unsafe {
            let zero = f32x4_splat(0.0);
            let v_lambda = f32x4_splat(lambda);
            let v_eps = f32x4_splat(1e-12);
            let v_one = f32x4_splat(1.0);
            let v_uni = f32x4_splat(inv_a);

            pos_sum_buf[..stride].fill(0.0);

            for a in 0..num_actions {
                let pr = regrets.as_ptr().add(base_slot + a * stride);
                let pg = prev_inst.as_ptr().add(base_slot + a * stride);
                let pout = out_strat.as_mut_ptr().add(a * stride);
                let psum = pos_sum_buf.as_mut_ptr();

                let mut i = 0usize;
                while i < stride {
                    let r = v128_load(pr.add(i) as *const v128);
                    let g = v128_load(pg.add(i) as *const v128);
                    let pred = f32x4_max(zero, f32x4_add(r, f32x4_mul(v_lambda, g)));
                    v128_store(pout.add(i) as *mut v128, pred);
                    let s = v128_load(psum.add(i) as *const v128);
                    v128_store(psum.add(i) as *mut v128, f32x4_add(s, pred));
                    i += 4;
                }
            }

            let mut i = 0usize;
            let psum = pos_sum_buf.as_ptr();
            while i < stride {
                let s = v128_load(psum.add(i) as *const v128);
                let gt = f32x4_gt(s, v_eps);
                let inv = f32x4_div(v_one, f32x4_max(s, v_eps));
                for a in 0..num_actions {
                    let pout = out_strat.as_mut_ptr().add(a * stride + i);
                    let pred = v128_load(pout as *const v128);
                    let norm = v128_bitselect(f32x4_mul(pred, inv), v_uni, gt);
                    v128_store(pout as *mut v128, norm);
                }
                i += 4;
            }

            // Ensure padding lanes `count..stride` are zeroed
            for a in 0..num_actions {
                for k in count..stride {
                    out_strat[a * stride + k] = 0.0;
                }
            }
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    pub fn pdcfr_update_and_accum_strat(
        regrets: &mut [f32],
        prev_inst: &mut [f32],
        strat_sums: &mut [f32],
        strat: &[f32],
        action_ev: &[f32],
        node_ev: &[f32],
        self_reach: &[f32],
        pos_discount: f32,
        strat_weight: f32,
        stride: usize,
    ) {
        let mut i = 0usize;
        unsafe {
            let zero = f32x4_splat(0.0);
            let v_disc = f32x4_splat(pos_discount);
            let vw = f32x4_splat(strat_weight);
            let pr = regrets.as_mut_ptr();
            let pg = prev_inst.as_mut_ptr();
            let psum = strat_sums.as_mut_ptr();
            let pst = strat.as_ptr();
            let paev = action_ev.as_ptr();
            let pnev = node_ev.as_ptr();
            let psr = self_reach.as_ptr();

            while i < stride {
                let u = v128_load(paev.add(i) as *const v128);
                let v = v128_load(pnev.add(i) as *const v128);
                let g = f32x4_sub(u, v);
                v128_store(pg.add(i) as *mut v128, g);

                let old_r = f32x4_mul(v_disc, v128_load(pr.add(i) as *const v128));
                let new_r = f32x4_max(zero, f32x4_add(old_r, g));
                v128_store(pr.add(i) as *mut v128, new_r);

                let s = v128_load(pst.add(i) as *const v128);
                let reach = v128_load(psr.add(i) as *const v128);
                let old_sum = v128_load(psum.add(i) as *const v128);
                let inc = f32x4_mul(vw, f32x4_mul(reach, s));
                v128_store(psum.add(i) as *mut v128, f32x4_add(old_sum, inc));

                i += 4;
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod simd_ops {
    #[inline(always)]
    pub fn mul_slices_and_check_nonzero(dst: &mut [f32], a: &[f32], b: &[f32], stride: usize) -> bool {
        let mut max_v = 0.0f32;
        for i in 0..stride {
            let p = a[i] * b[i];
            dst[i] = p;
            if p > max_v {
                max_v = p;
            }
        }
        max_v > 1e-11
    }

    #[inline(always)]
    pub fn add_slices(acc: &mut [f32], src: &[f32], stride: usize) {
        for i in 0..stride {
            acc[i] += src[i];
        }
    }

    #[inline(always)]
    pub fn fmadd_slices(acc: &mut [f32], strat: &[f32], ev: &[f32], stride: usize) {
        for i in 0..stride {
            acc[i] += strat[i] * ev[i];
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    pub fn compute_pdcfr_strategy_simd(
        regrets: &[f32],
        prev_inst: &[f32],
        slot_offset: usize,
        num_actions: usize,
        count: usize,
        stride: usize,
        lambda: f32,
        pos_sum_buf: &mut [f32],
        out_strat: &mut [f32],
    ) {
        let inv_a = 1.0 / (num_actions as f32);
        let base_slot = slot_offset * stride;
        pos_sum_buf[..count].fill(0.0);
        for a in 0..num_actions {
            for i in 0..count {
                let idx = base_slot + a * stride + i;
                let pred = (regrets[idx] + lambda * prev_inst[idx]).max(0.0);
                out_strat[a * stride + i] = pred;
                pos_sum_buf[i] += pred;
            }
            for k in count..stride {
                out_strat[a * stride + k] = 0.0;
            }
        }
        for i in 0..count {
            let s = pos_sum_buf[i];
            if s > 1e-12 {
                let inv = 1.0 / s;
                for a in 0..num_actions {
                    out_strat[a * stride + i] *= inv;
                }
            } else {
                for a in 0..num_actions {
                    out_strat[a * stride + i] = inv_a;
                }
            }
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    pub fn pdcfr_update_and_accum_strat(
        regrets: &mut [f32],
        prev_inst: &mut [f32],
        strat_sums: &mut [f32],
        strat: &[f32],
        action_ev: &[f32],
        node_ev: &[f32],
        self_reach: &[f32],
        pos_discount: f32,
        strat_weight: f32,
        stride: usize,
    ) {
        for i in 0..stride {
            let g = action_ev[i] - node_ev[i];
            prev_inst[i] = g;
            regrets[i] = (regrets[i] * pos_discount + g).max(0.0);
            strat_sums[i] += strat_weight * self_reach[i] * strat[i];
        }
    }
}

/// Computes normalized average Nash strategy from `strat_sums`.
fn compute_average_strategy(
    strat_sums: &[f32],
    slot_offset: usize,
    num_actions: usize,
    count: usize,
    stride: usize,
    out_strat: &mut [f32],
) {
    let inv_a = 1.0 / (num_actions as f32);
    let base_slot = slot_offset * stride;
    for a in 0..num_actions {
        for k in count..stride {
            out_strat[a * stride + k] = 0.0;
        }
    }
    for i in 0..count {
        let mut sum = 0.0f32;
        for a in 0..num_actions {
            sum += strat_sums[base_slot + a * stride + i];
        }
        if sum > 1e-12 {
            let inv = 1.0 / sum;
            for a in 0..num_actions {
                out_strat[a * stride + i] = strat_sums[base_slot + a * stride + i] * inv;
            }
        } else {
            for a in 0..num_actions {
                out_strat[a * stride + i] = inv_a;
            }
        }
    }
}

/// O(M) exact card-removal evaluation of a Fold terminal node (bounds-check-free inner loop).
#[inline]
pub fn eval_fold_node(
    folder: u8,
    payoff_mag: f32,
    traverser: u8,
    opp_reach: &[f32],
    combos: &ActiveCombos,
    card_buf: &mut [f32; 52],
    out_ev: &mut [f32],
) {
    card_buf.fill(0.0);
    let mut total_opp = 0.0f32;
    let count = combos.count;
    let sign = if folder == traverser {
        -payoff_mag
    } else {
        payoff_mag
    };

    unsafe {
        let p_opp = opp_reach.as_ptr();
        let p_c0 = combos.c0.as_ptr();
        let p_c1 = combos.c1.as_ptr();
        let p_cb = card_buf.as_mut_ptr();
        let p_out = out_ev.as_mut_ptr();

        for i in 0..count {
            let r = *p_opp.add(i);
            if r != 0.0 {
                total_opp += r;
                *p_cb.add(*p_c0.add(i) as usize) += r;
                *p_cb.add(*p_c1.add(i) as usize) += r;
            }
        }

        for i in 0..count {
            let valid_opp = total_opp
                - *p_cb.add(*p_c0.add(i) as usize)
                - *p_cb.add(*p_c1.add(i) as usize)
                + *p_opp.add(i);
            *p_out.add(i) = sign * valid_opp;
        }
    }
    for v in &mut out_ev[count..combos.stride] {
        *v = 0.0;
    }
}

/// O(M) exact card-removal evaluation of a Showdown terminal node using packed `ShowdownItem`s.
#[inline]
pub fn eval_showdown_node(
    half_pot: f32,
    opp_reach: &[f32],
    combos: &ActiveCombos,
    sd: &PrecomputedShowdown,
    card_buf: &mut [f32; 52],
    out_ev: &mut [f32],
) {
    out_ev[..combos.stride].fill(0.0);
    let num_groups = sd.group_ends.len();
    if num_groups == 0 {
        return;
    }

    unsafe {
        let p_items = sd.items.as_ptr();
        let p_ends = sd.group_ends.as_ptr();
        let p_opp = opp_reach.as_ptr();
        let p_cb = card_buf.as_mut_ptr();
        let p_out = out_ev.as_mut_ptr();

        // 1. Forward sweep: strictly weaker opponent hands
        card_buf.fill(0.0);
        let mut prefix_total = 0.0f32;
        let mut start = 0usize;

        for g in 0..num_groups {
            let end = *p_ends.add(g) as usize;
            for pos in start..end {
                let it = *p_items.add(pos);
                *p_out.add(it.loc as usize) =
                    prefix_total - *p_cb.add(it.c0 as usize) - *p_cb.add(it.c1 as usize);
            }
            for pos in start..end {
                let it = *p_items.add(pos);
                let r = *p_opp.add(it.loc as usize);
                if r != 0.0 {
                    prefix_total += r;
                    *p_cb.add(it.c0 as usize) += r;
                    *p_cb.add(it.c1 as usize) += r;
                }
            }
            start = end;
        }

        // 2. Backward sweep: subtract strictly stronger opponent hands and scale by `half_pot`
        card_buf.fill(0.0);
        let mut suffix_total = 0.0f32;

        for g in (0..num_groups).rev() {
            let g_start = if g == 0 { 0 } else { *p_ends.add(g - 1) as usize };
            let g_end = *p_ends.add(g) as usize;

            for pos in g_start..g_end {
                let it = *p_items.add(pos);
                let loc = it.loc as usize;
                let lose = suffix_total - *p_cb.add(it.c0 as usize) - *p_cb.add(it.c1 as usize);
                *p_out.add(loc) = half_pot * (*p_out.add(loc) - lose);
            }
            for pos in g_start..g_end {
                let it = *p_items.add(pos);
                let r = *p_opp.add(it.loc as usize);
                if r != 0.0 {
                    suffix_total += r;
                    *p_cb.add(it.c0 as usize) += r;
                    *p_cb.add(it.c1 as usize) += r;
                }
            }
        }
    }
}

pub struct SolverSession {
    pub tree: SubgameTree,
    bufs: SolverBuffers,
    init0: Vec<f32>,
    init1: Vec<f32>,
    root_ev_sink: Vec<f32>,
    pub iterations_done: u32,
}

impl SolverSession {
    pub fn new(tree: SubgameTree) -> Self {
        let stride = tree.combos.stride;
        let bufs = SolverBuffers::new(tree.total_action_slots, stride);
        let init0 = tree.combos.init_reach0.clone();
        let init1 = tree.combos.init_reach1.clone();
        let root_ev_sink = vec![0.0f32; stride];
        Self {
            tree,
            bufs,
            init0,
            init1,
            root_ev_sink,
            iterations_done: 0,
        }
    }

    pub fn step(&mut self, batch_iters: u32) -> u32 {
        let n = batch_iters.max(1);
        for _ in 0..n {
            self.iterations_done += 1;
            let iter = self.iterations_done as usize;
            let t_f = self.iterations_done as f32;
            // PDCFR+ (ICML 2024): DCFR \alpha=1.5 early-noise discounting + optimistic prediction + cubic averaging (\gamma=3)
            let t_15 = t_f * t_f.sqrt();
            let pos_discount = t_15 / (t_15 + 1.0);
            let strat_weight = t_f * t_f * t_f;

            for traverser in 0..=1u8 {
                traverse_pdcfr(
                    &self.tree,
                    self.tree.root_node,
                    traverser,
                    &self.init0,
                    &self.init1,
                    0,
                    0,
                    iter,
                    pos_discount,
                    strat_weight,
                    &mut self.bufs,
                    &mut self.root_ev_sink,
                );
            }
        }
        self.iterations_done
    }

    pub fn finalize(mut self, compute_expl: bool) -> SolveOutput {
        if self.iterations_done == 0 {
            self.step(1);
        }
        let count = self.tree.combos.count;
        let (root_actions, root_strategy, root_action_ev) =
            extract_root_metrics(&self.tree, &mut self.bufs);

        let exploitability_pct = if compute_expl {
            compute_best_response_exploitability_pct(&self.tree, &mut self.bufs)
        } else {
            0.0
        };

        SolveOutput {
            root_actions,
            root_strategy,
            root_action_ev,
            exploitability_pct,
            iterations_run: self.iterations_done,
            decision_nodes: self.tree.decision_count,
            active_combos: count as u32,
        }
    }
}

pub fn solve_subgame_pcfr(
    tree: SubgameTree,
    max_iterations: u32,
    compute_expl: bool,
) -> SolveOutput {
    let mut session = SolverSession::new(tree);
    session.step(max_iterations.max(1));
    session.finalize(compute_expl)
}

#[allow(clippy::too_many_arguments)]
fn traverse_pdcfr(
    tree: &SubgameTree,
    node_idx: u32,
    traverser: u8,
    reach0: &[f32],
    reach1: &[f32],
    depth: usize,
    chance_depth: usize,
    iter_idx: usize,
    pos_discount: f32,
    strat_weight: f32,
    bufs: &mut SolverBuffers,
    out_ev: &mut [f32],
) {
    let combos = &tree.combos;
    let count = combos.count;
    let stride = combos.stride;
    let opp_reach = if traverser == 0 { reach1 } else { reach0 };

    match &tree.nodes[node_idx as usize] {
        ArenaNode::Fold { folder, payoff_mag } => {
            eval_fold_node(
                *folder,
                *payoff_mag,
                traverser,
                opp_reach,
                combos,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::Showdown {
            half_pot,
            showdown_id,
        } => {
            let sd = &tree.showdowns[*showdown_id as usize];
            eval_showdown_node(
                *half_pot,
                opp_reach,
                combos,
                sd,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::TurnRiverRollout {
            turn_slot,
            half_pot,
        } => {
            out_ev[..stride].fill(0.0);
            bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);

            let base = (*turn_slot as usize) * 48;
            let scale = 48.0 / (44.0 * (FLOP_RIVER_SWEEPS_PER_ITER as f32));
            let offset0 = (iter_idx * FLOP_RIVER_SWEEPS_PER_ITER + (*turn_slot as usize) * 7) % 48;

            for k in 0..FLOP_RIVER_SWEEPS_PER_ITER {
                let (r_card, sid) = tree.turn_river_table[base + (offset0 + k * 5) % 48];
                let blocked_list = &combos.combos_by_card[r_card as usize];
                for &loc in blocked_list {
                    bufs.rollout_opp_tmp[loc as usize] = 0.0;
                }

                let sd = &tree.showdowns[sid as usize];
                eval_showdown_node(
                    *half_pot * scale,
                    &bufs.rollout_opp_tmp,
                    combos,
                    sd,
                    &mut bufs.card_buf,
                    &mut bufs.rollout_ev_tmp,
                );
                for &loc in blocked_list {
                    let l = loc as usize;
                    bufs.rollout_ev_tmp[l] = 0.0;
                    bufs.rollout_opp_tmp[l] = opp_reach[l];
                }
                simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
            }
        }
        ArenaNode::FlopAllInRollout { half_pot } => {
            out_ev[..stride].fill(0.0);
            let total_pairs = tree.flop_allin_pairs.len();
            if total_pairs > 0 {
                bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);
                let scale = (total_pairs as f32) / (990.0 * (FLOP_ALLIN_SWEEPS_PER_ITER as f32));
                let offset0 = (iter_idx * FLOP_ALLIN_SWEEPS_PER_ITER) % total_pairs;
                for k in 0..FLOP_ALLIN_SWEEPS_PER_ITER {
                    let (u, v, sid) = tree.flop_allin_pairs[(offset0 + k * 47) % total_pairs];
                    let list_u = &combos.combos_by_card[u as usize];
                    let list_v = &combos.combos_by_card[v as usize];
                    for &loc in list_u {
                        bufs.rollout_opp_tmp[loc as usize] = 0.0;
                    }
                    for &loc in list_v {
                        bufs.rollout_opp_tmp[loc as usize] = 0.0;
                    }

                    let sd = &tree.showdowns[sid as usize];
                    eval_showdown_node(
                        *half_pot * scale,
                        &bufs.rollout_opp_tmp,
                        combos,
                        sd,
                        &mut bufs.card_buf,
                        &mut bufs.rollout_ev_tmp,
                    );
                    for &loc in list_u {
                        let l = loc as usize;
                        bufs.rollout_ev_tmp[l] = 0.0;
                        bufs.rollout_opp_tmp[l] = opp_reach[l];
                    }
                    for &loc in list_v {
                        let l = loc as usize;
                        bufs.rollout_ev_tmp[l] = 0.0;
                        bufs.rollout_opp_tmp[l] = opp_reach[l];
                    }
                    simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
                }
            }
        }
        ArenaNode::Chance {
            inv_valid_runouts,
            branches,
        } => {
            let inv_norm = *inv_valid_runouts;
            let mut accum_ev = core::mem::take(&mut bufs.chance_accum_ev[chance_depth]);
            let mut cr0 = core::mem::take(&mut bufs.chance_reach0[chance_depth]);
            let mut cr1 = core::mem::take(&mut bufs.chance_reach1[chance_depth]);
            let mut cev = core::mem::take(&mut bufs.chance_ev_tmp[chance_depth]);

            accum_ev[..stride].fill(0.0);
            cr0[..stride].copy_from_slice(&reach0[..stride]);
            cr1[..stride].copy_from_slice(&reach1[..stride]);

            for br in branches {
                let rep_card = br.rep_card as usize;
                let blocked_list = &combos.combos_by_card[rep_card];
                for &loc in blocked_list {
                    let l = loc as usize;
                    cr0[l] = 0.0;
                    cr1[l] = 0.0;
                }

                traverse_pdcfr(
                    tree,
                    br.child_node,
                    traverser,
                    &cr0,
                    &cr1,
                    depth + 1,
                    chance_depth + 1,
                    iter_idx,
                    pos_discount,
                    strat_weight,
                    bufs,
                    &mut cev,
                );

                // Restore `cr0`/`cr1` and zero blocked combos on `cev` in ~15 iterations instead of 500+
                for &loc in blocked_list {
                    let l = loc as usize;
                    cev[l] = 0.0;
                    cr0[l] = reach0[l];
                    cr1[l] = reach1[l];
                }

                let rep_s = br.rep_suit as usize;
                let dup_n = br.dup_count as usize;
                if dup_n == 0 {
                    simd_ops::add_slices(&mut accum_ev, &cev, stride);
                } else {
                    for i in 0..count {
                        let mut v = cev[i];
                        for d in 0..dup_n {
                            let dup_s = br.dup_suits[d] as usize;
                            v += cev[combos.swap_local(rep_s, dup_s, i)];
                        }
                        accum_ev[i] += v;
                    }
                }
            }

            for i in 0..count {
                out_ev[i] = accum_ev[i] * inv_norm;
            }
            for v in &mut out_ev[count..stride] {
                *v = 0.0;
            }

            bufs.chance_accum_ev[chance_depth] = accum_ev;
            bufs.chance_reach0[chance_depth] = cr0;
            bufs.chance_reach1[chance_depth] = cr1;
            bufs.chance_ev_tmp[chance_depth] = cev;
        }
        ArenaNode::Decision {
            player,
            slot_offset,
            actions,
            children,
            ..
        } => {
            let num_actions = actions.len();
            let node_player = *player;
            let base_slot = *slot_offset;

            let mut strat = core::mem::take(&mut bufs.strat_scratch[depth]);
            let eff_lambda = if tree.turn_cards_for_rollout.is_empty() {
                PREDICTIVE_LAMBDA
            } else {
                0.0
            };
            simd_ops::compute_pdcfr_strategy_simd(
                &bufs.regrets,
                &bufs.prev_inst_regrets,
                base_slot,
                num_actions,
                count,
                stride,
                eff_lambda,
                &mut bufs.pos_sum_tmp,
                &mut strat,
            );

            if node_player == traverser {
                let self_reach = if traverser == 0 { reach0 } else { reach1 };
                let mut next_self_reach = core::mem::take(&mut bufs.reach_scratch[depth]);
                let mut child_evs = core::mem::take(&mut bufs.child_evs[depth]);

                for a in 0..num_actions {
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    let _ = simd_ops::mul_slices_and_check_nonzero(
                        &mut next_self_reach,
                        self_reach,
                        st_slice,
                        stride,
                    );

                    if traverser == 0 {
                        traverse_pdcfr(
                            tree,
                            children[a],
                            traverser,
                            &next_self_reach,
                            reach1,
                            depth + 1,
                            chance_depth,
                            iter_idx,
                            pos_discount,
                            strat_weight,
                            bufs,
                            &mut child_evs[a],
                        );
                    } else {
                        traverse_pdcfr(
                            tree,
                            children[a],
                            traverser,
                            reach0,
                            &next_self_reach,
                            depth + 1,
                            chance_depth,
                            iter_idx,
                            pos_discount,
                            strat_weight,
                            bufs,
                            &mut child_evs[a],
                        );
                    }
                }

                out_ev[..stride].fill(0.0);
                for a in 0..num_actions {
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    simd_ops::fmadd_slices(out_ev, st_slice, &child_evs[a], stride);
                }

                for a in 0..num_actions {
                    let slot_idx = (base_slot + a) * stride;
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    simd_ops::pdcfr_update_and_accum_strat(
                        &mut bufs.regrets[slot_idx..slot_idx + stride],
                        &mut bufs.prev_inst_regrets[slot_idx..slot_idx + stride],
                        &mut bufs.strat_sums[slot_idx..slot_idx + stride],
                        st_slice,
                        &child_evs[a],
                        out_ev,
                        self_reach,
                        pos_discount,
                        strat_weight,
                        stride,
                    );
                }

                bufs.reach_scratch[depth] = next_self_reach;
                bufs.child_evs[depth] = child_evs;
            } else {
                // Opponent decision node: prune subtrees identically when `opp_reach * strat[a] == 0`!
                let mut next_opp_reach = core::mem::take(&mut bufs.reach_scratch[depth]);
                let mut child_evs = core::mem::take(&mut bufs.child_evs[depth]);
                out_ev[..stride].fill(0.0);

                for a in 0..num_actions {
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    let has_mass = simd_ops::mul_slices_and_check_nonzero(
                        &mut next_opp_reach,
                        opp_reach,
                        st_slice,
                        stride,
                    );
                    if !has_mass {
                        continue;
                    }

                    if traverser == 0 {
                        traverse_pdcfr(
                            tree,
                            children[a],
                            traverser,
                            reach0,
                            &next_opp_reach,
                            depth + 1,
                            chance_depth,
                            iter_idx,
                            pos_discount,
                            strat_weight,
                            bufs,
                            &mut child_evs[a],
                        );
                    } else {
                        traverse_pdcfr(
                            tree,
                            children[a],
                            traverser,
                            &next_opp_reach,
                            reach1,
                            depth + 1,
                            chance_depth,
                            iter_idx,
                            pos_discount,
                            strat_weight,
                            bufs,
                            &mut child_evs[a],
                        );
                    }

                    simd_ops::add_slices(out_ev, &child_evs[a], stride);
                }

                bufs.reach_scratch[depth] = next_opp_reach;
                bufs.child_evs[depth] = child_evs;
            }

            bufs.strat_scratch[depth] = strat;
        }
    }
}

/// Evaluates fixed average-strategy counterfactual EV for every action at the root node.
fn extract_root_metrics(
    tree: &SubgameTree,
    bufs: &mut SolverBuffers,
) -> (Vec<TreeAction>, Vec<f32>, Vec<f32>) {
    let combos = &tree.combos;
    let count = combos.count;
    let stride = combos.stride;

    let (slot_offset, actions, children) = match &tree.nodes[tree.root_node as usize] {
        ArenaNode::Decision {
            slot_offset,
            actions,
            children,
            ..
        } => (*slot_offset, actions.clone(), children.clone()),
        _ => return (Vec::new(), Vec::new(), Vec::new()),
    };

    let num_actions = actions.len();
    let mut avg_root_strat = vec![0.0f32; num_actions * stride];
    compute_average_strategy(
        &bufs.strat_sums,
        slot_offset,
        num_actions,
        count,
        stride,
        &mut avg_root_strat,
    );

    bufs.card_buf.fill(0.0);
    let mut total_opp = 0.0f32;
    for i in 0..count {
        let r = combos.init_reach1[i];
        total_opp += r;
        bufs.card_buf[combos.c0[i] as usize] += r;
        bufs.card_buf[combos.c1[i] as usize] += r;
    }
    let mut valid_opp_mass = vec![0.0f32; count];
    for i in 0..count {
        valid_opp_mass[i] = (total_opp
            - bufs.card_buf[combos.c0[i] as usize]
            - bufs.card_buf[combos.c1[i] as usize]
            + combos.init_reach1[i])
            .max(1e-9);
    }

    let mut root_strategy = vec![0.0f32; num_actions * COMBO_COUNT];
    let mut root_action_ev = vec![0.0f32; num_actions * COMBO_COUNT];
    let mut action_cfv = vec![0.0f32; stride];
    let init0 = combos.init_reach0.clone();
    let init1 = combos.init_reach1.clone();

    for a in 0..num_actions {
        eval_fixed_average_ev(
            tree,
            children[a],
            0,
            &init0,
            &init1,
            1,
            0,
            bufs,
            &mut action_cfv,
        );

        for loc in 0..count {
            let g = combos.global_idx[loc] as usize;
            root_strategy[a * COMBO_COUNT + g] = avg_root_strat[a * stride + loc];
            let net_ev = (action_cfv[loc] / valid_opp_mass[loc]) + tree.pot_base * 0.5;
            root_action_ev[a * COMBO_COUNT + g] = net_ev;
        }
    }

    (actions, root_strategy, root_action_ev)
}

#[allow(clippy::too_many_arguments)]
fn eval_fixed_average_ev(
    tree: &SubgameTree,
    node_idx: u32,
    traverser: u8,
    reach0: &[f32],
    reach1: &[f32],
    depth: usize,
    chance_depth: usize,
    bufs: &mut SolverBuffers,
    out_ev: &mut [f32],
) {
    let combos = &tree.combos;
    let count = combos.count;
    let stride = combos.stride;
    let opp_reach = if traverser == 0 { reach1 } else { reach0 };

    match &tree.nodes[node_idx as usize] {
        ArenaNode::Fold { folder, payoff_mag } => {
            eval_fold_node(
                *folder,
                *payoff_mag,
                traverser,
                opp_reach,
                combos,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::Showdown {
            half_pot,
            showdown_id,
        } => {
            let sd = &tree.showdowns[*showdown_id as usize];
            eval_showdown_node(
                *half_pot,
                opp_reach,
                combos,
                sd,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::TurnRiverRollout {
            turn_slot,
            half_pot,
        } => {
            // Stratified 16-card sweep across the 48 River runouts for fast root EV extraction
            out_ev[..stride].fill(0.0);
            bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);
            let base = (*turn_slot as usize) * 48;
            const EXTRACT_RIVER_SAMPLES: usize = 16;
            let scale = 48.0 / (44.0 * (EXTRACT_RIVER_SAMPLES as f32));
            for s_idx in 0..EXTRACT_RIVER_SAMPLES {
                let r_idx = s_idx * 3;
                let (r_card, sid) = tree.turn_river_table[base + r_idx];
                let blocked_list = &combos.combos_by_card[r_card as usize];
                for &loc in blocked_list {
                    bufs.rollout_opp_tmp[loc as usize] = 0.0;
                }
                let sd = &tree.showdowns[sid as usize];
                eval_showdown_node(
                    *half_pot * scale,
                    &bufs.rollout_opp_tmp,
                    combos,
                    sd,
                    &mut bufs.card_buf,
                    &mut bufs.rollout_ev_tmp,
                );
                for &loc in blocked_list {
                    let l = loc as usize;
                    bufs.rollout_ev_tmp[l] = 0.0;
                    bufs.rollout_opp_tmp[l] = opp_reach[l];
                }
                simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
            }
        }
        ArenaNode::FlopAllInRollout { half_pot } => {
            out_ev[..stride].fill(0.0);
            let total_pairs = tree.flop_allin_pairs.len();
            if total_pairs > 0 {
                bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);
                const EXTRACT_PAIR_SAMPLES: usize = 96;
                let scale = (total_pairs as f32) / (990.0 * (EXTRACT_PAIR_SAMPLES as f32));
                for k in 0..EXTRACT_PAIR_SAMPLES {
                    let (u, v, sid) = tree.flop_allin_pairs[(k * 12 + 5) % total_pairs];
                    let list_u = &combos.combos_by_card[u as usize];
                    let list_v = &combos.combos_by_card[v as usize];
                    for &loc in list_u {
                        bufs.rollout_opp_tmp[loc as usize] = 0.0;
                    }
                    for &loc in list_v {
                        bufs.rollout_opp_tmp[loc as usize] = 0.0;
                    }
                    let sd = &tree.showdowns[sid as usize];
                    eval_showdown_node(
                        *half_pot * scale,
                        &bufs.rollout_opp_tmp,
                        combos,
                        sd,
                        &mut bufs.card_buf,
                        &mut bufs.rollout_ev_tmp,
                    );
                    for &loc in list_u {
                        let l = loc as usize;
                        bufs.rollout_ev_tmp[l] = 0.0;
                        bufs.rollout_opp_tmp[l] = opp_reach[l];
                    }
                    for &loc in list_v {
                        let l = loc as usize;
                        bufs.rollout_ev_tmp[l] = 0.0;
                        bufs.rollout_opp_tmp[l] = opp_reach[l];
                    }
                    simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
                }
            }
        }
        ArenaNode::Chance {
            inv_valid_runouts,
            branches,
        } => {
            let inv_norm = *inv_valid_runouts;
            let mut accum_ev = core::mem::take(&mut bufs.chance_accum_ev[chance_depth]);
            let mut cr0 = core::mem::take(&mut bufs.chance_reach0[chance_depth]);
            let mut cr1 = core::mem::take(&mut bufs.chance_reach1[chance_depth]);
            let mut cev = core::mem::take(&mut bufs.chance_ev_tmp[chance_depth]);

            accum_ev[..stride].fill(0.0);
            cr0[..stride].copy_from_slice(&reach0[..stride]);
            cr1[..stride].copy_from_slice(&reach1[..stride]);

            for br in branches {
                let rep_card = br.rep_card as usize;
                let blocked_list = &combos.combos_by_card[rep_card];
                for &loc in blocked_list {
                    let l = loc as usize;
                    cr0[l] = 0.0;
                    cr1[l] = 0.0;
                }
                eval_fixed_average_ev(
                    tree,
                    br.child_node,
                    traverser,
                    &cr0,
                    &cr1,
                    depth + 1,
                    chance_depth + 1,
                    bufs,
                    &mut cev,
                );
                for &loc in blocked_list {
                    let l = loc as usize;
                    cev[l] = 0.0;
                    cr0[l] = reach0[l];
                    cr1[l] = reach1[l];
                }
                let rep_s = br.rep_suit as usize;
                let dup_n = br.dup_count as usize;
                if dup_n == 0 {
                    simd_ops::add_slices(&mut accum_ev, &cev, stride);
                } else {
                    for i in 0..count {
                        let mut v = cev[i];
                        for d in 0..dup_n {
                            let dup_s = br.dup_suits[d] as usize;
                            v += cev[combos.swap_local(rep_s, dup_s, i)];
                        }
                        accum_ev[i] += v;
                    }
                }
            }
            for i in 0..count {
                out_ev[i] = accum_ev[i] * inv_norm;
            }
            for v in &mut out_ev[count..stride] {
                *v = 0.0;
            }
            bufs.chance_accum_ev[chance_depth] = accum_ev;
            bufs.chance_reach0[chance_depth] = cr0;
            bufs.chance_reach1[chance_depth] = cr1;
            bufs.chance_ev_tmp[chance_depth] = cev;
        }
        ArenaNode::Decision {
            player,
            slot_offset,
            actions,
            children,
            ..
        } => {
            let num_actions = actions.len();
            let mut strat = core::mem::take(&mut bufs.strat_scratch[depth]);
            compute_average_strategy(
                &bufs.strat_sums,
                *slot_offset,
                num_actions,
                count,
                stride,
                &mut strat,
            );

            let mut next_reach = core::mem::take(&mut bufs.reach_scratch[depth]);
            let mut child_evs = core::mem::take(&mut bufs.child_evs[depth]);
            out_ev[..stride].fill(0.0);

            if *player == traverser {
                for a in 0..num_actions {
                    eval_fixed_average_ev(
                        tree,
                        children[a],
                        traverser,
                        reach0,
                        reach1,
                        depth + 1,
                        chance_depth,
                        bufs,
                        &mut child_evs[a],
                    );
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    simd_ops::fmadd_slices(out_ev, st_slice, &child_evs[a], stride);
                }
            } else {
                for a in 0..num_actions {
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    let has_mass = simd_ops::mul_slices_and_check_nonzero(
                        &mut next_reach,
                        opp_reach,
                        st_slice,
                        stride,
                    );
                    if !has_mass {
                        continue;
                    }
                    if traverser == 0 {
                        eval_fixed_average_ev(
                            tree,
                            children[a],
                            traverser,
                            reach0,
                            &next_reach,
                            depth + 1,
                            chance_depth,
                            bufs,
                            &mut child_evs[a],
                        );
                    } else {
                        eval_fixed_average_ev(
                            tree,
                            children[a],
                            traverser,
                            &next_reach,
                            reach1,
                            depth + 1,
                            chance_depth,
                            bufs,
                            &mut child_evs[a],
                        );
                    }
                    simd_ops::add_slices(out_ev, &child_evs[a], stride);
                }
            }

            bufs.strat_scratch[depth] = strat;
            bufs.reach_scratch[depth] = next_reach;
            bufs.child_evs[depth] = child_evs;
        }
    }
}

/// Computes exact Best-Response Exploitability `(BR_0 + BR_1) / (2 * valid_pair_mass)` expressed as `% of pot_base`.
fn compute_best_response_exploitability_pct(
    tree: &SubgameTree,
    bufs: &mut SolverBuffers,
) -> f32 {
    let combos = &tree.combos;
    let count = combos.count;
    let stride = combos.stride;
    let init0 = combos.init_reach0.clone();
    let init1 = combos.init_reach1.clone();

    let mut br0_vec = vec![0.0f32; stride];
    let mut br1_vec = vec![0.0f32; stride];

    best_response_traverse(tree, tree.root_node, 0, &init1, 0, 0, bufs, &mut br0_vec);
    best_response_traverse(tree, tree.root_node, 1, &init0, 0, 0, bufs, &mut br1_vec);

    let mut br0 = 0.0f32;
    let mut br1 = 0.0f32;
    for i in 0..count {
        br0 += init0[i] * br0_vec[i];
        br1 += init1[i] * br1_vec[i];
    }

    bufs.card_buf.fill(0.0);
    let mut total1 = 0.0f32;
    for j in 0..count {
        let r = init1[j];
        total1 += r;
        bufs.card_buf[combos.c0[j] as usize] += r;
        bufs.card_buf[combos.c1[j] as usize] += r;
    }
    let mut valid_mass = 0.0f32;
    for i in 0..count {
        let valid1 = total1
            - bufs.card_buf[combos.c0[i] as usize]
            - bufs.card_buf[combos.c1[i] as usize]
            + init1[i];
        valid_mass += init0[i] * valid1;
    }

    if valid_mass <= 1e-9 || tree.pot_base <= 1e-9 {
        return 0.0;
    }
    let nash_conv_chips = ((br0 + br1) * 0.5 / valid_mass).max(0.0);
    (nash_conv_chips / tree.pot_base) * 100.0
}

#[allow(clippy::too_many_arguments)]
fn best_response_traverse(
    tree: &SubgameTree,
    node_idx: u32,
    br_player: u8,
    opp_reach: &[f32],
    depth: usize,
    chance_depth: usize,
    bufs: &mut SolverBuffers,
    out_ev: &mut [f32],
) {
    let combos = &tree.combos;
    let count = combos.count;
    let stride = combos.stride;

    match &tree.nodes[node_idx as usize] {
        ArenaNode::Fold { folder, payoff_mag } => {
            eval_fold_node(
                *folder,
                *payoff_mag,
                br_player,
                opp_reach,
                combos,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::Showdown {
            half_pot,
            showdown_id,
        } => {
            let sd = &tree.showdowns[*showdown_id as usize];
            eval_showdown_node(
                *half_pot,
                opp_reach,
                combos,
                sd,
                &mut bufs.card_buf,
                out_ev,
            );
        }
        ArenaNode::TurnRiverRollout {
            turn_slot,
            half_pot,
        } => {
            out_ev[..stride].fill(0.0);
            bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);
            let base = (*turn_slot as usize) * 48;
            let scale = 1.0 / 44.0;
            for r_idx in 0..48 {
                let (r_card, sid) = tree.turn_river_table[base + r_idx];
                let blocked_list = &combos.combos_by_card[r_card as usize];
                for &loc in blocked_list {
                    bufs.rollout_opp_tmp[loc as usize] = 0.0;
                }
                let sd = &tree.showdowns[sid as usize];
                eval_showdown_node(
                    *half_pot * scale,
                    &bufs.rollout_opp_tmp,
                    combos,
                    sd,
                    &mut bufs.card_buf,
                    &mut bufs.rollout_ev_tmp,
                );
                for &loc in blocked_list {
                    let l = loc as usize;
                    bufs.rollout_ev_tmp[l] = 0.0;
                    bufs.rollout_opp_tmp[l] = opp_reach[l];
                }
                simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
            }
        }
        ArenaNode::FlopAllInRollout { half_pot } => {
            out_ev[..stride].fill(0.0);
            bufs.rollout_opp_tmp[..stride].copy_from_slice(&opp_reach[..stride]);
            let scale = 1.0 / 990.0;
            for &(u, v, sid) in &tree.flop_allin_pairs {
                let list_u = &combos.combos_by_card[u as usize];
                let list_v = &combos.combos_by_card[v as usize];
                for &loc in list_u {
                    bufs.rollout_opp_tmp[loc as usize] = 0.0;
                }
                for &loc in list_v {
                    bufs.rollout_opp_tmp[loc as usize] = 0.0;
                }
                let sd = &tree.showdowns[sid as usize];
                eval_showdown_node(
                    *half_pot * scale,
                    &bufs.rollout_opp_tmp,
                    combos,
                    sd,
                    &mut bufs.card_buf,
                    &mut bufs.rollout_ev_tmp,
                );
                for &loc in list_u {
                    let l = loc as usize;
                    bufs.rollout_ev_tmp[l] = 0.0;
                    bufs.rollout_opp_tmp[l] = opp_reach[l];
                }
                for &loc in list_v {
                    let l = loc as usize;
                    bufs.rollout_ev_tmp[l] = 0.0;
                    bufs.rollout_opp_tmp[l] = opp_reach[l];
                }
                simd_ops::add_slices(out_ev, &bufs.rollout_ev_tmp, stride);
            }
        }
        ArenaNode::Chance {
            inv_valid_runouts,
            branches,
        } => {
            let inv_norm = *inv_valid_runouts;
            let mut accum_ev = core::mem::take(&mut bufs.chance_accum_ev[chance_depth]);
            let mut cr_opp = core::mem::take(&mut bufs.chance_reach0[chance_depth]);
            let mut cev = core::mem::take(&mut bufs.chance_ev_tmp[chance_depth]);

            accum_ev[..stride].fill(0.0);
            cr_opp[..stride].copy_from_slice(&opp_reach[..stride]);

            for br in branches {
                let rep_card = br.rep_card as usize;
                let blocked_list = &combos.combos_by_card[rep_card];
                for &loc in blocked_list {
                    cr_opp[loc as usize] = 0.0;
                }
                best_response_traverse(
                    tree,
                    br.child_node,
                    br_player,
                    &cr_opp,
                    depth + 1,
                    chance_depth + 1,
                    bufs,
                    &mut cev,
                );
                for &loc in blocked_list {
                    let l = loc as usize;
                    cev[l] = 0.0;
                    cr_opp[l] = opp_reach[l];
                }
                let rep_s = br.rep_suit as usize;
                let dup_n = br.dup_count as usize;
                if dup_n == 0 {
                    simd_ops::add_slices(&mut accum_ev, &cev, stride);
                } else {
                    for i in 0..count {
                        let mut v = cev[i];
                        for d in 0..dup_n {
                            let dup_s = br.dup_suits[d] as usize;
                            v += cev[combos.swap_local(rep_s, dup_s, i)];
                        }
                        accum_ev[i] += v;
                    }
                }
            }
            for i in 0..count {
                out_ev[i] = accum_ev[i] * inv_norm;
            }
            for v in &mut out_ev[count..stride] {
                *v = 0.0;
            }
            bufs.chance_accum_ev[chance_depth] = accum_ev;
            bufs.chance_reach0[chance_depth] = cr_opp;
            bufs.chance_ev_tmp[chance_depth] = cev;
        }
        ArenaNode::Decision {
            player,
            slot_offset,
            actions,
            children,
            ..
        } => {
            let num_actions = actions.len();
            let mut child_evs = core::mem::take(&mut bufs.child_evs[depth]);

            if *player == br_player {
                for a in 0..num_actions {
                    best_response_traverse(
                        tree,
                        children[a],
                        br_player,
                        opp_reach,
                        depth + 1,
                        chance_depth,
                        bufs,
                        &mut child_evs[a],
                    );
                }
                for i in 0..count {
                    let mut best = f32::NEG_INFINITY;
                    for a in 0..num_actions {
                        if child_evs[a][i] > best {
                            best = child_evs[a][i];
                        }
                    }
                    out_ev[i] = best;
                }
                for v in &mut out_ev[count..stride] {
                    *v = 0.0;
                }
            } else {
                let mut strat = core::mem::take(&mut bufs.strat_scratch[depth]);
                let mut next_opp = core::mem::take(&mut bufs.reach_scratch[depth]);
                compute_average_strategy(
                    &bufs.strat_sums,
                    *slot_offset,
                    num_actions,
                    count,
                    stride,
                    &mut strat,
                );
                out_ev[..stride].fill(0.0);
                for a in 0..num_actions {
                    let st_slice = &strat[a * stride..(a + 1) * stride];
                    let has_mass = simd_ops::mul_slices_and_check_nonzero(
                        &mut next_opp,
                        opp_reach,
                        st_slice,
                        stride,
                    );
                    if !has_mass {
                        continue;
                    }
                    best_response_traverse(
                        tree,
                        children[a],
                        br_player,
                        &next_opp,
                        depth + 1,
                        chance_depth,
                        bufs,
                        &mut child_evs[a],
                    );
                    simd_ops::add_slices(out_ev, &child_evs[a], stride);
                }
                bufs.strat_scratch[depth] = strat;
                bufs.reach_scratch[depth] = next_opp;
            }

            bufs.child_evs[depth] = child_evs;
        }
    }
}
