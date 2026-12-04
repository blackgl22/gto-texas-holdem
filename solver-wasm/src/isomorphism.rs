//! Lossless Suit Isomorphism for Turn and Flop Chance Nodes.
//!
//! Two suits `s_a < s_b` are 100% strategically isomorphic at the root of a subgame iff:
//! 1. Neither suit currently appears on the board (`board_suit_mask[s_a] == 0 && board_suit_mask[s_b] == 0`),
//!    ensuring identical flush potential AND identical blocked hole-card rank sets.
//! 2. Both players' prior ranges `(range0, range1)` are symmetric under `s_a <-> s_b` within tolerance.
//!
//! When isomorphic, dealing `(rank, s_b)` yields the exact conjugated counterfactual EV of dealing `(rank, s_a)`
//! via the precomputed combo permutation `suit_swap_combo[s_a][s_b]`.

use crate::cards::{card_tables, CARD_COUNT, COMBO_COUNT};

#[derive(Clone, Debug)]
pub struct CanonicalChanceCard {
    /// Representative card `0..51` whose subtree is explicitly built and traversed.
    pub rep_card: u8,
    /// Additional suits `s_dup` (`s_dup != rep_suit`) merged into `rep_card` at the same rank.
    /// Maximum 3 duplicates (e.g., monotone flop `(3,0,0,0)` merges 3 absent suits into 1!).
    pub dup_suits: [u8; 3],
    pub dup_count: u8,
}

/// Computes canonical chance runout cards from a current board `board_mask64` and player ranges.
pub fn build_canonical_runouts(
    board_mask64: u64,
    range0: &[f32; COMBO_COUNT],
    range1: &[f32; COMBO_COUNT],
    enable_isomorphism: bool,
) -> Vec<CanonicalChanceCard> {
    let tables = card_tables();

    let suit_masks = [
        (board_mask64 & 0x1FFF) as u16,
        ((board_mask64 >> 16) & 0x1FFF) as u16,
        ((board_mask64 >> 32) & 0x1FFF) as u16,
        ((board_mask64 >> 48) & 0x1FFF) as u16,
    ];

    // Identify equivalence classes among absent suits (`suit_masks[s] == 0`)
    let mut rep_suit_for = [0usize, 1, 2, 3];
    if enable_isomorphism {
        for s_b in 1..4 {
            if suit_masks[s_b] != 0 {
                continue;
            }
            for s_a in 0..s_b {
                if suit_masks[s_a] != 0 || rep_suit_for[s_a] != s_a {
                    continue;
                }
                if ranges_symmetric_under_swap(range0, range1, s_a, s_b) {
                    rep_suit_for[s_b] = s_a;
                    break;
                }
            }
        }
    }

    let mut out = Vec::with_capacity(49);
    for rank0 in 0..13usize {
        for s in 0..4usize {
            let card = s * 13 + rank0;
            if (board_mask64 & tables.card_mask64[card]) != 0 {
                continue;
            }
            if rep_suit_for[s] != s {
                // Merged into representative suit `rep_suit_for[s]`
                continue;
            }

            let mut dup_suits = [0u8; 3];
            let mut dup_count = 0usize;
            for other_s in (s + 1)..4usize {
                if rep_suit_for[other_s] == s {
                    let other_card = other_s * 13 + rank0;
                    if (board_mask64 & tables.card_mask64[other_card]) == 0 {
                        dup_suits[dup_count] = other_s as u8;
                        dup_count += 1;
                    }
                }
            }

            out.push(CanonicalChanceCard {
                rep_card: card as u8,
                dup_suits,
                dup_count: dup_count as u8,
            });
        }
    }

    let total_covered: usize = out.iter().map(|c| 1 + c.dup_count as usize).sum();
    let expected_remaining = CARD_COUNT - (board_mask64.count_ones() as usize);
    debug_assert_eq!(total_covered, expected_remaining);

    out
}

fn ranges_symmetric_under_swap(
    range0: &[f32; COMBO_COUNT],
    range1: &[f32; COMBO_COUNT],
    s_a: usize,
    s_b: usize,
) -> bool {
    let swap = &card_tables().suit_swap_combo[s_a][s_b];
    const TOL: f32 = 1.5e-3;
    for i in 0..COMBO_COUNT {
        let j = swap[i] as usize;
        if j <= i {
            continue;
        }
        if (range0[i] - range0[j]).abs() > TOL || (range1[i] - range1[j]).abs() > TOL {
            return false;
        }
    }
    true
}
