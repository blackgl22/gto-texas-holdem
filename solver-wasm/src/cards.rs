//! 52-card and 1,326-combo indexing & 64-bit bitmask tables.
//! Strictly aligned with `@gto/server` (`evaluator.ts` & `rangeTracker.ts`):
//! - Card index `0..51`: `suit = idx / 13` (0=s, 1=h, 2=d, 3=c), `rank0 = idx % 13` (0='2'..12='A').
//! - Combo index `0..1325`: lexicographical `(c0, c1)` with `0 <= c0 < c1 < 52`.
//! - 64-bit card bitmask (`CardMask64`): suit `s` occupies bits `[s*16 .. s*16 + 13)`,
//!   enabling zero-branch 4-suit rank extraction and single-instruction collision checks.

use std::sync::OnceLock;

pub const CARD_COUNT: usize = 52;
pub const COMBO_COUNT: usize = 1326;

pub struct CardTables {
    pub card_mask64: [u64; CARD_COUNT],
    pub combo_c0: [u8; COMBO_COUNT],
    pub combo_c1: [u8; COMBO_COUNT],
    pub combo_mask64: [u64; COMBO_COUNT],
    pub pair_to_combo: [[u16; CARD_COUNT]; CARD_COUNT],
    /// `suit_swap_combo[s_a][s_b][combo_idx]` -> combo index after swapping `s_a <-> s_b`.
    pub suit_swap_combo: [[[u16; COMBO_COUNT]; 4]; 4],
}

static CARD_TABLES: OnceLock<CardTables> = OnceLock::new();

#[inline]
pub fn card_mask64_of(card: usize) -> u64 {
    let suit = card / 13;
    let rank0 = card % 13;
    1u64 << (suit * 16 + rank0)
}

#[inline]
pub fn swap_card_suit(card: usize, s_a: usize, s_b: usize) -> usize {
    let suit = card / 13;
    let rank0 = card % 13;
    let new_suit = if suit == s_a {
        s_b
    } else if suit == s_b {
        s_a
    } else {
        suit
    };
    new_suit * 13 + rank0
}

pub fn card_tables() -> &'static CardTables {
    CARD_TABLES.get_or_init(|| {
        let mut card_mask64 = [0u64; CARD_COUNT];
        for c in 0..CARD_COUNT {
            card_mask64[c] = card_mask64_of(c);
        }

        let mut combo_c0 = [0u8; COMBO_COUNT];
        let mut combo_c1 = [0u8; COMBO_COUNT];
        let mut combo_mask64 = [0u64; COMBO_COUNT];
        let mut pair_to_combo = [[u16::MAX; CARD_COUNT]; CARD_COUNT];

        let mut idx = 0usize;
        for c0 in 0..(CARD_COUNT - 1) {
            for c1 in (c0 + 1)..CARD_COUNT {
                combo_c0[idx] = c0 as u8;
                combo_c1[idx] = c1 as u8;
                combo_mask64[idx] = card_mask64[c0] | card_mask64[c1];
                pair_to_combo[c0][c1] = idx as u16;
                pair_to_combo[c1][c0] = idx as u16;
                idx += 1;
            }
        }
        debug_assert_eq!(idx, COMBO_COUNT);

        let mut suit_swap_combo = [[[0u16; COMBO_COUNT]; 4]; 4];
        for s_a in 0..4 {
            for s_b in 0..4 {
                for i in 0..COMBO_COUNT {
                    if s_a == s_b {
                        suit_swap_combo[s_a][s_b][i] = i as u16;
                    } else {
                        let nc0 = swap_card_suit(combo_c0[i] as usize, s_a, s_b);
                        let nc1 = swap_card_suit(combo_c1[i] as usize, s_a, s_b);
                        suit_swap_combo[s_a][s_b][i] = pair_to_combo[nc0][nc1];
                    }
                }
            }
        }

        CardTables {
            card_mask64,
            combo_c0,
            combo_c1,
            combo_mask64,
            pair_to_combo,
            suit_swap_combo,
        }
    })
}
