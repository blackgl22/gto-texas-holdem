//! Unified Multi-Street Subgame Tree Representation & Builder.
//!
//! Supports:
//! 1. **River (`board_len == 5`)**: Exact 1-street multi-sizing betting tree down to Showdown.
//! 2. **Turn (`board_len == 4`)**: Exact 2-street Turn + River betting tree with lossless suit-isomorphic
//!    River `ChanceNode` branches and exact `1 / 44` Bayesian card-removal normalization.
//! 3. **Flop (`board_len == 3`)**: Depth-limited 2-betting-street Flop + Turn betting tree with lossless
//!    suit-isomorphic Turn `ChanceNode` branches (`1 / 45` normalization) and Quasi-Monte-Carlo
//!    exact 48-River rollout showdown leaves (`48 / 44` normalization), plus exact Flop All-In leaves.

use crate::cards::{card_tables, COMBO_COUNT};
use crate::evaluator::{eval_tables, evaluate_mask64};
use crate::isomorphism::{build_canonical_runouts, CanonicalChanceCard};

pub const ACTION_FOLD: u8 = 0;
pub const ACTION_CHECK: u8 = 1;
pub const ACTION_CALL: u8 = 2;
pub const ACTION_BET: u8 = 3;
pub const ACTION_RAISE: u8 = 4;
pub const ACTION_ALLIN: u8 = 5;

#[derive(Clone, Copy, Debug)]
pub struct TreeAction {
    pub kind: u8,
    /// Total chips invested in the ENTIRE subgame (since root) by the acting player after this action.
    pub target_subgame_inv: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ShowdownItem {
    pub loc: u16,
    pub c0: u8,
    pub c1: u8,
}

#[derive(Clone, Debug)]
pub struct PrecomputedShowdown {
    /// Contiguous packed `(loc, c0, c1)` items sorted ascending by exact 7-card river score.
    pub items: Vec<ShowdownItem>,
    /// Exclusive end offsets in `items` for each tied-score equivalence group.
    pub group_ends: Vec<u16>,
}

#[derive(Clone, Debug)]
pub struct ChanceBranch {
    pub rep_card: u8,
    pub rep_suit: u8,
    pub dup_suits: [u8; 3],
    pub dup_count: u8,
    pub child_node: u32,
}

#[derive(Clone, Debug)]
pub enum ArenaNode {
    Decision {
        decision_id: u32,
        player: u8,
        /// Offset into flat `(regrets, prev_regrets, strat_sums)` buffer in units of `M` floats.
        slot_offset: usize,
        actions: Vec<TreeAction>,
        children: Vec<u32>,
    },
    Fold {
        folder: u8,
        /// Zero-sum payoff magnitude: `pot_base * 0.5 + folder_subgame_inv`.
        payoff_mag: f32,
    },
    Showdown {
        half_pot: f32,
        showdown_id: u32,
    },
    Chance {
        /// Exact conditional normalization `1.0 / (remaining_deck - 4)` (`1/44` on Turn->River, `1/45` on Flop->Turn).
        inv_valid_runouts: f32,
        branches: Vec<ChanceBranch>,
    },
    /// Used at Turn-Call leaves inside a Flop subgame: cycles uniformly across all 48 exact River
    /// showdowns for `turn_card` (4 stratified sweeps per iteration -> full 48-river cycle every 12 iters).
    TurnRiverRollout {
        turn_slot: u16,
        half_pot: f32,
    },
    /// Used when players go All-In directly on the Flop: cycles across all `C(49, 2) = 1,176` unordered
    /// `(turn, river)` runout pairs with exact `1176 / (990 * sweeps_per_iter)` normalization.
    FlopAllInRollout {
        half_pot: f32,
    },
}

pub struct ActiveCombos {
    pub count: usize,
    /// Padded up to a multiple of 4 for clean `f32x4` SIMD loops.
    pub stride: usize,
    pub global_idx: Vec<u16>,
    pub global_to_local: [u16; COMBO_COUNT],
    pub c0: Vec<u8>,
    pub c1: Vec<u8>,
    pub mask64: Vec<u64>,
    pub init_reach0: Vec<f32>,
    pub init_reach1: Vec<f32>,
    /// Sparse list of local combo indices (`0..count`) containing each card `0..51` (~15 entries vs scanning 500+).
    pub combos_by_card: [Vec<u16>; 52],
    /// Local index permutation `local_suit_swap[s_a][s_b][local_i]` -> `local_j`.
    pub local_suit_swap: Vec<u16>, // [4 * 4 * count]
}

impl ActiveCombos {
    #[inline(always)]
    pub fn swap_local(&self, s_a: usize, s_b: usize, local_i: usize) -> usize {
        self.local_suit_swap[(s_a * 4 + s_b) * self.count + local_i] as usize
    }
}

pub struct SubgameTree {
    pub nodes: Vec<ArenaNode>,
    pub root_node: u32,
    pub decision_count: u32,
    /// Total number of `(node, action)` slots across all Decision nodes.
    pub total_action_slots: usize,
    pub pot_base: f32,
    pub combos: ActiveCombos,
    pub showdowns: Vec<PrecomputedShowdown>,
    /// For Flop subgames: `turn_river_table[turn_slot * 48 + r_idx]` -> `(river_card, showdown_id)`.
    pub turn_cards_for_rollout: Vec<u8>,
    pub turn_river_table: Vec<(u8, u32)>,
    /// For Flop All-In leaves: all 1,176 `(card_u, card_v, showdown_id)` entries.
    pub flop_allin_pairs: Vec<(u8, u8, u32)>,
}

pub struct SubgameParams {
    pub board: Vec<u8>,
    pub pot: f32,
    pub to_call: f32,
    pub stack0: f32,
    pub stack1: f32,
    pub min_raise_inc: f32,
    pub can_raise_root: bool,
    pub is_closing_check_root: bool,
    /// Position in subsequent streets (`Turn`, `River`): `true` if Player 0 (root actor) acts LAST (IP) on future streets,
    /// `false` if Player 0 acts FIRST (OOP) on future streets.
    pub root_actor_is_ip_postflop: bool,
    pub force_include_combo: i32,
    pub max_active_combos: usize,
    pub enable_isomorphism: bool,
    pub range0: [f32; COMBO_COUNT],
    pub range1: [f32; COMBO_COUNT],
}

pub fn build_active_combos(
    board_mask64: u64,
    range0: &[f32; COMBO_COUNT],
    range1: &[f32; COMBO_COUNT],
    force_include_combo: i32,
    max_active: usize,
) -> ActiveCombos {
    let tables = card_tables();
    let forced = if force_include_combo >= 0 && (force_include_combo as usize) < COMBO_COUNT {
        Some(force_include_combo as usize)
    } else {
        None
    };

    let mut candidates: Vec<(usize, u32)> = Vec::with_capacity(COMBO_COUNT);
    for g in 0..COMBO_COUNT {
        if (tables.combo_mask64[g] & board_mask64) != 0 {
            continue;
        }
        let w = range0[g].max(0.0) + range1[g].max(0.0);
        if w > 1e-7 || forced == Some(g) {
            if forced == Some(g) {
                candidates.push((g, u32::MAX));
            } else {
                // Quantize combined reach weight into 32 coarse buckets, then break ties deterministically
                // by a suit-invariant hash of `(high_rank, low_rank, is_suited)` so all 4 suits and all
                // strength tiers (nuts, medium bluff-catchers, draws, air) are proportionally represented!
                let c0 = tables.combo_c0[g] as usize;
                let c1 = tables.combo_c1[g] as usize;
                let r0 = c0 % 13;
                let r1 = c1 % 13;
                let (hi, lo) = if r0 >= r1 { (r0, r1) } else { (r1, r0) };
                let suited = usize::from(c0 / 13 == c1 / 13);
                let canon_id = (hi * 14 + lo) * 2 + suited;
                let canon_hash = ((canon_id as u32).wrapping_mul(2654435761)) >> 16;
                let w_bucket = ((w.min(2.0) * 16.0) as u32).min(32);
                let priority = (w_bucket << 16) | (canon_hash & 0xFFFF);
                candidates.push((g, priority));
            }
        }
    }

    if candidates.is_empty() {
        for g in 0..COMBO_COUNT {
            if (tables.combo_mask64[g] & board_mask64) == 0 {
                candidates.push((g, 1));
            }
        }
    }

    let mut selected_flag = [false; COMBO_COUNT];
    if candidates.len() > max_active {
        candidates.sort_unstable_by(|a, b| b.1.cmp(&a.1));
        for &(g, _) in candidates.iter().take(max_active) {
            selected_flag[g] = true;
        }
        // Close `selected_flag` under absent-suit swaps so suit isomorphism permutations are always total!
        let suit_absent = [
            (board_mask64 & 0x1FFF) == 0,
            ((board_mask64 >> 16) & 0x1FFF) == 0,
            ((board_mask64 >> 32) & 0x1FFF) == 0,
            ((board_mask64 >> 48) & 0x1FFF) == 0,
        ];
        for _pass in 0..2 {
            for s_a in 0..4 {
                if !suit_absent[s_a] {
                    continue;
                }
                for s_b in (s_a + 1)..4 {
                    if !suit_absent[s_b] {
                        continue;
                    }
                    for g in 0..COMBO_COUNT {
                        if selected_flag[g] {
                            let partner = tables.suit_swap_combo[s_a][s_b][g] as usize;
                            if (tables.combo_mask64[partner] & board_mask64) == 0 {
                                selected_flag[partner] = true;
                            }
                        }
                    }
                }
            }
        }
    } else {
        for &(g, _) in &candidates {
            selected_flag[g] = true;
        }
    }

    let mut global_idx = Vec::with_capacity(COMBO_COUNT);
    let mut global_to_local = [u16::MAX; COMBO_COUNT];
    for g in 0..COMBO_COUNT {
        if selected_flag[g] {
            global_to_local[g] = global_idx.len() as u16;
            global_idx.push(g as u16);
        }
    }

    let count = global_idx.len();
    let stride = (count + 3) & !3; // multiple of 4 for SIMD128

    let mut c0 = vec![0u8; count];
    let mut c1 = vec![0u8; count];
    let mut mask64 = vec![0u64; count];
    let mut init_reach0 = vec![0.0f32; stride];
    let mut init_reach1 = vec![0.0f32; stride];

    let mut sum0 = 0.0f32;
    let mut sum1 = 0.0f32;
    const TREMBLING_FLOOR: f32 = 1.5e-3;

    for (loc, &g_u16) in global_idx.iter().enumerate() {
        let g = g_u16 as usize;
        c0[loc] = tables.combo_c0[g];
        c1[loc] = tables.combo_c1[g];
        mask64[loc] = tables.combo_mask64[g];
        let w0 = range0[g].max(0.0);
        let w1 = range1[g].max(0.0);
        init_reach0[loc] = w0;
        init_reach1[loc] = w1;
        sum0 += w0;
        sum1 += w1;
    }

    normalize_with_floor(&mut init_reach0[..count], sum0, TREMBLING_FLOOR);
    normalize_with_floor(&mut init_reach1[..count], sum1, TREMBLING_FLOOR);

    let mut local_suit_swap = vec![0u16; 16 * count];
    for s_a in 0..4 {
        for s_b in 0..4 {
            let base = (s_a * 4 + s_b) * count;
            for loc in 0..count {
                let g = global_idx[loc] as usize;
                let gs = tables.suit_swap_combo[s_a][s_b][g] as usize;
                let ls = global_to_local[gs];
                local_suit_swap[base + loc] = if ls != u16::MAX { ls } else { loc as u16 };
            }
        }
    }

    let mut combos_by_card: [Vec<u16>; 52] = core::array::from_fn(|_| Vec::with_capacity(24));
    for loc in 0..count {
        combos_by_card[c0[loc] as usize].push(loc as u16);
        combos_by_card[c1[loc] as usize].push(loc as u16);
    }

    ActiveCombos {
        count,
        stride,
        global_idx,
        global_to_local,
        c0,
        c1,
        mask64,
        init_reach0,
        init_reach1,
        combos_by_card,
        local_suit_swap,
    }
}

fn normalize_with_floor(arr: &mut [f32], sum: f32, eps: f32) {
    let n = arr.len();
    if n == 0 {
        return;
    }
    let uni = 1.0 / (n as f32);
    if sum <= 1e-8 {
        arr.fill(uni);
        return;
    }
    let inv = 1.0 / sum;
    for v in arr.iter_mut() {
        *v = (1.0 - eps) * (*v * inv) + eps * uni;
    }
}

pub fn build_precomputed_showdown(board5_mask64: u64, combos: &ActiveCombos) -> PrecomputedShowdown {
    let eval = eval_tables();
    let mut scored: Vec<(u32, u16)> = Vec::with_capacity(combos.count);

    for loc in 0..combos.count {
        let cm = combos.mask64[loc];
        if (cm & board5_mask64) != 0 {
            continue;
        }
        let sc = evaluate_mask64(board5_mask64 | cm, eval);
        scored.push((sc, loc as u16));
    }

    scored.sort_unstable_by_key(|&(sc, _)| sc);

    let mut items = Vec::with_capacity(scored.len());
    let mut group_ends = Vec::with_capacity(scored.len());

    let mut idx = 0usize;
    while idx < scored.len() {
        let s = scored[idx].0;
        while idx < scored.len() && scored[idx].0 == s {
            let loc = scored[idx].1 as usize;
            items.push(ShowdownItem {
                loc: loc as u16,
                c0: combos.c0[loc],
                c1: combos.c1[loc],
            });
            idx += 1;
        }
        group_ends.push(idx as u16);
    }

    PrecomputedShowdown {
        items,
        group_ends,
    }
}

struct BuilderCtx {
    nodes: Vec<ArenaNode>,
    decision_count: u32,
    total_action_slots: usize,
    pot_base: f32,
    max_inv0: f32,
    max_inv1: f32,
    min_raise_inc: f32,
    oop_player_next_street: u8,
    showdowns: Vec<PrecomputedShowdown>,
    // Cached Turn->River canonical runouts & shared `showdown_id` per River card (`board_len == 4`)
    turn_canonical_rivers: Vec<CanonicalChanceCard>,
    turn_river_sid_cache: [u32; 52],
    // Cached Flop->Turn runout metadata (`board_len == 3`)
    flop_canonical_turns: Vec<CanonicalChanceCard>,
    turn_card_to_slot: [u16; 52],
    has_flop_allin: bool,
}

#[derive(Clone, Copy)]
struct StreetBetProfile {
    bet_fracs: &'static [f32],
    raise_frac: f32,
    max_raises: u8,
}

const ROOT_RICH_PROFILE: StreetBetProfile = StreetBetProfile {
    bet_fracs: &[0.33, 0.75, 1.25],
    raise_frac: 0.75,
    max_raises: 2,
};

const FLOP_ROOT_PROFILE: StreetBetProfile = StreetBetProfile {
    bet_fracs: &[0.33, 0.75],
    raise_frac: 0.75,
    max_raises: 1,
};

const CONTINUATION_COMPACT_PROFILE: StreetBetProfile = StreetBetProfile {
    bet_fracs: &[0.70],
    raise_frac: 0.80,
    max_raises: 1,
};

const CONTINUATION_HIGH_SPR_PROFILE: StreetBetProfile = StreetBetProfile {
    bet_fracs: &[0.66],
    raise_frac: 0.85,
    max_raises: 1,
};

pub fn build_subgame_tree(params: &SubgameParams) -> SubgameTree {
    let tables = card_tables();
    let mut board_mask64 = 0u64;
    for &c in &params.board {
        board_mask64 |= tables.card_mask64[c as usize];
    }

    let combos = build_active_combos(
        board_mask64,
        &params.range0,
        &params.range1,
        params.force_include_combo,
        params.max_active_combos,
    );

    let pot_base = (params.pot - params.to_call).max(1.0);
    let max_inv0 = params.stack0.max(0.0);
    let max_inv1 = (params.stack1 + params.to_call).max(0.0);
    let oop_player_next_street = if params.root_actor_is_ip_postflop { 1u8 } else { 0u8 };

    let board_len = params.board.len();
    let mut showdowns = Vec::new();
    let mut turn_canonical_rivers = Vec::new();
    let mut turn_river_sid_cache = [u32::MAX; 52];
    let mut flop_canonical_turns = Vec::new();
    let mut turn_card_to_slot = [u16::MAX; 52];
    let mut turn_cards_for_rollout = Vec::new();
    let mut turn_river_table = Vec::new();
    let mut pair_showdown_id = [[u32::MAX; 52]; 52];

    if board_len == 5 {
        showdowns.push(build_precomputed_showdown(board_mask64, &combos));
    } else if board_len == 4 {
        // Precompute canonical River cards & their PrecomputedShowdowns ONCE for the entire Turn subgame!
        turn_canonical_rivers = build_canonical_runouts(
            board_mask64,
            &params.range0,
            &params.range1,
            params.enable_isomorphism,
        );
        for rc in &turn_canonical_rivers {
            let r_card = rc.rep_card as usize;
            let b5 = board_mask64 | tables.card_mask64[r_card];
            let sid = showdowns.len() as u32;
            showdowns.push(build_precomputed_showdown(b5, &combos));
            turn_river_sid_cache[r_card] = sid;
        }
    } else if board_len == 3 {
        // Precompute canonical Turn cards and all 48 River PrecomputedShowdowns per canonical Turn card
        // (sharing unordered `{u, v}` showdowns so at most C(49,2) = 1,176 tables are built!)
        flop_canonical_turns = build_canonical_runouts(
            board_mask64,
            &params.range0,
            &params.range1,
            params.enable_isomorphism,
        );

        for (slot, tc) in flop_canonical_turns.iter().enumerate() {
            let t_card = tc.rep_card as usize;
            turn_card_to_slot[t_card] = slot as u16;
            turn_cards_for_rollout.push(t_card as u8);

            for r_card in 0..52usize {
                if r_card == t_card || (board_mask64 & tables.card_mask64[r_card]) != 0 {
                    continue;
                }
                let (u, v) = if t_card < r_card {
                    (t_card, r_card)
                } else {
                    (r_card, t_card)
                };
                let mut sid = pair_showdown_id[u][v];
                if sid == u32::MAX {
                    let b5 = board_mask64 | tables.card_mask64[u] | tables.card_mask64[v];
                    sid = showdowns.len() as u32;
                    showdowns.push(build_precomputed_showdown(b5, &combos));
                    pair_showdown_id[u][v] = sid;
                    pair_showdown_id[v][u] = sid;
                }
                turn_river_table.push((r_card as u8, sid));
            }
        }
        debug_assert_eq!(turn_river_table.len(), flop_canonical_turns.len() * 48);
    }

    let min_raise_inc = params.min_raise_inc.max(1.0);
    let mut ctx = BuilderCtx {
        nodes: Vec::with_capacity(4096),
        decision_count: 0,
        total_action_slots: 0,
        pot_base,
        max_inv0,
        max_inv1,
        min_raise_inc,
        oop_player_next_street,
        showdowns,
        turn_canonical_rivers,
        turn_river_sid_cache,
        flop_canonical_turns,
        turn_card_to_slot,
        has_flop_allin: false,
    };

    let root_node = build_street_node(
        &mut ctx,
        params,
        board_mask64,
        board_len,
        true,
        0,
        0.0,
        params.to_call,
        min_raise_inc,
        0,
        params.is_closing_check_root,
        params.can_raise_root,
        None,
    );

    let BuilderCtx {
        nodes,
        decision_count,
        total_action_slots,
        mut showdowns,
        has_flop_allin,
        ..
    } = ctx;

    let mut flop_allin_pairs = Vec::new();
    if board_len == 3 && has_flop_allin {
        // Reuse existing `pair_showdown_id[u][v]` tables and build any missing `{u, v}` pairs
        let mut rem_cards = Vec::with_capacity(49);
        for c in 0..52usize {
            if (board_mask64 & tables.card_mask64[c]) == 0 {
                rem_cards.push(c as u8);
            }
        }
        for i in 0..rem_cards.len() {
            for j in (i + 1)..rem_cards.len() {
                let u = rem_cards[i] as usize;
                let v = rem_cards[j] as usize;
                let mut sid = pair_showdown_id[u][v];
                if sid == u32::MAX {
                    let b5 = board_mask64 | tables.card_mask64[u] | tables.card_mask64[v];
                    sid = showdowns.len() as u32;
                    showdowns.push(build_precomputed_showdown(b5, &combos));
                    pair_showdown_id[u][v] = sid;
                    pair_showdown_id[v][u] = sid;
                }
                flop_allin_pairs.push((u as u8, v as u8, sid));
            }
        }
    }

    SubgameTree {
        nodes,
        root_node,
        decision_count,
        total_action_slots,
        pot_base,
        combos,
        showdowns,
        turn_cards_for_rollout,
        turn_river_table,
        flop_allin_pairs,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_street_node(
    ctx: &mut BuilderCtx,
    params: &SubgameParams,
    board_mask64: u64,
    board_len: usize,
    is_root_street: bool,
    player: u8,
    inv0: f32,
    inv1: f32,
    last_full_inc: f32,
    raise_depth: u8,
    check_closes: bool,
    allow_raise: bool,
    active_showdown_id: Option<u32>,
) -> u32 {
    let my_inv = if player == 0 { inv0 } else { inv1 };
    let opp_inv = if player == 0 { inv1 } else { inv0 };
    let my_max = if player == 0 { ctx.max_inv0 } else { ctx.max_inv1 };
    let opp_max = if player == 0 { ctx.max_inv1 } else { ctx.max_inv0 };
    let eff_cap = my_max.min(opp_max);
    let to_match = (opp_inv - my_inv).max(0.0);
    let current_pot = ctx.pot_base + inv0 + inv1;
    let opp = 1 - player;

    let spr = (eff_cap - opp_inv).max(0.0) / current_pot.max(1.0);
    let profile = if is_root_street {
        if board_len == 3 {
            FLOP_ROOT_PROFILE
        } else {
            ROOT_RICH_PROFILE
        }
    } else if spr > 6.5 {
        CONTINUATION_HIGH_SPR_PROFILE
    } else {
        CONTINUATION_COMPACT_PROFILE
    };

    let mut actions = Vec::with_capacity(5);
    let mut children = Vec::with_capacity(5);

    if to_match <= 1e-4 {
        // Facing no bet: Check + discrete Bet sizes
        actions.push(TreeAction {
            kind: ACTION_CHECK,
            target_subgame_inv: my_inv,
        });
        if check_closes || eff_cap <= my_inv + 1e-4 {
            let child = build_street_transition_or_showdown(
                ctx,
                params,
                board_mask64,
                board_len,
                inv0,
                inv1,
                active_showdown_id,
            );
            children.push(child);
        } else {
            let child = build_street_node(
                ctx,
                params,
                board_mask64,
                board_len,
                is_root_street,
                opp,
                inv0,
                inv1,
                ctx.min_raise_inc,
                raise_depth,
                true,
                true,
                active_showdown_id,
            );
            children.push(child);
        }

        let rem_eff = eff_cap - my_inv;
        if rem_eff > 1e-4 {
            let min_bet = rem_eff.min(ctx.min_raise_inc);
            let mut bet_targets: Vec<(f32, bool)> = Vec::with_capacity(4);

            for &frac in profile.bet_fracs {
                let raw_amt = (current_pot * frac).round();
                let clamped = raw_amt.max(min_bet).min(rem_eff);
                let is_allin = clamped >= rem_eff * 0.82;
                let final_target = my_inv + if is_allin { rem_eff } else { clamped };
                let dup_tol = (min_bet * 0.35).max(current_pot * 0.13);
                if !bet_targets.iter().any(|&(t, _)| (t - final_target).abs() <= dup_tol) {
                    bet_targets.push((final_target, is_allin));
                }
            }

            let allin_spr_cap = if is_root_street { 2.4 } else { 1.55 };
            if rem_eff <= current_pot * allin_spr_cap && !bet_targets.iter().any(|&(_, a)| a) {
                bet_targets.push((my_inv + rem_eff, true));
            }

            bet_targets.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(core::cmp::Ordering::Equal));

            for (target, is_allin) in bet_targets {
                let next_inv0 = if player == 0 { target } else { inv0 };
                let next_inv1 = if player == 1 { target } else { inv1 };
                let inc = last_full_inc.max(target - my_inv);
                actions.push(TreeAction {
                    kind: if is_allin { ACTION_ALLIN } else { ACTION_BET },
                    target_subgame_inv: target,
                });
                let child = build_street_node(
                    ctx,
                    params,
                    board_mask64,
                    board_len,
                    is_root_street,
                    opp,
                    next_inv0,
                    next_inv1,
                    inc,
                    0,
                    true,
                    !is_allin,
                    active_showdown_id,
                );
                children.push(child);
            }
        }
    } else {
        // Facing a bet/raise: Fold, Call, and optional Raise/All-In
        actions.push(TreeAction {
            kind: ACTION_FOLD,
            target_subgame_inv: my_inv,
        });
        let fold_id = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::Fold {
            folder: player,
            payoff_mag: ctx.pot_base * 0.5 + my_inv,
        });
        children.push(fold_id);

        let call_target = my_max.min(opp_inv);
        let next_call0 = if player == 0 { call_target } else { inv0 };
        let next_call1 = if player == 1 { call_target } else { inv1 };
        actions.push(TreeAction {
            kind: if call_target >= my_max - 1e-4 && call_target < opp_inv - 1e-4 {
                ACTION_ALLIN
            } else {
                ACTION_CALL
            },
            target_subgame_inv: call_target,
        });
        let call_child = build_street_transition_or_showdown(
            ctx,
            params,
            board_mask64,
            board_len,
            next_call0,
            next_call1,
            active_showdown_id,
        );
        children.push(call_child);

        let min_raise_to = opp_inv + last_full_inc.max(1.0);
        if allow_raise && raise_depth < profile.max_raises && eff_cap > opp_inv + 1e-4 {
            let mut raise_targets: Vec<(f32, bool)> = Vec::with_capacity(2);
            if eff_cap <= min_raise_to * 1.15 || raise_depth + 1 >= profile.max_raises {
                raise_targets.push((eff_cap, true));
            } else {
                let pot_after_call = current_pot + to_match;
                let std_raise = min_raise_to.max(opp_inv + pot_after_call * profile.raise_frac).round();
                let is_std_allin = std_raise >= eff_cap * 0.82;
                let final_std = if is_std_allin { eff_cap } else { eff_cap.min(std_raise) };
                raise_targets.push((final_std, is_std_allin));

                if !is_std_allin && eff_cap <= current_pot * 2.8 && eff_cap > final_std * 1.35 {
                    raise_targets.push((eff_cap, true));
                }
            }

            for (target, is_allin) in raise_targets {
                let next_inv0 = if player == 0 { target } else { inv0 };
                let next_inv1 = if player == 1 { target } else { inv1 };
                let next_inc = last_full_inc.max(target - opp_inv);
                actions.push(TreeAction {
                    kind: if is_allin { ACTION_ALLIN } else { ACTION_RAISE },
                    target_subgame_inv: target,
                });
                let child = build_street_node(
                    ctx,
                    params,
                    board_mask64,
                    board_len,
                    is_root_street,
                    opp,
                    next_inv0,
                    next_inv1,
                    next_inc,
                    raise_depth + 1,
                    true,
                    !is_allin,
                    active_showdown_id,
                );
                children.push(child);
            }
        }
    }

    let decision_id = ctx.decision_count;
    ctx.decision_count += 1;
    let slot_offset = ctx.total_action_slots;
    ctx.total_action_slots += actions.len();

    let node_idx = ctx.nodes.len() as u32;
    ctx.nodes.push(ArenaNode::Decision {
        decision_id,
        player,
        slot_offset,
        actions,
        children,
    });
    node_idx
}

fn build_street_transition_or_showdown(
    ctx: &mut BuilderCtx,
    params: &SubgameParams,
    board_mask64: u64,
    board_len: usize,
    inv0: f32,
    inv1: f32,
    active_showdown_id: Option<u32>,
) -> u32 {
    let matched_inv = inv0.min(inv1);
    let half_pot = ctx.pot_base * 0.5 + matched_inv;
    let eff_cap = ctx.max_inv0.min(ctx.max_inv1);
    let both_all_in = matched_inv >= eff_cap - 1e-4;

    if board_len >= 5 {
        let sid = active_showdown_id.unwrap_or(0);
        let idx = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::Showdown {
            half_pot,
            showdown_id: sid,
        });
        return idx;
    }

    if board_len == 4 {
        // Turn -> River transition: reuse precomputed canonical River showdowns (`1 / 44` conditional weight)
        let runouts = ctx.turn_canonical_rivers.clone();
        let mut branches = Vec::with_capacity(runouts.len());

        let tables = card_tables();
        for rc in runouts {
            let r_card = rc.rep_card as usize;
            let b5 = board_mask64 | tables.card_mask64[r_card];
            let sid = ctx.turn_river_sid_cache[r_card];

            let child_node = if both_all_in {
                let s_node = ctx.nodes.len() as u32;
                ctx.nodes.push(ArenaNode::Showdown {
                    half_pot,
                    showdown_id: sid,
                });
                s_node
            } else {
                build_street_node(
                    ctx,
                    params,
                    b5,
                    5,
                    false,
                    ctx.oop_player_next_street,
                    inv0,
                    inv1,
                    ctx.min_raise_inc,
                    0,
                    false,
                    true,
                    Some(sid),
                )
            };

            branches.push(ChanceBranch {
                rep_card: rc.rep_card,
                rep_suit: rc.rep_card / 13,
                dup_suits: rc.dup_suits,
                dup_count: rc.dup_count,
                child_node,
            });
        }

        let c_idx = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::Chance {
            inv_valid_runouts: 1.0 / 44.0, // 48 remaining River cards minus 4 disjoint hole cards = 44
            branches,
        });
        return c_idx;
    }

    // `board_len == 3`: Flop -> Turn transition
    if both_all_in {
        ctx.has_flop_allin = true;
        let idx = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::FlopAllInRollout { half_pot });
        return idx;
    }

    // If we are ALREADY on the Turn inside a Flop subgame (`board_mask64.count_ones() == 4`),Wait:
    // Notice `board_len` tracks current street length (`3` on Flop, `4` on Turn)!
    let runouts = ctx.flop_canonical_turns.clone();
    let mut branches = Vec::with_capacity(runouts.len());

    for tc in runouts {
        let t_card = tc.rep_card as usize;
        let turn_slot = ctx.turn_card_to_slot[t_card];

        let child_node = build_flop_turn_node(
            ctx,
            ctx.oop_player_next_street,
            inv0,
            inv1,
            ctx.min_raise_inc,
            0,
            false,
            true,
            turn_slot,
        );

        branches.push(ChanceBranch {
            rep_card: tc.rep_card,
            rep_suit: tc.rep_card / 13,
            dup_suits: tc.dup_suits,
            dup_count: tc.dup_count,
            child_node,
        });
    }

    let c_idx = ctx.nodes.len() as u32;
    ctx.nodes.push(ArenaNode::Chance {
        inv_valid_runouts: 1.0 / 45.0, // 49 remaining Turn cards minus 4 disjoint hole cards = 45
        branches,
    });
    c_idx
}

#[allow(clippy::too_many_arguments)]
fn build_flop_turn_node(
    ctx: &mut BuilderCtx,
    player: u8,
    inv0: f32,
    inv1: f32,
    last_full_inc: f32,
    raise_depth: u8,
    check_closes: bool,
    allow_raise: bool,
    turn_slot: u16,
) -> u32 {
    let my_inv = if player == 0 { inv0 } else { inv1 };
    let opp_inv = if player == 0 { inv1 } else { inv0 };
    let my_max = if player == 0 { ctx.max_inv0 } else { ctx.max_inv1 };
    let opp_max = if player == 0 { ctx.max_inv1 } else { ctx.max_inv0 };
    let eff_cap = my_max.min(opp_max);
    let to_match = (opp_inv - my_inv).max(0.0);
    let current_pot = ctx.pot_base + inv0 + inv1;
    let opp = 1 - player;

    let spr = (eff_cap - opp_inv).max(0.0) / current_pot.max(1.0);
    let profile = if spr > 6.5 {
        CONTINUATION_HIGH_SPR_PROFILE
    } else {
        CONTINUATION_COMPACT_PROFILE
    };

    let mut actions = Vec::with_capacity(4);
    let mut children = Vec::with_capacity(4);

    if to_match <= 1e-4 {
        actions.push(TreeAction {
            kind: ACTION_CHECK,
            target_subgame_inv: my_inv,
        });
        if check_closes || eff_cap <= my_inv + 1e-4 {
            let leaf = ctx.nodes.len() as u32;
            ctx.nodes.push(ArenaNode::TurnRiverRollout {
                turn_slot,
                half_pot: ctx.pot_base * 0.5 + inv0.min(inv1),
            });
            children.push(leaf);
        } else {
            let child = build_flop_turn_node(
                ctx,
                opp,
                inv0,
                inv1,
                ctx.min_raise_inc,
                raise_depth,
                true,
                true,
                turn_slot,
            );
            children.push(child);
        }

        let rem_eff = eff_cap - my_inv;
        if rem_eff > 1e-4 {
            let min_bet = rem_eff.min(ctx.min_raise_inc);
            let mut bet_targets: Vec<(f32, bool)> = Vec::with_capacity(3);
            for &frac in profile.bet_fracs {
                let raw_amt = (current_pot * frac).round();
                let clamped = raw_amt.max(min_bet).min(rem_eff);
                let is_allin = clamped >= rem_eff * 0.82;
                let final_target = my_inv + if is_allin { rem_eff } else { clamped };
                let dup_tol = (min_bet * 0.35).max(current_pot * 0.14);
                if !bet_targets.iter().any(|&(t, _)| (t - final_target).abs() <= dup_tol) {
                    bet_targets.push((final_target, is_allin));
                }
            }
            if rem_eff <= current_pot * 1.55 && !bet_targets.iter().any(|&(_, a)| a) {
                bet_targets.push((my_inv + rem_eff, true));
            }
            bet_targets.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(core::cmp::Ordering::Equal));

            for (target, is_allin) in bet_targets {
                let next_inv0 = if player == 0 { target } else { inv0 };
                let next_inv1 = if player == 1 { target } else { inv1 };
                let inc = last_full_inc.max(target - my_inv);
                actions.push(TreeAction {
                    kind: if is_allin { ACTION_ALLIN } else { ACTION_BET },
                    target_subgame_inv: target,
                });
                let child = build_flop_turn_node(
                    ctx,
                    opp,
                    next_inv0,
                    next_inv1,
                    inc,
                    0,
                    true,
                    !is_allin,
                    turn_slot,
                );
                children.push(child);
            }
        }
    } else {
        actions.push(TreeAction {
            kind: ACTION_FOLD,
            target_subgame_inv: my_inv,
        });
        let fold_id = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::Fold {
            folder: player,
            payoff_mag: ctx.pot_base * 0.5 + my_inv,
        });
        children.push(fold_id);

        let call_target = my_max.min(opp_inv);
        let next_call0 = if player == 0 { call_target } else { inv0 };
        let next_call1 = if player == 1 { call_target } else { inv1 };
        actions.push(TreeAction {
            kind: if call_target >= my_max - 1e-4 && call_target < opp_inv - 1e-4 {
                ACTION_ALLIN
            } else {
                ACTION_CALL
            },
            target_subgame_inv: call_target,
        });
        let leaf = ctx.nodes.len() as u32;
        ctx.nodes.push(ArenaNode::TurnRiverRollout {
            turn_slot,
            half_pot: ctx.pot_base * 0.5 + next_call0.min(next_call1),
        });
        children.push(leaf);

        let min_raise_to = opp_inv + last_full_inc.max(1.0);
        if allow_raise && raise_depth < profile.max_raises && eff_cap > opp_inv + 1e-4 {
            let pot_after_call = current_pot + to_match;
            let std_raise = min_raise_to.max(opp_inv + pot_after_call * profile.raise_frac).round();
            let is_allin = std_raise >= eff_cap * 0.80 || raise_depth + 1 >= profile.max_raises;
            let target = if is_allin { eff_cap } else { eff_cap.min(std_raise) };
            let next_inv0 = if player == 0 { target } else { inv0 };
            let next_inv1 = if player == 1 { target } else { inv1 };
            let next_inc = last_full_inc.max(target - opp_inv);
            actions.push(TreeAction {
                kind: if is_allin { ACTION_ALLIN } else { ACTION_RAISE },
                target_subgame_inv: target,
            });
            let child = build_flop_turn_node(
                ctx,
                opp,
                next_inv0,
                next_inv1,
                next_inc,
                raise_depth + 1,
                true,
                !is_allin,
                turn_slot,
            );
            children.push(child);
        }
    }

    let decision_id = ctx.decision_count;
    ctx.decision_count += 1;
    let slot_offset = ctx.total_action_slots;
    ctx.total_action_slots += actions.len();

    let node_idx = ctx.nodes.len() as u32;
    ctx.nodes.push(ArenaNode::Decision {
        decision_id,
        player,
        slot_offset,
        actions,
        children,
    });
    node_idx
}
