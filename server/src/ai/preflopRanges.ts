import { parseCard, rankToChar } from '@gto/shared';
import type { BotDifficulty, CardCode, PositionLabel, StackDepth, TableSize } from '@gto/shared';
import { getBotDifficultyProfile } from './difficultyProfiles.js';

export type PreflopActionState = 'unopened' | 'vs_open' | 'vs_3bet' | 'vs_4bet';

export interface PreflopFrequencies {
  fold: number;
  call: number;
  raise: number;
  /** Target raise size in BB (for open) or multiplier vs current bet (for 3-bet/4-bet). */
  raiseSizeBB: number;
  /** Probability of jamming when facing a 3-bet/4-bet and raising. */
  jamWeight: number;
}

export interface HandProfile {
  key: string;
  high: number;
  low: number;
  isPair: boolean;
  isSuited: boolean;
  gap: number;
  /** Normalized 0..100 GTO preflop strength/playability score. */
  strength: number;
  isSuitedConnector: boolean;
  isSmallMedPair: boolean;
  isBlockerHand: boolean;
  isNutPremium: boolean;
}

export function getCanonicalHandKey(cards: [CardCode, CardCode]): string {
  const c1 = parseCard(cards[0]);
  const c2 = parseCard(cards[1]);
  const high = Math.max(c1.rank, c2.rank) as typeof c1.rank;
  const low = Math.min(c1.rank, c2.rank) as typeof c1.rank;
  if (high === low) return `${rankToChar(high)}${rankToChar(low)}`;
  return `${rankToChar(high)}${rankToChar(low)}${c1.suit === c2.suit ? 's' : 'o'}`;
}

/**
 * Evaluates a starting hand's GTO preflop profile (strength 0..100 + structural tags).
 * Calibrated to approximate 6-max/9-max/12-max solver ordering (Chen/Sklansky-Chubukov + playability).
 */
export function profileStartingHand(cards: [CardCode, CardCode]): HandProfile {
  const c1 = parseCard(cards[0]);
  const c2 = parseCard(cards[1]);
  const high = Math.max(c1.rank, c2.rank);
  const low = Math.min(c1.rank, c2.rank);
  const isPair = high === low;
  const isSuited = c1.suit === c2.suit;
  const gap = high - low;
  const key = getCanonicalHandKey(cards);

  // Explicit top-end GTO anchor table for exact ordering of key hands
  const EXACT_STRENGTH: Record<string, number> = {
    AA: 100,
    KK: 98,
    QQ: 95,
    AKs: 94,
    JJ: 91,
    AQs: 89,
    KQs: 87,
    AJs: 86,
    AKo: 88,
    TT: 85,
    KJs: 83,
    ATs: 82,
    QJs: 81,
    AQo: 81,
    '99': 80,
    KTs: 79,
    QTs: 78,
    JTs: 78,
    AJo: 76,
    KQo: 76,
    '88': 75,
    A9s: 74,
    K9s: 72,
    T9s: 73,
    A5s: 74,
    A4s: 72,
    A3s: 70,
    A2s: 69,
    '77': 71,
    ATo: 70,
    KJo: 71,
    QJo: 69,
    Q9s: 70,
    J9s: 70,
    '98s': 70,
    '87s': 68,
    '76s': 67,
    '65s': 65,
    '54s': 63,
    '66': 67,
    '55': 64,
    '44': 61,
    '33': 58,
    '22': 56,
    A8s: 71,
    A7s: 69,
    A6s: 67,
    K8s: 66,
    K7s: 65,
    K6s: 64,
    K5s: 63,
    Q8s: 64,
    J8s: 64,
    T8s: 66,
    '97s': 63,
    '86s': 62,
    '75s': 60,
    '64s': 57,
    KTo: 66,
    QTo: 65,
    JTo: 64,
    A9o: 64,
    A8o: 61,
    A7o: 59,
    A5o: 58,
    K9o: 60,
    Q9o: 58,
    J9o: 57,
    T9o: 56,
  };

  let strength = EXACT_STRENGTH[key];
  if (strength === undefined) {
    // Smooth fallback formula for lower/offsuit hands
    let base = high * 2.7 + low * 1.45;
    if (isSuited) base += 9.5;
    if (gap === 1) base += 4.5;
    else if (gap === 2) base += 2.0;
    else if (gap >= 5) base -= 4.5;
    if (high === 14 && low <= 5) base += 3.5; // wheel equity
    strength = Math.max(5, Math.min(55, Math.round(base)));
  }

  const isSuitedConnector = isSuited && !isPair && gap <= 2 && low >= 4 && high <= 11;
  const isSmallMedPair = isPair && high >= 2 && high <= 9;
  const isBlockerHand =
    key === 'A5s' ||
    key === 'A4s' ||
    key === 'A3s' ||
    key === 'K5s' ||
    key === 'K9s' ||
    key === 'Q9s' ||
    key === 'AJo' ||
    key === 'KQo';
  const isNutPremium = key === 'AA' || key === 'KK' || key === 'AKs';

  return {
    key,
    high,
    low,
    isPair,
    isSuited,
    gap,
    strength,
    isSuitedConnector,
    isSmallMedPair,
    isBlockerHand,
    isNutPremium,
  };
}

/**
 * Returns the RFI (Raise First In) strength threshold for a given table size and position.
 * Higher threshold = tighter opening range.
 * Enforces strictly tighter early-position ranges as table size grows (12-max > 9-max > 6-max).
 */
function getRfiThreshold(tableSize: TableSize, position: PositionLabel): number {
  const baseByPos: Record<PositionLabel, number> = {
    UTG: tableSize === 12 ? 84 : tableSize === 9 ? 79 : 73,
    'UTG+1': tableSize === 12 ? 82 : 77,
    'UTG+2': tableSize === 12 ? 80 : 75,
    'UTG+3': 78,
    'UTG+4': 76,
    'UTG+5': 74,
    LJ: tableSize === 12 ? 73 : 72,
    HJ: 69,
    CO: 63,
    BTN: 52,
    SB: 56,
    BB: 60, // Facing limps in BB
  };
  return baseByPos[position] ?? 72;
}

/**
 * Computes approximate GTO preflop action frequencies indexed by:
 * tableSize (6/9/12) x stackDepth (100/200) x position x actionState.
 */
export function getPreflopActionFrequencies(params: {
  cards: [CardCode, CardCode];
  tableSize: TableSize;
  stackDepth: StackDepth;
  effectiveStackBB: number;
  position: PositionLabel;
  actionState: PreflopActionState;
  currentBetBB: number;
  limperCount: number;
  difficulty?: BotDifficulty;
  profileOverride?: import('./difficultyProfiles.js').BotDifficultyProfile;
  dealtPlayersCount?: number;
}): PreflopFrequencies {
  const {
    cards,
    tableSize,
    stackDepth,
    effectiveStackBB,
    position,
    actionState,
    currentBetBB,
    limperCount,
    difficulty,
    profileOverride,
    dealtPlayersCount,
  } = params;

  const dp = profileOverride ?? getBotDifficultyProfile(difficulty);
  const isTrueHeadsUp = dealtPlayersCount === 2;
  const h = profileStartingHand(cards);
  const isDeep = stackDepth === 200 || effectiveStackBB >= 150;

  // Stack-depth implied odds modifier: at 200bb, suited connectors and small/medium pairs gain significant EV
  let effectiveStrength = h.strength;
  if (isDeep) {
    if (h.isSuitedConnector) effectiveStrength += 4.5;
    if (h.isSmallMedPair) effectiveStrength += 3.5;
    if (!h.isSuited && !h.isPair && h.high <= 12 && h.gap >= 2) {
      effectiveStrength -= 2.5; // Reverse implied odds for offsuit broadways/rag hands deep
    }
  }

  // Smooth sigmoid transition around threshold so boundary hands mix frequencies rather than playing 0/100
  const mixBand = (score: number, threshold: number, width = 4): number => {
    if (score >= threshold + width) return 1;
    if (score <= threshold - width) return 0;
    return (score - (threshold - width)) / (2 * width);
  };

  if (actionState === 'unopened') {
    const baseRfi =
      isTrueHeadsUp && position === 'BTN' ? 33.5 : getRfiThreshold(tableSize, position);
    const threshold = baseRfi + limperCount * 1.8 + dp.rfiThresholdDelta;
    const playProb = mixBand(effectiveStrength, threshold, 4.5);

    // Open size: 2.2-2.5bb standard, slightly larger from SB/EP or with limpers
    const baseOpen =
      position === 'SB' ? 3.0 : position === 'BTN' ? 2.2 : isDeep ? 2.5 : 2.3;
    const raiseSizeBB = Math.round((baseOpen + limperCount * 1.0) * 10) / 10;

    if (position === 'SB' && limperCount === 0) {
      // SB implements GTO raise/limp/fold mix (easier bots limp more & raise less)
      const raiseProb = Math.min(0.95, playProb * 0.78 * dp.preflopRaiseScale);
      const limpProb =
        Math.max(0, playProb - raiseProb) +
        (1 - playProb) * mixBand(effectiveStrength, threshold - 7, 4) * (0.35 + dp.preflopOpenLimpProb * 0.5);
      const foldProb = Math.max(0, 1 - raiseProb - limpProb);
      return normalizeFreqs({ fold: foldProb, call: limpProb, raise: raiseProb, raiseSizeBB, jamWeight: 0 });
    }

    if (position === 'BB') {
      // Unraised pot in BB (facing limps): check or iso-raise strong + polarized hands
      const isoProb = Math.min(0.95, mixBand(effectiveStrength, 76, 4) * dp.preflopRaiseScale);
      return normalizeFreqs({
        fold: 0,
        call: 1 - isoProb, // maps to Check in BB when free
        raise: isoProb,
        raiseSizeBB: 3.5 + limperCount,
        jamWeight: 0,
      });
    }

    if (dp.preflopOpenLimpProb > 0) {
      const raiseProb = Math.min(0.95, playProb * (1 - dp.preflopOpenLimpProb * 0.75) * dp.preflopRaiseScale);
      const limpProb =
        Math.max(0, playProb - raiseProb) * 0.85 +
        (1 - playProb) * mixBand(effectiveStrength, threshold - 6, 4.5) * dp.preflopOpenLimpProb;
      const foldProb = Math.max(0, 1 - raiseProb - limpProb);
      return normalizeFreqs({
        fold: foldProb,
        call: limpProb,
        raise: raiseProb,
        raiseSizeBB,
        jamWeight: 0,
      });
    }

    return normalizeFreqs({
      fold: 1 - playProb,
      call: 0,
      raise: playProb,
      raiseSizeBB,
      jamWeight: 0,
    });
  }

  if (actionState === 'vs_open') {
    const isIP = position === 'BTN' || position === 'CO' || position === 'HJ';
    const isBB = position === 'BB';
    const sizePenalty = Math.max(0, currentBetBB - 2.5) * 2.2;
    const tableTightness = isTrueHeadsUp ? -19.5 : tableSize === 12 ? 3.5 : tableSize === 9 ? 1.8 : 0;

    // 3-bet value threshold + polarized blocker 3-bet bluffs
    const value3BetThresh = (isIP ? 84 : 86) + (isTrueHeadsUp ? -2.5 : tableTightness * 0.5);
    const value3BetProb = Math.min(
      0.95,
      mixBand(effectiveStrength, value3BetThresh, 3.5) * dp.preflopRaiseScale,
    );

    // Blocker 3-bet bluffs (A5s, A4s, K9s, etc.) at mixed frequency
    const rawBluff3BetProb =
      h.isBlockerHand && currentBetBB <= 4.5
        ? isDeep
          ? 0.42
          : 0.34
        : h.isSuitedConnector && isIP && isDeep
          ? 0.25
          : 0;
    const bluff3BetProb = rawBluff3BetProb * dp.preflopBluffScale;

    const raiseProb = Math.min(0.95, Math.max(value3BetProb, bluff3BetProb * (1 - value3BetProb)));

    // Calling range (widest in BB due to pot odds, tighter OOP in SB/EP, boosted for suited connectors/pairs at 200bb)
    let callThresh = isBB ? 58 : isIP ? 69 : 76;
    callThresh += sizePenalty + tableTightness + dp.preflopCallThresholdDelta;
    if (isDeep && (h.isSuitedConnector || h.isSmallMedPair)) {
      callThresh -= 5.5;
    }

    const continueProb = mixBand(effectiveStrength, callThresh, 4.5);
    const callProb = Math.max(0, continueProb - raiseProb);
    const foldProb = Math.max(0, 1 - raiseProb - callProb);

    const threeBetMult = isIP ? 3.0 : isDeep ? 4.0 : 3.6;
    const raiseSizeBB = Math.max(currentBetBB * threeBetMult, currentBetBB + 4);

    return normalizeFreqs({
      fold: foldProb,
      call: callProb,
      raise: raiseProb,
      raiseSizeBB: Math.round(raiseSizeBB * 10) / 10,
      jamWeight: effectiveStackBB <= 28 ? 0.85 : 0.05,
    });
  }

  if (actionState === 'vs_3bet') {
    const sizePenalty = Math.max(0, currentBetBB - 9) * 1.1;
    // Value 4-bet: AA, KK, QQ, AKs, AKo (QQ/AKo mix call more often at 200bb!)
    const value4BetThresh = isDeep ? 93.5 : 90.5;
    const value4BetProb = Math.min(
      0.95,
      mixBand(effectiveStrength, value4BetThresh, 3.0) * dp.preflopRaiseScale,
    );

    // Polarized 4-bet bluffs with Ace blockers (A5s, A4s, AQo/AJo occasionally)
    const rawBluff4BetProb =
      h.key === 'A5s' || h.key === 'A4s'
        ? isDeep
          ? 0.38
          : 0.3
        : h.key === 'KQs' && !isDeep
          ? 0.15
          : 0;
    const bluff4BetProb = rawBluff4BetProb * dp.preflopBluffScale;

    const raiseProb = Math.min(0.95, Math.max(value4BetProb, bluff4BetProb));

    let callThresh =
      (isDeep ? 75 : 78) + sizePenalty + (isTrueHeadsUp ? -4.5 : 0) + dp.preflopCallThresholdDelta;
    if (isDeep && (h.isSuitedConnector || h.isSmallMedPair)) {
      callThresh -= 4;
    }
    const continueProb = mixBand(effectiveStrength, callThresh, 4.0);
    const callProb = Math.max(0, continueProb - raiseProb);
    const foldProb = Math.max(0, 1 - raiseProb - callProb);

    // At 200bb, 4-bets are sized ~2.3x rather than jamming non-nut hands; at 100bb, jams are much more frequent
    const jamWeight = isDeep
      ? h.isNutPremium
        ? 0.12
        : 0.02
      : h.isNutPremium
        ? 0.35
        : h.key === 'QQ' || h.key === 'AKo'
          ? 0.32
          : 0.08;

    return normalizeFreqs({
      fold: foldProb,
      call: callProb,
      raise: raiseProb,
      raiseSizeBB: Math.round(Math.max(currentBetBB * 2.35, 22) * 10) / 10,
      jamWeight,
    });
  }

  // actionState === 'vs_4bet'
  // 200bb vs 100bb difference is sharpest here: non-nut hands (QQ, JJ, AKo) flat-call or fold much more at 200bb
  const jamThresh = isDeep ? 97 : 91;
  const callThresh = (isDeep ? 88 : 86) + dp.preflopCallThresholdDelta;

  let raiseProb = Math.min(
    0.95,
    mixBand(effectiveStrength, jamThresh, 2.5) * dp.preflopRaiseScale,
  );
  // Occasional A5s 5-bet jam bluff at 100bb
  if (!isDeep && (h.key === 'A5s' || h.key === 'A4s')) {
    raiseProb = Math.max(raiseProb, 0.22 * dp.preflopBluffScale);
  }

  const continueProb = mixBand(effectiveStrength, callThresh, 3.0);
  const callProb = Math.max(0, continueProb - raiseProb);
  const foldProb = Math.max(0, 1 - raiseProb - callProb);

  const jamWeight = isDeep ? (h.isNutPremium ? 0.65 : 0.15) : 0.92;

  return normalizeFreqs({
    fold: foldProb,
    call: callProb,
    raise: raiseProb,
    raiseSizeBB: Math.round(Math.max(currentBetBB * 2.2, 50) * 10) / 10,
    jamWeight,
  });
}

function normalizeFreqs(f: PreflopFrequencies): PreflopFrequencies {
  const sum = f.fold + f.call + f.raise;
  if (sum <= 0) {
    return { ...f, fold: 1, call: 0, raise: 0 };
  }
  return {
    ...f,
    fold: f.fold / sum,
    call: f.call / sum,
    raise: f.raise / sum,
  };
}
