//! Zero-branch O(1) 5/6/7-card Texas Hold'em evaluator over 64-bit `CardMask64`.
//! Produces the EXACT same 24-bit monotonic score encoding as `@gto/server/src/engine/evaluator.ts`:
//! `(category << 20) | (t0 << 16) | (t1 << 12) | (t2 << 8) | (t3 << 4) | t4`
//! where `category` in `0..=9` (HighCard=0 .. RoyalFlush=9) and `t_k` in `2..=14`.

use std::sync::OnceLock;

pub const CAT_HIGH_CARD: u32 = 0;
pub const CAT_ONE_PAIR: u32 = 1;
pub const CAT_TWO_PAIR: u32 = 2;
pub const CAT_THREE_OF_A_KIND: u32 = 3;
pub const CAT_STRAIGHT: u32 = 4;
pub const CAT_FLUSH: u32 = 5;
pub const CAT_FULL_HOUSE: u32 = 6;
pub const CAT_FOUR_OF_A_KIND: u32 = 7;
pub const CAT_STRAIGHT_FLUSH: u32 = 8;
pub const CAT_ROYAL_FLUSH: u32 = 9;

pub struct EvalTables {
    /// Non-zero iff `mask.count_ones() >= 5`: encodes RoyalFlush, StraightFlush, or top-5 Flush.
    pub flush_score: [u32; 8192],
    /// Non-zero iff `mask` contains a 5-card straight (including A-2-3-4-5 wheel): `(CAT_STRAIGHT << 20) | (high << 16)`.
    pub straight_score: [u32; 8192],
    /// Top-5 kicker nibble score `(r0 << 16) | (r1 << 12) | (r2 << 8) | (r3 << 4) | r4` for HighCard / Flush.
    pub top5_nibbles: [u32; 8192],
    /// Top-3 kicker nibble score `(r0 << 8) | (r1 << 4) | r2` for OnePair.
    pub top3_nibbles: [u16; 8192],
    /// Top-2 kicker nibble score `(r0 << 4) | r1` for ThreeOfAKind.
    pub top2_nibbles: [u8; 8192],
}

static EVAL_TABLES: OnceLock<EvalTables> = OnceLock::new();

fn highest_straight_rank(mask: usize) -> u32 {
    for high_bit in (4..=12).rev() {
        let five = 0x1usize << (high_bit - 4)
            | (0x1usize << (high_bit - 3))
            | (0x1usize << (high_bit - 2))
            | (0x1usize << (high_bit - 1))
            | (0x1usize << high_bit);
        if (mask & five) == five {
            return (high_bit as u32) + 2;
        }
    }
    // Wheel straight A-2-3-4-5: bit 12 (Ace) + bits 0,1,2,3 (2,3,4,5) = 0x100f
    if (mask & 0x100f) == 0x100f {
        return 5;
    }
    0
}

fn extract_top_ranks(mut mask: usize, k: usize) -> [u32; 5] {
    let mut out = [0u32; 5];
    let mut idx = 0;
    while mask != 0 && idx < k {
        let bit = 31 - (mask as u32).leading_zeros() as usize;
        out[idx] = (bit as u32) + 2;
        mask ^= 1usize << bit;
        idx += 1;
    }
    out
}

pub fn eval_tables() -> &'static EvalTables {
    EVAL_TABLES.get_or_init(|| {
        let mut flush_score = [0u32; 8192];
        let mut straight_score = [0u32; 8192];
        let mut top5_nibbles = [0u32; 8192];
        let mut top3_nibbles = [0u16; 8192];
        let mut top2_nibbles = [0u8; 8192];

        for mask in 0..8192usize {
            let sf_high = highest_straight_rank(mask);
            if sf_high > 0 {
                straight_score[mask] = (CAT_STRAIGHT << 20) | (sf_high << 16);
            }

            let top = extract_top_ranks(mask, 5);
            let n5 = (top[0] << 16) | (top[1] << 12) | (top[2] << 8) | (top[3] << 4) | top[4];
            top5_nibbles[mask] = n5;
            top3_nibbles[mask] = ((top[0] << 8) | (top[1] << 4) | top[2]) as u16;
            top2_nibbles[mask] = ((top[0] << 4) | top[1]) as u8;

            if mask.count_ones() >= 5 {
                if sf_high == 14 {
                    flush_score[mask] = (CAT_ROYAL_FLUSH << 20) | (14 << 16);
                } else if sf_high > 0 {
                    flush_score[mask] = (CAT_STRAIGHT_FLUSH << 20) | (sf_high << 16);
                } else {
                    flush_score[mask] = (CAT_FLUSH << 20) | n5;
                }
            }
        }

        EvalTables {
            flush_score,
            straight_score,
            top5_nibbles,
            top3_nibbles,
            top2_nibbles,
        }
    })
}

#[inline(always)]
fn msb_bit(mask: usize) -> usize {
    31 - (mask as u32).leading_zeros() as usize
}

/// Evaluates any 5, 6, or 7-card hand encoded as `CardMask64` in O(1) register + L1 table lookups.
#[inline(always)]
pub fn evaluate_mask64(hand64: u64, tables: &EvalTables) -> u32 {
    let s0 = (hand64 & 0x1FFF) as usize;
    let s1 = ((hand64 >> 16) & 0x1FFF) as usize;
    let s2 = ((hand64 >> 32) & 0x1FFF) as usize;
    let s3 = ((hand64 >> 48) & 0x1FFF) as usize;

    // 1. Flush / Straight Flush / Royal Flush (at most one suit has >= 5 bits when total cards <= 7)
    let fl = tables.flush_score[s0]
        | tables.flush_score[s1]
        | tables.flush_score[s2]
        | tables.flush_score[s3];
    if fl != 0 {
        return fl;
    }

    // 2. Parallel bitwise half-adders across all 13 ranks
    let a_or_b = s0 | s1;
    let a_and_b = s0 & s1;
    let c_or_d = s2 | s3;
    let c_and_d = s2 & s3;

    let r1 = a_or_b | c_or_d;
    let r4 = a_and_b & c_and_d;
    if r4 != 0 {
        let q_bit = msb_bit(r4);
        let rem = r1 ^ (1usize << q_bit);
        let k_rank = if rem != 0 { (msb_bit(rem) as u32) + 2 } else { 0 };
        return (CAT_FOUR_OF_A_KIND << 20) | (((q_bit as u32) + 2) << 16) | (k_rank << 12);
    }

    let r2 = a_and_b | c_and_d | (a_or_b & c_or_d);
    let r3 = (a_and_b & c_or_d) | (c_and_d & a_or_b);

    // 3. Full House (cannot coexist with a 5-rank straight in <= 7 cards)
    if r3 != 0 {
        let t_bit = msb_bit(r3);
        let other_pairs = r2 ^ (1usize << t_bit);
        if other_pairs != 0 {
            let p_bit = msb_bit(other_pairs);
            return (CAT_FULL_HOUSE << 20)
                | (((t_bit as u32) + 2) << 16)
                | (((p_bit as u32) + 2) << 12);
        }
    }

    // 4. Straight (must precede Three-of-a-Kind since 7 cards can hold both Trips and a Straight)
    let st = tables.straight_score[r1];
    if st != 0 {
        return st;
    }

    // 5. Three of a Kind
    if r3 != 0 {
        let t_bit = msb_bit(r3);
        let rem = r1 ^ (1usize << t_bit);
        let kickers = tables.top2_nibbles[rem] as u32;
        return (CAT_THREE_OF_A_KIND << 20) | (((t_bit as u32) + 2) << 16) | (kickers << 8);
    }

    // 6. Two Pair / One Pair
    if r2 != 0 {
        let p1_bit = msb_bit(r2);
        let rem_pairs = r2 ^ (1usize << p1_bit);
        if rem_pairs != 0 {
            let p2_bit = msb_bit(rem_pairs);
            let rem_k = r1 & !((1usize << p1_bit) | (1usize << p2_bit));
            let k_rank = if rem_k != 0 { (msb_bit(rem_k) as u32) + 2 } else { 0 };
            return (CAT_TWO_PAIR << 20)
                | (((p1_bit as u32) + 2) << 16)
                | (((p2_bit as u32) + 2) << 12)
                | (k_rank << 8);
        }

        let rem_k = r1 ^ (1usize << p1_bit);
        let kickers = tables.top3_nibbles[rem_k] as u32;
        return (CAT_ONE_PAIR << 20) | (((p1_bit as u32) + 2) << 16) | (kickers << 4);
    }

    // 7. High Card
    (CAT_HIGH_CARD << 20) | tables.top5_nibbles[r1]
}
