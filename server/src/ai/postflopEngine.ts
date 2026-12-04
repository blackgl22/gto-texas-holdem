import { HandCategory, parseCard } from '@gto/shared';
import type { CardCode, Street } from '@gto/shared';
import { cardCodeToIndex, evaluateBestHand, fastScoreCards } from '../engine/evaluator.js';
import {
  COMBO_C0,
  COMBO_C1,
  COMBO_COUNT,
  comboIndexFromCardIndices,
} from './rangeTracker.js';
import type { BoardComboProfile, RangeComparisonSummary } from './rangeTracker.js';
import { getBotDifficultyProfile } from './difficultyProfiles.js';
import type { BotDifficultyProfile } from './difficultyProfiles.js';

export type BoardTextureType = 'dry' | 'wet' | 'paired' | 'monotone' | 'connected';

export interface BoardTexture {
  type: BoardTextureType;
  isPaired: boolean;
  isMonotone: boolean;
  isTwoTone: boolean;
  isRainbow: boolean;
  flushSuit: string | null;
  connectivity: number; // 0..1
  highCardRank: number;
  rangeAdvantageAggressor: number; // -1..+1 (positive favors preflop raiser)
}

export interface PostflopFeatures {
  madeCategory: HandCategory;
  madeTier: number; // 0 (air) .. 5 (monster)
  hasFlushDraw: boolean;
  isNutFlushDraw: boolean;
  hasOESD: boolean;
  hasGutshot: boolean;
  blocksNutFlush: boolean;
  blocksStraight: boolean;
  blocksTopPair: boolean;
  isTopPairOrBetter: boolean;
  isOverpair: boolean;
}

export interface EquityEstimate {
  equity: number; // 0..1
  rollouts: number;
  elapsedMs: number;
  timedOut: boolean;
}

export function analyzeBoardTexture(boardCodes: CardCode[]): BoardTexture {
  const cards = boardCodes.map(parseCard);
  const rankCounts = new Map<number, number>();
  const suitCounts = new Map<string, number>();

  for (const c of cards) {
    rankCounts.set(c.rank, (rankCounts.get(c.rank) ?? 0) + 1);
    suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
  }

  const isPaired = Array.from(rankCounts.values()).some((v) => v >= 2);
  let maxSuitCount = 0;
  let flushSuit: string | null = null;
  for (const [s, cnt] of suitCounts.entries()) {
    if (cnt > maxSuitCount) {
      maxSuitCount = cnt;
      flushSuit = cnt >= 3 ? s : null;
    }
  }

  const isMonotone = maxSuitCount >= 3;
  const isTwoTone = maxSuitCount === 2;
  const isRainbow = maxSuitCount === 1;

  const uniqueRanks = Array.from(rankCounts.keys()).sort((a, b) => a - b);
  let closePairs = 0;
  for (let i = 0; i < uniqueRanks.length; i++) {
    for (let j = i + 1; j < uniqueRanks.length; j++) {
      const diff = uniqueRanks[j] - uniqueRanks[i];
      if (diff <= 2) closePairs++;
      else if (diff <= 4) closePairs += 0.4;
    }
  }
  const connectivity = Math.min(1, closePairs / Math.max(1, uniqueRanks.length));
  const highCardRank = uniqueRanks[uniqueRanks.length - 1] ?? 2;

  let type: BoardTextureType = 'dry';
  if (isMonotone) type = 'monotone';
  else if (isPaired) type = 'paired';
  else if (connectivity >= 0.72 && isTwoTone) type = 'wet';
  else if (connectivity >= 0.65) type = 'connected';
  else if (isTwoTone && connectivity >= 0.42) type = 'wet';

  // High dry/paired boards (A-high, K-high, Q-high) strongly favor preflop aggressor
  let rangeAdv = 0;
  if (highCardRank >= 13) rangeAdv += 0.45;
  else if (highCardRank >= 11) rangeAdv += 0.2;
  else if (highCardRank <= 9) rangeAdv -= 0.35;
  if (isPaired) rangeAdv += 0.2;
  if (connectivity >= 0.65) rangeAdv -= 0.3;
  if (isMonotone) rangeAdv -= 0.15;

  return {
    type,
    isPaired,
    isMonotone,
    isTwoTone,
    isRainbow,
    flushSuit,
    connectivity,
    highCardRank,
    rangeAdvantageAggressor: Math.max(-1, Math.min(1, rangeAdv)),
  };
}

export function analyzePostflopFeatures(
  holeCodes: [CardCode, CardCode],
  boardCodes: CardCode[],
  texture: BoardTexture,
): PostflopFeatures {
  const hole = holeCodes.map(parseCard);
  const board = boardCodes.map(parseCard);
  const all = [...hole, ...board];
  const evaluated = evaluateBestHand([...holeCodes, ...boardCodes]);

  const boardRanks = board.map((c) => c.rank).sort((a, b) => b - a);
  const topBoardRank = boardRanks[0] ?? 2;
  const isPocketPair = hole[0].rank === hole[1].rank;
  const isOverpair = isPocketPair && hole[0].rank > topBoardRank;

  const isTopPair =
    evaluated.category === HandCategory.ONE_PAIR &&
    (hole[0].rank === topBoardRank || hole[1].rank === topBoardRank);
  const isTopPairOrBetter =
    evaluated.category >= HandCategory.TWO_PAIR || isOverpair || isTopPair;

  // Flush draw check (only meaningful before river)
  let hasFlushDraw = false;
  let isNutFlushDraw = false;
  if (board.length < 5) {
    const suitCounts = new Map<string, number>();
    for (const c of all) suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
    for (const [s, cnt] of suitCounts.entries()) {
      const holeInSuit = hole.filter((c) => c.suit === s);
      if (cnt === 4 && holeInSuit.length >= 1) {
        hasFlushDraw = true;
        if (holeInSuit.some((c) => c.rank === 14)) isNutFlushDraw = true;
      }
    }
  }

  // Straight draw check (OESD vs gutshot)
  let hasOESD = false;
  let hasGutshot = false;
  if (board.length < 5 && evaluated.category < HandCategory.STRAIGHT) {
    const rankSet = new Set<number>(all.map((c) => c.rank));
    if (rankSet.has(14)) rankSet.add(1);
    let outs = 0;
    for (let testRank = 2; testRank <= 14; testRank++) {
      if (rankSet.has(testRank)) continue;
      // Check if adding testRank completes a 5-card straight
      const tmp = new Set(rankSet);
      tmp.add(testRank);
      if (testRank === 14) tmp.add(1);
      for (let start = 1; start <= 10; start++) {
        if (
          tmp.has(start) &&
          tmp.has(start + 1) &&
          tmp.has(start + 2) &&
          tmp.has(start + 3) &&
          tmp.has(start + 4)
        ) {
          outs++;
          break;
        }
      }
    }
    if (outs >= 2) hasOESD = true;
    else if (outs === 1) hasGutshot = true;
  }

  // Blockers
  const blocksNutFlush =
    texture.flushSuit !== null &&
    hole.some((c) => c.suit === texture.flushSuit && (c.rank === 14 || c.rank === 13));
  const blocksTopPair = hole.some((c) => c.rank === topBoardRank);
  const blocksStraight =
    texture.connectivity >= 0.55 &&
    hole.some((c) => boardRanks.some((br) => Math.abs(c.rank - br) === 1));

  // Coarse strength tier 0..5
  let madeTier = 0;
  if (evaluated.category >= HandCategory.STRAIGHT) madeTier = 5;
  else if (evaluated.category === HandCategory.THREE_OF_A_KIND) madeTier = 4.6;
  else if (evaluated.category === HandCategory.TWO_PAIR) madeTier = 4.0;
  else if (isOverpair) madeTier = 3.5;
  else if (isTopPair) {
    const kicker = hole[0].rank === topBoardRank ? hole[1].rank : hole[0].rank;
    madeTier = kicker >= 12 ? 3.2 : 2.7;
  } else if (evaluated.category === HandCategory.ONE_PAIR) {
    const pairRank = evaluated.tiebreakers[0] ?? 2;
    const boardHasPair = texture.isPaired;
    if (boardHasPair && !hole.some((h) => boardRanks.includes(h.rank)) && !isPocketPair) {
      madeTier = 0.7; // Board pair only (essentially Ace/King high)
    } else {
      madeTier = pairRank >= (boardRanks[1] ?? 2) ? 2.1 : 1.5;
    }
  } else {
    madeTier = Math.max(hole[0].rank, hole[1].rank) === 14 ? 0.8 : 0.3;
  }

  return {
    madeCategory: evaluated.category,
    madeTier,
    hasFlushDraw,
    isNutFlushDraw,
    hasOESD,
    hasGutshot,
    blocksNutFlush,
    blocksStraight,
    blocksTopPair,
    isTopPairOrBetter,
    isOverpair,
  };
}

/**
 * Time-boxed Monte Carlo equity estimator against N active opponents.
 * Hard cap: 150ms (typically completes 400 rollouts in < 5ms via fastScoreCards).
 */
export function estimateMonteCarloEquity(
  holeCodes: [CardCode, CardCode],
  boardCodes: CardCode[],
  opponentCount: number,
  options: { maxRollouts?: number; timeBudgetMs?: number; rng?: () => number } = {},
): EquityEstimate {
  const start = performance.now();
  const rng = options.rng ?? Math.random;
  const timeBudgetMs = options.timeBudgetMs ?? 150;
  const opponents = Math.max(1, Math.min(8, opponentCount));
  const maxRollouts = options.maxRollouts ?? (opponents <= 2 ? 450 : 350);

  const heroIdx0 = cardCodeToIndex(holeCodes[0]);
  const heroIdx1 = cardCodeToIndex(holeCodes[1]);
  const boardIndices = boardCodes.map(cardCodeToIndex);
  const neededBoard = 5 - boardIndices.length;

  const known = new Uint8Array(52);
  known[heroIdx0] = 1;
  known[heroIdx1] = 1;
  for (const b of boardIndices) known[b] = 1;

  const deckPool = new Int32Array(52 - 2 - boardIndices.length);
  let poolLen = 0;
  for (let i = 0; i < 52; i++) {
    if (!known[i]) deckPool[poolLen++] = i;
  }

  const cardsNeededPerRollout = neededBoard + opponents * 2;
  const heroHand = new Int32Array(7);
  const oppHand = new Int32Array(7);
  heroHand[0] = heroIdx0;
  heroHand[1] = heroIdx1;
  for (let i = 0; i < boardIndices.length; i++) {
    heroHand[2 + i] = boardIndices[i];
    oppHand[2 + i] = boardIndices[i];
  }

  let equitySum = 0;
  let rollouts = 0;
  let timedOut = false;

  for (let r = 0; r < maxRollouts; r++) {
    if ((r & 31) === 31 && performance.now() - start >= timeBudgetMs) {
      timedOut = true;
      break;
    }

    // Partial Fisher-Yates for only the cards needed in this rollout
    for (let k = 0; k < cardsNeededPerRollout; k++) {
      const swapIdx = k + Math.floor(rng() * (poolLen - k));
      const tmp = deckPool[k];
      deckPool[k] = deckPool[swapIdx];
      deckPool[swapIdx] = tmp;
    }

    // Fill runout board cards
    let ptr = 0;
    for (let b = 0; b < neededBoard; b++) {
      const card = deckPool[ptr++];
      heroHand[2 + boardIndices.length + b] = card;
      oppHand[2 + boardIndices.length + b] = card;
    }

    const heroScore = fastScoreCards(heroHand, 7);
    let lost = false;
    let ties = 1;

    for (let o = 0; o < opponents; o++) {
      oppHand[0] = deckPool[ptr++];
      oppHand[1] = deckPool[ptr++];
      const oppScore = fastScoreCards(oppHand, 7);
      if (oppScore > heroScore) {
        lost = true;
        break;
      } else if (oppScore === heroScore) {
        ties++;
      }
    }

    if (!lost) {
      equitySum += 1 / ties;
    }
    rollouts++;
  }

  const elapsedMs = performance.now() - start;
  const equity = rollouts > 0 ? equitySum / rollouts : 0.5;
  return { equity, rollouts, elapsedMs, timedOut };
}

interface OpponentRangeSampler {
  comboIds: Int16Array;
  cdf: Float32Array;
  count: number;
}

function buildOpponentSampler(
  weights: Float32Array,
  blocked: Uint8Array,
): OpponentRangeSampler {
  const comboIds = new Int16Array(COMBO_COUNT);
  const cdf = new Float32Array(COMBO_COUNT);
  let count = 0;
  let running = 0;

  for (let i = 0; i < COMBO_COUNT; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    if (blocked[COMBO_C0[i]] || blocked[COMBO_C1[i]]) continue;
    running += w;
    comboIds[count] = i;
    cdf[count] = running;
    count++;
  }

  // Fallback to uniform unblocked combos if all tracked weights were blocked/zeroed
  if (count === 0 || running <= 1e-9) {
    count = 0;
    running = 0;
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (blocked[COMBO_C0[i]] || blocked[COMBO_C1[i]]) continue;
      running += 1;
      comboIds[count] = i;
      cdf[count] = running;
      count++;
    }
  }

  return { comboIds, cdf, count };
}

function sampleComboFromCdf(sampler: OpponentRangeSampler, rng: () => number): number {
  const { comboIds, cdf, count } = sampler;
  const target = rng() * cdf[count - 1];
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cdf[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return comboIds[lo];
}

/**
 * Range-weighted equity estimator against N active opponents' tracked 1326-combo ranges.
 * - On the river heads-up (1 opponent, 5 board cards), computes EXACT deterministic weighted equity (< 0.5ms).
 * - On flop/turn or multiway, runs time-boxed range-weighted Monte Carlo respecting strict card removal.
 */
export function estimateRangeMonteCarloEquity(
  holeCodes: [CardCode, CardCode],
  boardCodes: CardCode[],
  opponentRanges: Float32Array[],
  options: {
    maxRollouts?: number;
    timeBudgetMs?: number;
    boardProfile?: BoardComboProfile | null;
    rng?: () => number;
  } = {},
): EquityEstimate {
  const start = performance.now();
  const rng = options.rng ?? Math.random;
  const timeBudgetMs = options.timeBudgetMs ?? 140;
  const opponents = Math.min(8, opponentRanges.length);
  if (opponents <= 0) {
    return { equity: 1, rollouts: 0, elapsedMs: 0, timedOut: false };
  }

  const heroIdx0 = cardCodeToIndex(holeCodes[0]);
  const heroIdx1 = cardCodeToIndex(holeCodes[1]);
  const boardIndices = boardCodes.map(cardCodeToIndex);
  const neededBoard = 5 - boardIndices.length;

  const baseBlocked = new Uint8Array(52);
  baseBlocked[heroIdx0] = 1;
  baseBlocked[heroIdx1] = 1;
  for (const b of boardIndices) baseBlocked[b] = 1;

  // Exact zero-variance fast path for heads-up river
  if (neededBoard === 0 && opponents === 1) {
    const oppWeights = opponentRanges[0];
    const cachedScores =
      options.boardProfile && options.boardProfile.boardLen === 5
        ? options.boardProfile.riverScore
        : null;

    let heroScore: number;
    const heroComboIdx = comboIndexFromCardIndices(heroIdx0, heroIdx1);
    if (cachedScores && heroComboIdx >= 0 && cachedScores[heroComboIdx] > 0) {
      heroScore = cachedScores[heroComboIdx];
    } else {
      const heroHand = new Int32Array(7);
      heroHand[0] = heroIdx0;
      heroHand[1] = heroIdx1;
      for (let i = 0; i < 5; i++) heroHand[2 + i] = boardIndices[i];
      heroScore = fastScoreCards(heroHand, 7);
    }

    const oppHand = new Int32Array(7);
    for (let i = 0; i < 5; i++) oppHand[2 + i] = boardIndices[i];

    let totalWeight = 0;
    let equityWeighted = 0;
    let evaluatedCombos = 0;

    for (let i = 0; i < COMBO_COUNT; i++) {
      const w = oppWeights[i];
      if (w <= 0) continue;
      const c0 = COMBO_C0[i];
      const c1 = COMBO_C1[i];
      if (baseBlocked[c0] || baseBlocked[c1]) continue;

      let oppScore: number;
      if (cachedScores && cachedScores[i] > 0) {
        oppScore = cachedScores[i];
      } else {
        oppHand[0] = c0;
        oppHand[1] = c1;
        oppScore = fastScoreCards(oppHand, 7);
      }

      totalWeight += w;
      if (heroScore > oppScore) equityWeighted += w;
      else if (heroScore === oppScore) equityWeighted += w * 0.5;
      evaluatedCombos++;
    }

    if (totalWeight > 1e-9) {
      return {
        equity: equityWeighted / totalWeight,
        rollouts: evaluatedCombos,
        elapsedMs: performance.now() - start,
        timedOut: false,
      };
    }
    // If opponent's range was empty/all blocked, fall back to uniform river scan
    return estimateMonteCarloEquity(holeCodes, boardCodes, 1, {
      maxRollouts: options.maxRollouts,
      timeBudgetMs,
      rng,
    });
  }

  // General Range-Weighted Monte Carlo (flop/turn or multiway)
  const maxRollouts = options.maxRollouts ?? (opponents <= 2 ? 450 : 350);
  const samplers: OpponentRangeSampler[] = new Array(opponents);
  for (let o = 0; o < opponents; o++) {
    samplers[o] = buildOpponentSampler(opponentRanges[o], baseBlocked);
  }

  const deckPool = new Int32Array(52 - 2 - boardIndices.length);
  let poolLen = 0;
  for (let i = 0; i < 52; i++) {
    if (!baseBlocked[i]) deckPool[poolLen++] = i;
  }

  const heroHand = new Int32Array(7);
  const oppHand = new Int32Array(7);
  heroHand[0] = heroIdx0;
  heroHand[1] = heroIdx1;
  for (let i = 0; i < boardIndices.length; i++) {
    heroHand[2 + i] = boardIndices[i];
    oppHand[2 + i] = boardIndices[i];
  }

  const sampledOppCards = new Int32Array(opponents * 2);
  const rolloutUsed = new Uint8Array(52);
  const touchedCards = new Int32Array(opponents * 2 + neededBoard);

  let equitySum = 0;
  let rollouts = 0;
  let timedOut = false;

  for (let r = 0; r < maxRollouts; r++) {
    if ((r & 31) === 31 && performance.now() - start >= timeBudgetMs) {
      timedOut = true;
      break;
    }

    let touchedCount = 0;
    let validSample = true;

    // 1. Sample each opponent's 2-card hand from their tracked range (no overlapping cards)
    for (let o = 0; o < opponents; o++) {
      const sampler = samplers[o];
      let picked = false;
      for (let attempt = 0; attempt < 16; attempt++) {
        const comboIdx = sampleComboFromCdf(sampler, rng);
        const c0 = COMBO_C0[comboIdx];
        const c1 = COMBO_C1[comboIdx];
        if (rolloutUsed[c0] === 0 && rolloutUsed[c1] === 0) {
          rolloutUsed[c0] = 1;
          rolloutUsed[c1] = 1;
          touchedCards[touchedCount++] = c0;
          touchedCards[touchedCount++] = c1;
          sampledOppCards[o * 2] = c0;
          sampledOppCards[o * 2 + 1] = c1;
          picked = true;
          break;
        }
      }
      if (!picked) {
        validSample = false;
        break;
      }
    }

    if (!validSample) {
      for (let t = 0; t < touchedCount; t++) rolloutUsed[touchedCards[t]] = 0;
      continue;
    }

    // 2. Deal remaining runout board cards uniformly from remaining unblocked deck
    for (let b = 0; b < neededBoard; b++) {
      let card = -1;
      for (let attempt = 0; attempt < 32; attempt++) {
        const candidate = deckPool[Math.floor(rng() * poolLen)];
        if (rolloutUsed[candidate] === 0) {
          card = candidate;
          break;
        }
      }
      if (card === -1) {
        validSample = false;
        break;
      }
      rolloutUsed[card] = 1;
      touchedCards[touchedCount++] = card;
      heroHand[2 + boardIndices.length + b] = card;
      oppHand[2 + boardIndices.length + b] = card;
    }

    if (validSample) {
      const heroScore = fastScoreCards(heroHand, 7);
      let lost = false;
      let ties = 1;

      for (let o = 0; o < opponents; o++) {
        oppHand[0] = sampledOppCards[o * 2];
        oppHand[1] = sampledOppCards[o * 2 + 1];
        const oppScore = fastScoreCards(oppHand, 7);
        if (oppScore > heroScore) {
          lost = true;
          break;
        } else if (oppScore === heroScore) {
          ties++;
        }
      }

      if (!lost) {
        equitySum += 1 / ties;
      }
      rollouts++;
    }

    // Clean up rolloutUsed flags in O(opponents + neededBoard)
    for (let t = 0; t < touchedCount; t++) {
      rolloutUsed[touchedCards[t]] = 0;
    }
  }

  if (rollouts === 0) {
    return estimateMonteCarloEquity(holeCodes, boardCodes, opponents, {
      maxRollouts,
      timeBudgetMs: Math.max(20, timeBudgetMs - (performance.now() - start)),
      rng,
    });
  }

  return {
    equity: equitySum / rollouts,
    rollouts,
    elapsedMs: performance.now() - start,
    timedOut,
  };
}

export interface PostflopDecision {
  intent: 'fold' | 'check' | 'call' | 'bet_small' | 'bet_med' | 'bet_pot' | 'raise_value' | 'raise_bluff' | 'allin';
  /** Target sizing as fraction of pot (0.33, 0.66, 1.0, etc.). */
  potFraction: number;
  equity: number;
  mdf: number;
  texture: BoardTextureType;
  usedRangeEquity: boolean;
}

/**
 * Core postflop approximate GTO decision engine combining:
 * - Tracked Range vs. Range equity (exact on heads-up river, range-weighted Monte Carlo elsewhere)
 * - Board texture + real Range/Nut Advantage from tracked 1326-combo ranges
 * - Minimum Defense Frequency (MDF = Pot / (Pot + Bet)) + pot odds
 * - Blockers & balanced value-to-bluff ratios by bet sizing (33% / 66% / 100% pot)
 */
export function computePostflopDecision(params: {
  street: Street;
  holeCards: [CardCode, CardCode];
  boardCards: CardCode[];
  pot: number;
  toCall: number;
  stack: number;
  activeOpponents: number;
  isInPosition: boolean;
  wasPreflopAggressor: boolean;
  canRaise: boolean;
  opponentRanges?: Float32Array[];
  rangeContext?: RangeComparisonSummary;
  boardProfile?: BoardComboProfile | null;
  difficultyProfile?: BotDifficultyProfile;
  rng?: () => number;
}): PostflopDecision {
  const {
    street,
    holeCards,
    boardCards,
    pot,
    toCall,
    stack,
    activeOpponents,
    isInPosition,
    wasPreflopAggressor,
    canRaise,
    opponentRanges,
    rangeContext,
    boardProfile,
    difficultyProfile,
    rng = Math.random,
  } = params;

  const dp = difficultyProfile ?? getBotDifficultyProfile();
  const texture = analyzeBoardTexture(boardCards);
  const feat = analyzePostflopFeatures(holeCards, boardCards, texture);

  const usedRangeEquity = Boolean(dp.useRangeTracker && opponentRanges && opponentRanges.length > 0);
  const mc = usedRangeEquity
    ? estimateRangeMonteCarloEquity(holeCards, boardCards, opponentRanges!, {
        maxRollouts: dp.mcMaxRollouts,
        timeBudgetMs: 140,
        boardProfile,
        rng,
      })
    : estimateMonteCarloEquity(holeCards, boardCards, activeOpponents, {
        maxRollouts: dp.mcMaxRollouts,
        timeBudgetMs: 140,
        rng,
      });

  // Effective equity blends Range/MC equity with draw playability and optional difficulty noise
  const drawBonus =
    street === 'river'
      ? 0
      : (feat.isNutFlushDraw ? 0.06 : feat.hasFlushDraw ? 0.04 : 0) +
        (feat.hasOESD ? 0.035 : feat.hasGutshot ? 0.015 : 0);
  const equityNoise =
    dp.equityNoiseAmplitude > 0 ? (rng() * 2 - 1) * dp.equityNoiseAmplitude : 0;
  const effEquity = Math.max(0.01, Math.min(0.99, mc.equity + drawBonus + equityNoise));

  // Blend heuristic board range advantage with live Range vs. Range advantage scaled by difficulty
  const heuristicHeroRangeAdv = wasPreflopAggressor
    ? texture.rangeAdvantageAggressor
    : -texture.rangeAdvantageAggressor;
  const rcWeight = rangeContext ? 0.65 * dp.rangeContextWeight : 0;
  const heroRangeAdv = rangeContext
    ? (1 - rcWeight) * heuristicHeroRangeAdv + rcWeight * rangeContext.rangeAdvantage
    : heuristicHeroRangeAdv;
  const nutAdv = rangeContext ? rangeContext.nutAdvantage * dp.rangeContextWeight : 0;
  // Detect very narrow, strong opponent ranges (e.g., 4-bettor or multi-street aggressor)
  const oppRangeIsStrong =
    rangeContext && dp.rangeContextWeight >= 0.4
      ? rangeContext.oppAvgTier >= 2.85 || rangeContext.oppNutShare >= 0.28
      : false;

  const spr = stack / Math.max(1, pot);
  const mdf = toCall > 0 ? pot / (pot + toCall) : 1;
  const multiwayMdf = Math.pow(mdf, 1 / Math.max(1, activeOpponents));
  const potOdds = toCall > 0 ? toCall / (pot + toCall) : 0;

  // Blocker score for bluff selection (0..1), scaled by difficulty awareness
  const blockerScore =
    ((feat.blocksNutFlush ? 0.45 : 0) +
      (feat.blocksStraight ? 0.25 : 0) +
      (feat.blocksTopPair ? 0.2 : 0)) *
    dp.blockerWeight;

  const rand = rng();

  // CASE A: Facing no bet (can Check or Open Bet)
  if (toCall === 0) {
    // Choose optimal GTO bet sizing by texture, street, and range/nut advantage
    let preferredFrac = 0.66;
    if (street === 'flop') {
      if ((texture.type === 'dry' || texture.type === 'paired') && (wasPreflopAggressor || heroRangeAdv > 0.2) && activeOpponents <= 2) {
        preferredFrac = 0.33; // High-frequency small c-bet on dry/paired boards
      } else if (texture.type === 'wet' || texture.type === 'connected') {
        preferredFrac = 0.66;
      } else if (texture.type === 'monotone') {
        preferredFrac = 0.33;
      }
    } else if (street === 'turn') {
      preferredFrac = nutAdv > 0.22 ? 0.85 : texture.type === 'dry' ? 0.66 : 0.75;
    } else if (street === 'river') {
      // Polarized river sizing informed by nut advantage
      preferredFrac =
        feat.madeTier >= 4.0 && nutAdv >= -0.15
          ? 1.0
          : feat.madeTier >= 2.8
            ? 0.66
            : 0.33;
    }

    // Value betting threshold (stricter multiway or when opponent has strong nut advantage)
    const nutPenalty = nutAdv < -0.25 ? 0.04 : 0;
    const valueEquityThreshold = (activeOpponents === 1 ? 0.58 : 0.52) + nutPenalty;
    const thinValueThreshold = (activeOpponents === 1 ? 0.50 : 0.46) + nutPenalty;

    // Strong value hand -> bet (with occasional slowplay trap for balance)
    if (effEquity >= 0.78 || (feat.madeTier >= 4.0 && effEquity >= 0.64)) {
      const slowplayFreq = street === 'flop' && texture.type === 'dry' && isInPosition ? 0.18 : 0.05;
      if (rand < slowplayFreq) {
        return { intent: 'check', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
      }
      if (spr <= 0.75 && street !== 'flop') {
        return { intent: 'allin', potFraction: 1, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
      }
      return {
        intent: preferredFrac >= 0.9 ? 'bet_pot' : preferredFrac >= 0.5 ? 'bet_med' : 'bet_small',
        potFraction: preferredFrac,
        equity: effEquity,
        mdf,
        texture: texture.type,
        usedRangeEquity,
      };
    }

    // Medium / thin value
    if (effEquity >= valueEquityThreshold || (feat.isTopPairOrBetter && effEquity >= thinValueThreshold)) {
      let betFreq =
        heroRangeAdv > 0.15
          ? 0.78
          : isInPosition
            ? 0.62
            : 0.42;
      if (nutAdv < -0.25) betFreq *= 0.75; // Check more thin value when opponent holds nut advantage
      betFreq = Math.min(0.95, betFreq * dp.postflopAggressionScale);
      if (rand < betFreq) {
        return {
          intent: preferredFrac <= 0.4 ? 'bet_small' : 'bet_med',
          potFraction: preferredFrac <= 0.4 ? 0.33 : 0.66,
          equity: effEquity,
          mdf,
          texture: texture.type,
          usedRangeEquity,
        };
      }
      return { intent: 'check', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
    }

    // Balanced Bluffs & Semi-Bluffs scaled to sizing alpha = bet / (pot + bet)
    const isSemiBluff = street !== 'river' && (feat.hasFlushDraw || feat.hasOESD || (feat.hasGutshot && isInPosition));
    if (isSemiBluff) {
      let semiBluffFreq = activeOpponents === 1 ? 0.68 : 0.38;
      if (heroRangeAdv > 0.2) semiBluffFreq = Math.min(0.82, semiBluffFreq + 0.1);
      else if (heroRangeAdv < -0.25) semiBluffFreq *= 0.75;
      semiBluffFreq = Math.min(0.92, semiBluffFreq * dp.postflopAggressionScale);
      if (rand < semiBluffFreq) {
        const frac = feat.isNutFlushDraw || (feat.hasFlushDraw && feat.hasOESD) ? 0.66 : 0.33;
        return {
          intent: frac >= 0.6 ? 'bet_med' : 'bet_small',
          potFraction: frac,
          equity: effEquity,
          mdf,
          texture: texture.type,
          usedRangeEquity,
        };
      }
    }

    // Pure / blocker bluffs (especially when Hero has range advantage or nut blockers on river)
    let cbetAirFreq =
      street === 'flop' && activeOpponents === 1 && heroRangeAdv > 0.2
        ? 0.42 + Math.max(0, nutAdv) * 0.12
        : street === 'river' && activeOpponents === 1 && feat.madeTier < 1.2
          ? Math.min(0.45, 0.12 + blockerScore * 0.55 + Math.max(0, nutAdv) * 0.12)
          : 0.08 + blockerScore * 0.2;

    // Avoid spewing pure air into very strong/narrow opponent ranges without blockers
    if (oppRangeIsStrong && blockerScore < 0.35) {
      cbetAirFreq *= 0.5;
    }
    cbetAirFreq *= dp.postflopBluffScale;

    if (feat.madeTier < 1.3 && rand < cbetAirFreq) {
      const bluffFrac = street === 'river' && blockerScore >= 0.4 ? 1.0 : preferredFrac;
      return {
        intent: bluffFrac >= 0.9 ? 'bet_pot' : bluffFrac >= 0.5 ? 'bet_med' : 'bet_small',
        potFraction: bluffFrac,
        equity: effEquity,
        mdf,
        texture: texture.type,
        usedRangeEquity,
      };
    }

    return { intent: 'check', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
  }

  // CASE B: Facing a Bet (Fold / Call / Raise)
  // 1. Monster hands -> raise for value or jam at low SPR
  if (effEquity >= 0.80 || (feat.madeTier >= 4.0 && effEquity >= 0.68)) {
    if (canRaise) {
      if (spr <= 0.9) {
        return { intent: 'allin', potFraction: 1, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
      }
      let raiseFreq = street === 'river' ? 0.82 : texture.type === 'dry' ? 0.55 : 0.78;
      if (nutAdv < -0.25 && effEquity < 0.82) raiseFreq *= 0.7;
      raiseFreq = Math.min(0.95, raiseFreq * dp.postflopRaiseScale);
      if (rand < raiseFreq) {
        return { intent: 'raise_value', potFraction: 0.75, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
      }
    }
    return { intent: 'call', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
  }

  // 2. Semi-bluff check-raise / raise with strong draws & nut blockers
  if (
    canRaise &&
    street !== 'river' &&
    (feat.isNutFlushDraw || (feat.hasFlushDraw && feat.hasOESD) || (feat.hasOESD && blockerScore >= 0.25)) &&
    toCall <= pot * 0.85
  ) {
    let xRaiseFreq = activeOpponents === 1 ? 0.34 : 0.16;
    if (oppRangeIsStrong) xRaiseFreq *= 0.65;
    xRaiseFreq *= dp.postflopRaiseScale * dp.postflopBluffScale;
    if (rand < xRaiseFreq) {
      return { intent: 'raise_bluff', potFraction: 0.75, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
    }
  }

  // 3. Polarized river bluff-raise with strong nut blockers (small frequency for balance)
  if (
    canRaise &&
    street === 'river' &&
    activeOpponents === 1 &&
    feat.madeTier < 1.2 &&
    blockerScore >= 0.45 &&
    toCall <= pot * 0.75 &&
    rand < (oppRangeIsStrong ? 0.08 : 0.14) * dp.postflopRaiseScale * dp.postflopBluffScale
  ) {
    return { intent: 'raise_bluff', potFraction: 1.0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
  }

  // 4. Pot-odds + MDF defense evaluation
  // Pure pot-odds call threshold, slightly relaxed when MDF demands defending bluff-catchers with good blockers
  const mdfDefenseBoost =
    multiwayMdf >= 0.55 && feat.madeTier >= 1.5 ? 0.045 + blockerScore * 0.04 : blockerScore * 0.02;

  if (effEquity + mdfDefenseBoost + dp.postflopCallLooseBonus >= potOdds) {
    // Avoid calling massive overbets with pure air even if multiwayMdf is moderate
    if (toCall > pot * 1.1 && effEquity + dp.postflopCallLooseBonus * 0.5 < potOdds * 0.92) {
      return { intent: 'fold', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
    }
    return { intent: 'call', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
  }

  // Express implied-odds call for strong draws on flop/turn
  if (
    street !== 'river' &&
    (feat.hasFlushDraw || feat.hasOESD) &&
    toCall <= pot * 0.6 &&
    effEquity + 0.08 >= potOdds
  ) {
    return { intent: 'call', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
  }

  return { intent: 'fold', potFraction: 0, equity: effEquity, mdf, texture: texture.type, usedRangeEquity };
}
