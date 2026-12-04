import { HandCategory, parseCard } from '@gto/shared';
import type { Card, CardCode, EvaluatedHand } from '@gto/shared';

function encodeScore(category: HandCategory, tiebreakers: number[]): number {
  const t0 = tiebreakers[0] ?? 0;
  const t1 = tiebreakers[1] ?? 0;
  const t2 = tiebreakers[2] ?? 0;
  const t3 = tiebreakers[3] ?? 0;
  const t4 = tiebreakers[4] ?? 0;
  return (category << 20) | (t0 << 16) | (t1 << 12) | (t2 << 8) | (t3 << 4) | t4;
}

/**
 * Evaluates an exact 5-card Texas Hold'em hand.
 */
export function evaluateFiveCards(cards: Card[]): EvaluatedHand {
  if (cards.length !== 5) {
    throw new Error(`Expected exactly 5 cards, received ${cards.length}`);
  }

  const sorted = [...cards].sort((a, b) => b.rank - a.rank);
  const ranks = sorted.map((c) => c.rank);
  const isFlush =
    sorted[0].suit === sorted[1].suit &&
    sorted[0].suit === sorted[2].suit &&
    sorted[0].suit === sorted[3].suit &&
    sorted[0].suit === sorted[4].suit;

  // Count rank frequencies
  const counts = new Map<number, number>();
  for (const r of ranks) {
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }

  // Check straight (all 5 ranks distinct)
  let isStraight = false;
  let straightHigh = 0;
  if (counts.size === 5) {
    if (ranks[0] - ranks[4] === 4) {
      isStraight = true;
      straightHigh = ranks[0];
    } else if (
      ranks[0] === 14 &&
      ranks[1] === 5 &&
      ranks[2] === 4 &&
      ranks[3] === 3 &&
      ranks[4] === 2
    ) {
      // A-2-3-4-5 wheel straight
      isStraight = true;
      straightHigh = 5;
    }
  }

  const bestFiveCodes = sorted.map((c) => c.code);

  if (isStraight && isFlush) {
    // Reorder wheel straight so 5-4-3-2-A looks neat
    const orderedCodes =
      straightHigh === 5
        ? [...sorted.slice(1).map((c) => c.code), sorted[0].code]
        : bestFiveCodes;
    const category =
      straightHigh === 14 ? HandCategory.ROYAL_FLUSH : HandCategory.STRAIGHT_FLUSH;
    const tiebreakers = [straightHigh];
    return {
      category,
      score: encodeScore(category, tiebreakers),
      tiebreakers,
      bestFive: orderedCodes,
    };
  }

  // Group by (count desc, rank desc)
  const groups = Array.from(counts.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return b[0] - a[0];
  });

  if (groups[0][1] === 4) {
    const tiebreakers = [groups[0][0], groups[1][0]];
    return {
      category: HandCategory.FOUR_OF_A_KIND,
      score: encodeScore(HandCategory.FOUR_OF_A_KIND, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  if (groups[0][1] === 3 && groups[1][1] === 2) {
    const tiebreakers = [groups[0][0], groups[1][0]];
    return {
      category: HandCategory.FULL_HOUSE,
      score: encodeScore(HandCategory.FULL_HOUSE, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  if (isFlush) {
    const tiebreakers = ranks;
    return {
      category: HandCategory.FLUSH,
      score: encodeScore(HandCategory.FLUSH, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  if (isStraight) {
    const orderedCodes =
      straightHigh === 5
        ? [...sorted.slice(1).map((c) => c.code), sorted[0].code]
        : bestFiveCodes;
    const tiebreakers = [straightHigh];
    return {
      category: HandCategory.STRAIGHT,
      score: encodeScore(HandCategory.STRAIGHT, tiebreakers),
      tiebreakers,
      bestFive: orderedCodes,
    };
  }

  if (groups[0][1] === 3) {
    const tiebreakers = [groups[0][0], groups[1][0], groups[2][0]];
    return {
      category: HandCategory.THREE_OF_A_KIND,
      score: encodeScore(HandCategory.THREE_OF_A_KIND, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  if (groups[0][1] === 2 && groups[1][1] === 2) {
    const tiebreakers = [groups[0][0], groups[1][0], groups[2][0]];
    return {
      category: HandCategory.TWO_PAIR,
      score: encodeScore(HandCategory.TWO_PAIR, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  if (groups[0][1] === 2) {
    const tiebreakers = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]];
    return {
      category: HandCategory.ONE_PAIR,
      score: encodeScore(HandCategory.ONE_PAIR, tiebreakers),
      tiebreakers,
      bestFive: bestFiveCodes,
    };
  }

  return {
    category: HandCategory.HIGH_CARD,
    score: encodeScore(HandCategory.HIGH_CARD, ranks),
    tiebreakers: ranks,
    bestFive: bestFiveCodes,
  };
}

/**
 * Exact 7-choose-5 (or 5/6-card) best hand evaluator.
 */
export function evaluateBestHand(cardCodes: CardCode[]): EvaluatedHand {
  if (cardCodes.length < 5 || cardCodes.length > 7) {
    throw new Error(`evaluateBestHand requires 5 to 7 cards, received ${cardCodes.length}`);
  }
  const cards = cardCodes.map(parseCard);
  if (cards.length === 5) {
    return evaluateFiveCards(cards);
  }

  let best: EvaluatedHand | null = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const candidate = evaluateFiveCards([
              cards[a],
              cards[b],
              cards[c],
              cards[d],
              cards[e],
            ]);
            if (!best || candidate.score > best.score) {
              best = candidate;
            }
          }
        }
      }
    }
  }
  return best!;
}

/**
 * Fast allocation-free 7-card numeric score evaluator for Monte Carlo rollouts.
 * Card encoding: 0..51 where rank = (id % 13) + 2 (2..14), suit = Math.floor(id / 13) (0..3).
 * Produces the EXACT same monotonic integer score as evaluateBestHand().
 */
const STRAIGHT_TABLE = new Int8Array(8192); // 13-bit rank bitmask -> highest straight rank (0 if none)
(function initStraightTable() {
  for (let mask = 0; mask < 8192; mask++) {
    let best = 0;
    // Check 14 (Ace high, bit 12) down to 6 (bit 4)
    for (let highBit = 12; highBit >= 4; highBit--) {
      const fiveMask = 0x1f << (highBit - 4);
      if ((mask & fiveMask) === fiveMask) {
        best = highBit + 2;
        break;
      }
    }
    // Check wheel A-2-3-4-5: bits 12, 3, 2, 1, 0 -> 0x100f
    if (best === 0 && (mask & 0x100f) === 0x100f) {
      best = 5;
    }
    STRAIGHT_TABLE[mask] = best;
  }
})();

export function cardCodeToIndex(code: CardCode): number {
  const c = parseCard(code);
  const suitIdx = c.suit === 's' ? 0 : c.suit === 'h' ? 1 : c.suit === 'd' ? 2 : 3;
  return suitIdx * 13 + (c.rank - 2);
}

const RANK_COUNTS_BUF = new Uint8Array(15);

export function fastScoreCards(indices: Int32Array | number[], len: number): number {
  let suitMask0 = 0;
  let suitMask1 = 0;
  let suitMask2 = 0;
  let suitMask3 = 0;
  let suitCnt0 = 0;
  let suitCnt1 = 0;
  let suitCnt2 = 0;
  let suitCnt3 = 0;
  let allRanksMask = 0;

  RANK_COUNTS_BUF.fill(0);

  for (let i = 0; i < len; i++) {
    const idx = indices[i];
    const suit = (idx / 13) | 0;
    const rank0 = idx - suit * 13; // 0..12
    const rank = rank0 + 2; // 2..14
    const bit = 1 << rank0;
    allRanksMask |= bit;
    RANK_COUNTS_BUF[rank]++;

    if (suit === 0) {
      suitMask0 |= bit;
      suitCnt0++;
    } else if (suit === 1) {
      suitMask1 |= bit;
      suitCnt1++;
    } else if (suit === 2) {
      suitMask2 |= bit;
      suitCnt2++;
    } else {
      suitMask3 |= bit;
      suitCnt3++;
    }
  }

  let flushMask = 0;
  if (suitCnt0 >= 5) flushMask = suitMask0;
  else if (suitCnt1 >= 5) flushMask = suitMask1;
  else if (suitCnt2 >= 5) flushMask = suitMask2;
  else if (suitCnt3 >= 5) flushMask = suitMask3;

  // 1. Straight Flush / Royal Flush
  if (flushMask !== 0) {
    const sfHigh = STRAIGHT_TABLE[flushMask];
    if (sfHigh > 0) {
      const cat = sfHigh === 14 ? HandCategory.ROYAL_FLUSH : HandCategory.STRAIGHT_FLUSH;
      return (cat << 20) | (sfHigh << 16);
    }
  }

  // Scan rank multiplicities from 14 down to 2
  let quad = 0;
  let trips1 = 0;
  let trips2 = 0;
  let pair1 = 0;
  let pair2 = 0;

  for (let r = 14; r >= 2; r--) {
    const c = RANK_COUNTS_BUF[r];
    if (c === 4) {
      quad = r;
    } else if (c === 3) {
      if (trips1 === 0) trips1 = r;
      else if (trips2 === 0) trips2 = r;
    } else if (c === 2) {
      if (pair1 === 0) pair1 = r;
      else if (pair2 === 0) pair2 = r;
    }
  }

  // 2. Four of a kind
  if (quad > 0) {
    let kicker = 0;
    for (let r = 14; r >= 2; r--) {
      if (r !== quad && RANK_COUNTS_BUF[r] > 0) {
        kicker = r;
        break;
      }
    }
    return (HandCategory.FOUR_OF_A_KIND << 20) | (quad << 16) | (kicker << 12);
  }

  // 3. Full house
  if (trips1 > 0 && (trips2 > 0 || pair1 > 0)) {
    const housePair = trips2 > pair1 ? trips2 : pair1;
    return (HandCategory.FULL_HOUSE << 20) | (trips1 << 16) | (housePair << 12);
  }

  // 4. Flush (top 5 ranks in flushMask)
  if (flushMask !== 0) {
    let score = HandCategory.FLUSH << 20;
    let shift = 16;
    for (let bit = 12; bit >= 0 && shift >= 0; bit--) {
      if ((flushMask & (1 << bit)) !== 0) {
        score |= (bit + 2) << shift;
        shift -= 4;
      }
    }
    return score;
  }

  // 5. Straight
  const straightHigh = STRAIGHT_TABLE[allRanksMask];
  if (straightHigh > 0) {
    return (HandCategory.STRAIGHT << 20) | (straightHigh << 16);
  }

  // 6. Three of a kind
  if (trips1 > 0) {
    let k1 = 0;
    let k2 = 0;
    for (let r = 14; r >= 2; r--) {
      if (r !== trips1 && RANK_COUNTS_BUF[r] > 0) {
        if (k1 === 0) k1 = r;
        else {
          k2 = r;
          break;
        }
      }
    }
    return (HandCategory.THREE_OF_A_KIND << 20) | (trips1 << 16) | (k1 << 12) | (k2 << 8);
  }

  // 7. Two pair
  if (pair1 > 0 && pair2 > 0) {
    let k1 = 0;
    for (let r = 14; r >= 2; r--) {
      if (r !== pair1 && r !== pair2 && RANK_COUNTS_BUF[r] > 0) {
        k1 = r;
        break;
      }
    }
    return (HandCategory.TWO_PAIR << 20) | (pair1 << 16) | (pair2 << 12) | (k1 << 8);
  }

  // 8. One pair
  if (pair1 > 0) {
    let k1 = 0;
    let k2 = 0;
    let k3 = 0;
    for (let r = 14; r >= 2; r--) {
      if (r !== pair1 && RANK_COUNTS_BUF[r] > 0) {
        if (k1 === 0) k1 = r;
        else if (k2 === 0) k2 = r;
        else {
          k3 = r;
          break;
        }
      }
    }
    return (
      (HandCategory.ONE_PAIR << 20) | (pair1 << 16) | (k1 << 12) | (k2 << 8) | (k3 << 4)
    );
  }

  // 9. High card
  let score = HandCategory.HIGH_CARD << 20;
  let shift = 16;
  for (let r = 14; r >= 2 && shift >= 0; r--) {
    if (RANK_COUNTS_BUF[r] > 0) {
      score |= r << shift;
      shift -= 4;
    }
  }
  return score;
}
