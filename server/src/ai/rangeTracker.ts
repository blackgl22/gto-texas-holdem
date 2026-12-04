import { HandCategory } from '@gto/shared';
import type { BotDifficulty, CardCode, RoomConfig } from '@gto/shared';
import { cardCodeToIndex, fastScoreCards } from '../engine/evaluator.js';
import type { HandActionSnapshot, PokerTableEngine } from '../engine/gameEngine.js';
import { getBotDifficultyProfile } from './difficultyProfiles.js';
import {
  getCanonicalHandKey,
  getPreflopActionFrequencies,
  profileStartingHand,
} from './preflopRanges.js';
import type { PreflopActionState } from './preflopRanges.js';
import {
  mapObservedActionToNashLikelihoods,
  type SubgameActionSpec,
} from './realtimeGtoSolver.js';

export interface SolvedNodeNashInfo {
  playerId: string;
  streetBetBefore: number;
  potBase: number;
  actions: readonly SubgameActionSpec[];
  rootStrategyMatrix: Float32Array;
}

export const COMBO_COUNT = 1326;
export const CANONICAL_COUNT = 169;

const RANK_CHARS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'] as const;
const SUIT_CHARS = ['s', 'h', 'd', 'c'] as const;

export function indexToCardCode(idx: number): CardCode {
  const suit = (idx / 13) | 0;
  const rank0 = idx - suit * 13;
  return `${RANK_CHARS[rank0]}${SUIT_CHARS[suit]}`;
}

export const COMBO_C0 = new Uint8Array(COMBO_COUNT);
export const COMBO_C1 = new Uint8Array(COMBO_COUNT);
export const COMBO_CANONICAL_ID = new Uint8Array(COMBO_COUNT);
export const PAIR_TO_COMBO_IDX = new Int16Array(52 * 52).fill(-1);
export const CANONICAL_KEYS: string[] = [];
export const CANONICAL_REPS: Array<[CardCode, CardCode]> = [];
export const CANONICAL_STRENGTH = new Float32Array(CANONICAL_COUNT);

const STRAIGHT_DRAW_OUTS_TABLE = new Uint8Array(8192);

function hasStraightInMask(mask: number): boolean {
  for (let shift = 0; shift <= 8; shift++) {
    const five = 0x1f << shift;
    if ((mask & five) === five) return true;
  }
  return (mask & 0x100f) === 0x100f;
}

(function initStaticTables() {
  // 1. Precompute all 1326 2-card combos and 169 canonical hand classes
  const keyToId = new Map<string, number>();
  let comboIdx = 0;

  for (let c0 = 0; c0 < 51; c0++) {
    const code0 = indexToCardCode(c0);
    for (let c1 = c0 + 1; c1 < 52; c1++) {
      const code1 = indexToCardCode(c1);
      COMBO_C0[comboIdx] = c0;
      COMBO_C1[comboIdx] = c1;
      PAIR_TO_COMBO_IDX[c0 * 52 + c1] = comboIdx;
      PAIR_TO_COMBO_IDX[c1 * 52 + c0] = comboIdx;

      const key = getCanonicalHandKey([code0, code1]);
      let cid = keyToId.get(key);
      if (cid === undefined) {
        cid = CANONICAL_KEYS.length;
        keyToId.set(key, cid);
        CANONICAL_KEYS.push(key);
        CANONICAL_REPS.push([code0, code1]);
        CANONICAL_STRENGTH[cid] = profileStartingHand([code0, code1]).strength;
      }
      COMBO_CANONICAL_ID[comboIdx] = cid;
      comboIdx++;
    }
  }

  // 2. Precompute exact distinct-rank straight draw outs for every 13-bit rank mask
  for (let mask = 0; mask < 8192; mask++) {
    if (hasStraightInMask(mask)) {
      STRAIGHT_DRAW_OUTS_TABLE[mask] = 0;
      continue;
    }
    let outs = 0;
    for (let b = 0; b < 13; b++) {
      if ((mask & (1 << b)) !== 0) continue;
      if (hasStraightInMask(mask | (1 << b))) {
        outs++;
      }
    }
    STRAIGHT_DRAW_OUTS_TABLE[mask] = outs;
  }
})();

export function comboIndexFromCardIndices(c0: number, c1: number): number {
  return PAIR_TO_COMBO_IDX[c0 * 52 + c1];
}

export function comboIndexFromCardCodes(code0: CardCode, code1: CardCode): number {
  return comboIndexFromCardIndices(cardCodeToIndex(code0), cardCodeToIndex(code1));
}

export interface BoardComboProfile {
  boardKey: string;
  boardLen: number;
  boardIndices: number[];
  isPaired: boolean;
  isMonotone: boolean;
  connectivity: number;
  topBoardRank: number;
  secondBoardRank: number;
  flushSuitIdx: number;
  rangeAdvantageAggressor: number;
  /** Per-combo made hand tier (0.3..5.0), or -1 if blocked by board. */
  tier: Float32Array;
  /** Per-combo draw strength (0..1), 0 on river or when blocked. */
  draw: Float32Array;
  /** Per-combo blocker score (0..0.9). */
  blocker: Float32Array;
  /** Exact 7-card fastScoreCards cached for 5-card river boards (0 otherwise). */
  riverScore: Int32Array;
}

export interface RangeComparisonSummary {
  heroAvgTier: number;
  oppAvgTier: number;
  heroNutShare: number;
  oppNutShare: number;
  /** Hero minus Opponent range strength advantage in [-1, +1]. */
  rangeAdvantage: number;
  /** Hero minus Opponent nutted combo share advantage in [-1, +1]. */
  nutAdvantage: number;
  /** Average active combo concentration across opponents (0..1; lower = narrower/stronger). */
  oppConcentration: number;
  /** Total effective unblocked opponent combo weight (averaged across active opponents). */
  oppEffectiveCombos: number;
}

/**
 * Allocation-light classification of all 1326 hole-card combos against a 3/4/5-card board.
 * Computed at most once per street per board; typically completes in < 0.8ms.
 */
export function buildBoardComboProfile(boardCodes: CardCode[]): BoardComboProfile {
  const boardLen = boardCodes.length;
  const boardIndices = boardCodes.map(cardCodeToIndex);
  const boardKey = boardIndices.join(',');

  const boardUsed = new Uint8Array(52);
  const boardSuitCounts = new Uint8Array(4);
  const boardRankCounts = new Uint8Array(15);
  let boardRanksMask = 0;

  for (const idx of boardIndices) {
    boardUsed[idx] = 1;
    const suit = (idx / 13) | 0;
    const rank0 = idx - suit * 13;
    const rank = rank0 + 2;
    boardSuitCounts[suit]++;
    boardRankCounts[rank]++;
    boardRanksMask |= 1 << rank0;
  }

  let topBoardRank = 2;
  let secondBoardRank = 2;
  let maxRankMult = 0;
  let boardPairCount = 0;
  const uniqueBoardRanks: number[] = [];
  for (let r = 14; r >= 2; r--) {
    const cnt = boardRankCounts[r];
    if (cnt > 0) {
      uniqueBoardRanks.push(r);
      if (cnt > maxRankMult) maxRankMult = cnt;
      if (cnt >= 2) boardPairCount++;
    }
  }
  if (uniqueBoardRanks.length > 0) topBoardRank = uniqueBoardRanks[0];
  if (uniqueBoardRanks.length > 1) secondBoardRank = uniqueBoardRanks[1];
  else secondBoardRank = topBoardRank;

  const isPaired = maxRankMult >= 2;
  let maxSuitCount = 0;
  let flushSuitIdx = -1;
  for (let s = 0; s < 4; s++) {
    if (boardSuitCounts[s] > maxSuitCount) {
      maxSuitCount = boardSuitCounts[s];
      if (boardSuitCounts[s] >= 3) flushSuitIdx = s;
    }
  }
  const isMonotone = maxSuitCount >= 3;

  // Connectivity metric aligned with postflopEngine.analyzeBoardTexture
  let closePairs = 0;
  for (let i = 0; i < uniqueBoardRanks.length; i++) {
    for (let j = i + 1; j < uniqueBoardRanks.length; j++) {
      const diff = uniqueBoardRanks[i] - uniqueBoardRanks[j];
      if (diff <= 2) closePairs++;
      else if (diff <= 4) closePairs += 0.4;
    }
  }
  const connectivity = Math.min(1, closePairs / Math.max(1, uniqueBoardRanks.length));

  let rangeAdv = 0;
  if (topBoardRank >= 13) rangeAdv += 0.45;
  else if (topBoardRank >= 11) rangeAdv += 0.2;
  else if (topBoardRank <= 9) rangeAdv -= 0.35;
  if (isPaired) rangeAdv += 0.2;
  if (connectivity >= 0.65) rangeAdv -= 0.3;
  if (isMonotone) rangeAdv -= 0.15;
  const rangeAdvantageAggressor = Math.max(-1, Math.min(1, rangeAdv));

  const boardStraightOuts = STRAIGHT_DRAW_OUTS_TABLE[boardRanksMask];

  const tier = new Float32Array(COMBO_COUNT).fill(-1);
  const draw = new Float32Array(COMBO_COUNT);
  const blocker = new Float32Array(COMBO_COUNT);
  const riverScore = new Int32Array(COMBO_COUNT);

  const evalBuf = new Int32Array(2 + boardLen);
  for (let b = 0; b < boardLen; b++) {
    evalBuf[2 + b] = boardIndices[b];
  }

  for (let i = 0; i < COMBO_COUNT; i++) {
    const c0 = COMBO_C0[i];
    const c1 = COMBO_C1[i];
    if (boardUsed[c0] || boardUsed[c1]) continue;

    evalBuf[0] = c0;
    evalBuf[1] = c1;
    const score = fastScoreCards(evalBuf, 2 + boardLen);
    if (boardLen === 5) {
      riverScore[i] = score;
    }

    const category = (score >>> 20) as HandCategory;
    const t0 = (score >>> 16) & 0xf;

    const s0 = (c0 / 13) | 0;
    const r0_0 = c0 - s0 * 13;
    const r0 = r0_0 + 2;

    const s1 = (c1 / 13) | 0;
    const r1_0 = c1 - s1 * 13;
    const r1 = r1_0 + 2;

    const isPocketPair = r0 === r1;
    const highHole = r0 > r1 ? r0 : r1;
    const hitsBoard0 = boardRankCounts[r0] > 0;
    const hitsBoard1 = boardRankCounts[r1] > 0;
    const isOverpair = isPocketPair && r0 > topBoardRank;

    // 1. Made hand tier (0.3..5.0)
    let madeTier = 0.3;
    if (category >= HandCategory.STRAIGHT) {
      madeTier = 5.0;
    } else if (category === HandCategory.THREE_OF_A_KIND) {
      // Distinguish real set/trips from playing trips on the board
      if (maxRankMult >= 3 && boardRankCounts[r0] < 3 && boardRankCounts[r1] < 3) {
        madeTier = highHole === 14 ? 1.6 : 1.0;
      } else {
        madeTier = 4.6;
      }
    } else if (category === HandCategory.TWO_PAIR) {
      if (boardPairCount >= 2 && !hitsBoard0 && !hitsBoard1 && !isPocketPair) {
        madeTier = highHole === 14 ? 1.1 : 0.6;
      } else if (isPaired && !hitsBoard0 && !hitsBoard1 && isPocketPair) {
        // Pocket pair + board pair (overpair vs underpair)
        madeTier = r0 > topBoardRank ? 3.5 : r0 >= secondBoardRank ? 2.4 : 1.8;
      } else if (isPaired && (hitsBoard0 || hitsBoard1)) {
        // Single hole card paired with unpaired board card -> top/mid pair on paired board
        const pairedRank = hitsBoard0 ? r0 : r1;
        const kicker = hitsBoard0 ? r1 : r0;
        if (pairedRank === topBoardRank) madeTier = kicker >= 12 ? 3.3 : 2.8;
        else madeTier = pairedRank >= secondBoardRank ? 2.3 : 1.8;
      } else {
        madeTier = 4.0;
      }
    } else if (isOverpair) {
      madeTier = 3.5;
    } else if (category === HandCategory.ONE_PAIR) {
      if (isPaired && !hitsBoard0 && !hitsBoard1 && !isPocketPair) {
        // Playing the board pair only
        madeTier = highHole === 14 ? 0.8 : 0.4;
      } else if ((r0 === topBoardRank || r1 === topBoardRank) && !isPocketPair) {
        const kicker = r0 === topBoardRank ? r1 : r0;
        madeTier = kicker >= 12 ? 3.2 : 2.7;
      } else {
        madeTier = t0 >= secondBoardRank ? 2.1 : 1.5;
      }
    } else {
      madeTier = highHole === 14 ? 0.8 : 0.3;
    }
    tier[i] = madeTier;

    // 2. Draw strength before river (0..1)
    let drawStrength = 0;
    if (boardLen < 5) {
      if (category < HandCategory.FLUSH) {
        if (s0 === s1 && boardSuitCounts[s0] === 2) {
          drawStrength += highHole === 14 ? 0.68 : 0.54;
        } else if (s0 !== s1) {
          if (boardSuitCounts[s0] === 3) {
            drawStrength += r0 === 14 ? 0.62 : r0 >= 12 ? 0.46 : 0.34;
          } else if (boardSuitCounts[s1] === 3) {
            drawStrength += r1 === 14 ? 0.62 : r1 >= 12 ? 0.46 : 0.34;
          }
        }
      }
      if (category < HandCategory.STRAIGHT) {
        const allMask = boardRanksMask | (1 << r0_0) | (1 << r1_0);
        const totalOuts = STRAIGHT_DRAW_OUTS_TABLE[allMask];
        if (totalOuts > boardStraightOuts) {
          if (totalOuts >= 2) drawStrength += 0.44;
          else if (totalOuts === 1) drawStrength += 0.18;
        }
      }
      if (drawStrength > 1) drawStrength = 1;
    }
    draw[i] = drawStrength;

    // 3. Blocker score (0..0.9)
    let blk = 0;
    if (
      flushSuitIdx >= 0 &&
      ((s0 === flushSuitIdx && r0 >= 13) || (s1 === flushSuitIdx && r1 >= 13))
    ) {
      blk += 0.45;
    }
    if (connectivity >= 0.55) {
      let adj = false;
      for (let u = 0; u < uniqueBoardRanks.length; u++) {
        const br = uniqueBoardRanks[u];
        if (Math.abs(r0 - br) === 1 || Math.abs(r1 - br) === 1) {
          adj = true;
          break;
        }
      }
      if (adj) blk += 0.25;
    }
    if (r0 === topBoardRank || r1 === topBoardRank) {
      blk += 0.2;
    }
    blocker[i] = blk;
  }

  return {
    boardKey,
    boardLen,
    boardIndices,
    isPaired,
    isMonotone,
    connectivity,
    topBoardRank,
    secondBoardRank,
    flushSuitIdx,
    rangeAdvantageAggressor,
    tier,
    draw,
    blocker,
    riverScore,
  };
}

const PREFLOP_SMOOTH_EPS = 0.045;
const POSTFLOP_SMOOTH_EPS = 0.06;
const NASH_FEEDBACK_SMOOTH_EPS = 0.035;

/**
 * Bayesian 1326-combo Range Tracker for a single hand.
 * Tracks every player's public-information combo weights in [0, 1] across preflop and postflop actions,
 * and incorporates exact Nash equilibrium action likelihoods (with Pseudo-Harmonic off-tree translation)
 * whenever a postflop node has been solved by the real-time Wasm PCFR+ engine.
 */
export class HandRangeTracker {
  private ranges = new Map<string, Float32Array>();
  private boardBlocked = new Uint8Array(52);
  private boardProfiles = new Map<string, BoardComboProfile>();
  private solvedNodes = new Map<number, SolvedNodeNashInfo>();
  private playerDifficulties = new Map<string, BotDifficulty>();

  setPlayerDifficulty(playerId: string, difficulty: BotDifficulty): void {
    this.playerDifficulties.set(playerId, difficulty);
  }

  resetForHand(playerIds: string[]): void {
    this.ranges.clear();
    this.boardBlocked.fill(0);
    this.boardProfiles.clear();
    this.solvedNodes.clear();
    for (const id of playerIds) {
      this.ranges.set(id, new Float32Array(COMBO_COUNT).fill(1));
    }
  }

  /**
   * Registers a real-time PCFR+ solved root strategy for action index `seq` so subsequent Bayesian
   * range updates use exact Nash probabilities (with Pseudo-Harmonic sizing interpolation).
   */
  recordSolvedNodeStrategy(seq: number, info: SolvedNodeNashInfo): void {
    this.solvedNodes.set(seq, info);
  }

  ensurePlayer(playerId: string): Float32Array {
    let arr = this.ranges.get(playerId);
    if (!arr) {
      arr = new Float32Array(COMBO_COUNT).fill(1);
      this.zeroBlockedCombos(arr);
      this.ranges.set(playerId, arr);
    }
    return arr;
  }

  getRange(playerId: string): Float32Array {
    return this.ensurePlayer(playerId);
  }

  getBoardProfile(boardCards: CardCode[]): BoardComboProfile | null {
    if (boardCards.length < 3) return null;
    const key = boardCards.map(cardCodeToIndex).join(',');
    let profile = this.boardProfiles.get(key);
    if (!profile) {
      profile = buildBoardComboProfile(boardCards);
      this.boardProfiles.set(key, profile);
    }
    return profile;
  }

  applyBoardCards(boardCards: CardCode[]): void {
    let changed = false;
    for (const code of boardCards) {
      const idx = cardCodeToIndex(code);
      if (this.boardBlocked[idx] === 0) {
        this.boardBlocked[idx] = 1;
        changed = true;
      }
    }
    if (!changed) return;

    for (const arr of this.ranges.values()) {
      this.zeroBlockedCombos(arr);
      this.renormalizeMax(arr);
    }
  }

  applyActionSnapshot(snapshot: HandActionSnapshot, config: RoomConfig, bigBlind: number): void {
    if (snapshot.actionType === 'fold') {
      // Folded players no longer contest pots; zeroing avoids stale usage
      const arr = this.ranges.get(snapshot.playerId);
      if (arr) arr.fill(0);
      return;
    }

    if (snapshot.boardCards.length > 0) {
      this.applyBoardCards(snapshot.boardCards);
    }

    if (snapshot.street === 'preflop') {
      this.applyPreflopUpdate(snapshot, config, bigBlind);
    } else if (snapshot.boardCards.length >= 3) {
      this.applyPostflopUpdate(snapshot, config);
    }
  }

  private applyPreflopUpdate(
    snapshot: HandActionSnapshot,
    config: RoomConfig,
    bigBlind: number,
  ): void {
    const weights = this.ensurePlayer(snapshot.playerId);

    let actionState: PreflopActionState = 'unopened';
    if (snapshot.preflopRaiseCountBefore === 0 && snapshot.currentBetBefore <= bigBlind) {
      actionState = 'unopened';
    } else if (snapshot.preflopRaiseCountBefore <= 1) {
      actionState = 'vs_open';
    } else if (snapshot.preflopRaiseCountBefore === 2) {
      actionState = 'vs_3bet';
    } else {
      actionState = 'vs_4bet';
    }

    const currentBetBB = Math.max(1, snapshot.currentBetBefore / bigBlind);
    const isNonBlindOpenLimp =
      actionState === 'unopened' &&
      snapshot.actionType === 'call' &&
      snapshot.position !== 'SB' &&
      snapshot.position !== 'BB';

    // Compute likelihood once per 169 canonical hand classes (not 1326 times)
    const canonicalLikelihood = new Float32Array(CANONICAL_COUNT);

    for (let cid = 0; cid < CANONICAL_COUNT; cid++) {
      if (isNonBlindOpenLimp) {
        // Realistic human non-SB open-limp likelihood: speculative pairs/suited/mid hands, rarely AA/KK or 72o
        const strength = CANONICAL_STRENGTH[cid];
        const key = CANONICAL_KEYS[cid];
        const isSuited = key.endsWith('s');
        const isPair = key.length === 2;
        let pLimp = 0.08;
        if (strength >= 90) {
          pLimp = 0.05; // Rare slowplay trap
        } else if (strength >= 52 && strength <= 76) {
          pLimp = isPair || isSuited ? 0.65 : 0.38;
        } else if (strength >= 42 && strength < 52) {
          pLimp = isSuited ? 0.35 : 0.16;
        }
        canonicalLikelihood[cid] =
          (1 - PREFLOP_SMOOTH_EPS) * pLimp + PREFLOP_SMOOTH_EPS * 0.25;
        continue;
      }

      const freqs = getPreflopActionFrequencies({
        cards: CANONICAL_REPS[cid],
        tableSize: config.tableSize,
        stackDepth: config.stackDepth,
        effectiveStackBB: Math.max(1, snapshot.effectiveStackBB),
        position: snapshot.position,
        actionState,
        currentBetBB,
        limperCount: snapshot.limperCountBefore,
        difficulty: this.playerDifficulties.get(snapshot.playerId) ?? config.botDifficulty,
        dealtPlayersCount: snapshot.dealtPlayersCount ?? config.tableSize,
      });

      let rawProb = 0.25;
      if (snapshot.actionType === 'check' || snapshot.actionType === 'call') {
        rawProb = freqs.call;
      } else if (snapshot.actionType === 'bet' || snapshot.actionType === 'raise') {
        // Non-allin raise slightly favors non-jam weight when jamWeight is high
        rawProb = freqs.raise * (1 - freqs.jamWeight * 0.35);
      } else if (snapshot.actionType === 'allin') {
        const isCallAllIn =
          snapshot.toCallBefore > 0 && snapshot.totalStreetBet <= snapshot.currentBetBefore;
        if (isCallAllIn) {
          rawProb = Math.min(1, freqs.call + freqs.raise * 0.65);
        } else {
          rawProb = freqs.raise * (0.2 + 0.8 * freqs.jamWeight);
        }
      }

      canonicalLikelihood[cid] =
        (1 - PREFLOP_SMOOTH_EPS) * rawProb + PREFLOP_SMOOTH_EPS * 0.15;
    }

    for (let i = 0; i < COMBO_COUNT; i++) {
      if (weights[i] <= 0) continue;
      weights[i] *= canonicalLikelihood[COMBO_CANONICAL_ID[i]];
    }
    this.renormalizeMax(weights);
  }

  private applyPostflopUpdate(snapshot: HandActionSnapshot, config: RoomConfig): void {
    const weights = this.ensurePlayer(snapshot.playerId);
    const profile = this.getBoardProfile(snapshot.boardCards);
    if (!profile) return;
    const dp = getBotDifficultyProfile(
      this.playerDifficulties.get(snapshot.playerId) ?? config.botDifficulty,
    );

    // Closed-loop Nash Feedback: if this postflop decision node was solved by the real-time PCFR+
    // solver, update posterior range weights using the exact Nash strategy + Pseudo-Harmonic translation!
    const solved = this.solvedNodes.get(snapshot.seq);
    if (solved && solved.playerId === snapshot.playerId) {
      const targetSubgameInv = Math.max(0, snapshot.totalStreetBet - solved.streetBetBefore);
      const nashLikelihoods = mapObservedActionToNashLikelihoods({
        actionType: snapshot.actionType,
        targetSubgameInv,
        potBase: solved.potBase,
        actions: solved.actions,
        rootStrategyMatrix: solved.rootStrategyMatrix,
      });
      if (nashLikelihoods) {
        const { tier } = profile;
        for (let i = 0; i < COMBO_COUNT; i++) {
          if (weights[i] <= 0) continue;
          if (tier[i] < 0) {
            weights[i] = 0;
            continue;
          }
          const smoothed =
            (1 - NASH_FEEDBACK_SMOOTH_EPS) * nashLikelihoods[i] +
            NASH_FEEDBACK_SMOOTH_EPS * 0.15;
          weights[i] *= smoothed;
        }
        this.renormalizeMax(weights);
        return;
      }
    }

    const { tier, draw, blocker, rangeAdvantageAggressor, isPaired, isMonotone } = profile;
    const pot = Math.max(1, snapshot.potBefore);
    const street = snapshot.street;
    const isRiver = street === 'river';
    const isDryFlop = street === 'flop' && !isMonotone && profile.connectivity < 0.45;
    const spr = snapshot.stackBefore / pot;

    const action = snapshot.actionType;
    const facingBet = snapshot.toCallBefore > 0;
    const betFrac = facingBet
      ? snapshot.toCallBefore / pot
      : Math.max(0.1, snapshot.deltaAmount / pot);
    const raiseAllIn = action === 'allin' && (!facingBet || snapshot.totalStreetBet > snapshot.currentBetBefore);
    const callAllIn = action === 'allin' && facingBet && snapshot.totalStreetBet <= snapshot.currentBetBefore;

    for (let i = 0; i < COMBO_COUNT; i++) {
      const prevW = weights[i];
      if (prevW <= 0) continue;
      const t = tier[i];
      if (t < 0) {
        weights[i] = 0;
        continue;
      }

      const d = draw[i];
      const blk = blocker[i];
      let likelihood = 0.25;

      if (action === 'check') {
        if (t >= 4.0) {
          likelihood = isDryFlop && snapshot.isInPosition ? 0.2 : 0.08;
        } else if (t >= 3.2) {
          likelihood =
            snapshot.wasPreflopAggressor && rangeAdvantageAggressor > 0.15 ? 0.26 : 0.44;
        } else if (t >= 1.5) {
          likelihood = 0.72;
        } else if (d >= 0.44) {
          likelihood = snapshot.activeOpponentsBefore === 1 ? 0.36 : 0.6;
        } else {
          likelihood =
            street === 'flop' && snapshot.wasPreflopAggressor && rangeAdvantageAggressor > 0.2
              ? 0.56
              : 0.84;
        }
      } else if (action === 'bet' || (raiseAllIn && !facingBet)) {
        const effectiveFrac = raiseAllIn ? Math.max(1.2, betFrac) : betFrac;
        if (effectiveFrac <= 0.45) {
          // Small merged bet (e.g. 33% c-bet)
          if (t >= 4.0) likelihood = 0.84;
          else if (t >= 2.7) likelihood = 0.78;
          else if (t >= 1.5) likelihood = isPaired || isDryFlop ? 0.56 : 0.34;
          else if (d >= 0.35) likelihood = 0.62;
          else if (d > 0) likelihood = 0.48;
          else {
            likelihood =
              snapshot.wasPreflopAggressor && rangeAdvantageAggressor > 0.15
                ? 0.42 + blk * 0.18
                : 0.18 + blk * 0.22;
          }
        } else if (effectiveFrac <= 0.85) {
          // Medium polarized-leaning bet (66%-75%)
          if (t >= 4.0) likelihood = 0.92;
          else if (t >= 3.2) likelihood = 0.78;
          else if (t >= 2.7) likelihood = 0.58;
          else if (t >= 1.5) likelihood = 0.22;
          else if (d >= 0.44) likelihood = 0.66;
          else if (d > 0) likelihood = 0.3;
          else likelihood = 0.12 + blk * 0.28;
        } else {
          // Large / pot / overbet (strongly polarized)
          if (t >= 4.0) likelihood = 0.95;
          else if (t >= 3.2) likelihood = isRiver ? 0.42 : 0.62;
          else if (t >= 2.7) likelihood = isRiver ? 0.22 : 0.38;
          else if (t >= 1.5) likelihood = 0.1;
          else if (!isRiver && d >= 0.44) likelihood = 0.58;
          else if (isRiver) likelihood = 0.08 + blk * 0.42;
          else likelihood = 0.08 + blk * 0.2;
        }
      } else if (action === 'call' || callAllIn) {
        if (t >= 4.0) {
          // Strong hands raise often, but trap/call sometimes (and always call all-ins)
          likelihood = callAllIn ? 0.96 : isDryFlop ? 0.48 : 0.3;
        } else if (t >= 3.2) {
          likelihood = betFrac > 1.2 ? 0.68 : 0.88;
        } else if (t >= 2.7) {
          likelihood = betFrac > 1.1 ? 0.46 : 0.82;
        } else if (t >= 2.0) {
          likelihood = betFrac <= 0.45 ? 0.78 : betFrac <= 0.85 ? 0.52 : 0.24;
        } else if (t >= 1.5) {
          likelihood = betFrac <= 0.45 ? 0.62 : betFrac <= 0.85 ? 0.34 : 0.12;
        } else if (!isRiver && d >= 0.44) {
          likelihood = betFrac <= 0.85 ? 0.82 : 0.45;
        } else if (!isRiver && d > 0) {
          likelihood = betFrac <= 0.45 ? 0.55 : 0.18;
        } else {
          // Pure air rarely calls postflop
          likelihood = t >= 0.75 && betFrac <= 0.35 ? 0.24 : 0.05;
        }
      } else if (action === 'raise' || raiseAllIn) {
        // Postflop raise / check-raise / shove: strongly polarized
        if (t >= 4.0) {
          likelihood = 0.94;
        } else if (t >= 3.2) {
          likelihood = spr <= 1.5 ? 0.78 : 0.36;
        } else if (t >= 2.7) {
          likelihood = spr <= 1.0 ? 0.55 : 0.16;
        } else if (t >= 1.5) {
          likelihood = spr <= 0.6 ? 0.28 : 0.06;
        } else if (!isRiver && d >= 0.44) {
          likelihood = 0.48 + (d >= 0.65 ? 0.18 : 0);
        } else if (isRiver) {
          likelihood = 0.04 + blk * 0.26;
        } else {
          likelihood = 0.04 + blk * 0.1;
        }
      }

      // Scale pure-air bluffs and loose marginal calls by public difficulty profile (1.0 / 0.0 on Pro)
      if ((action === 'bet' || action === 'raise' || raiseAllIn) && t < 1.5 && d === 0) {
        likelihood *= dp.postflopBluffScale;
      } else if ((action === 'call' || callAllIn) && t < 2.5 && d < 0.3 && dp.postflopCallLooseBonus > 0) {
        likelihood = Math.min(0.92, likelihood + dp.postflopCallLooseBonus * 2.5);
      }

      const smoothed =
        (1 - POSTFLOP_SMOOTH_EPS) * likelihood + POSTFLOP_SMOOTH_EPS * 0.2;
      weights[i] = prevW * smoothed;
    }

    this.renormalizeMax(weights);
  }

  /**
   * Computes Range Advantage and Nut Advantage from Hero's perspective against active opponents.
   * Excludes combos blocked by Hero's hole cards when measuring opponents' ranges.
   */
  summarizeRangeComparison(
    heroId: string,
    opponentIds: string[],
    heroCards: [CardCode, CardCode],
    boardCards: CardCode[],
  ): RangeComparisonSummary {
    const profile = this.getBoardProfile(boardCards);
    if (!profile || opponentIds.length === 0) {
      return {
        heroAvgTier: 2.0,
        oppAvgTier: 2.0,
        heroNutShare: 0.1,
        oppNutShare: 0.1,
        rangeAdvantage: 0,
        nutAdvantage: 0,
        oppConcentration: 1,
        oppEffectiveCombos: 1000,
      };
    }

    const heroC0 = cardCodeToIndex(heroCards[0]);
    const heroC1 = cardCodeToIndex(heroCards[1]);
    const { tier } = profile;

    // 1. Hero's perceived range stats (unblocked by board)
    const heroWeights = this.ensurePlayer(heroId);
    let heroW = 0;
    let heroTierSum = 0;
    let heroNutW = 0;
    for (let i = 0; i < COMBO_COUNT; i++) {
      const t = tier[i];
      if (t < 0) continue;
      const w = heroWeights[i];
      if (w <= 0) continue;
      heroW += w;
      heroTierSum += w * t;
      if (t >= 4.0) heroNutW += w;
    }

    const heroAvgTier = heroW > 0 ? heroTierSum / heroW : 2.0;
    const heroNutShare = heroW > 0 ? heroNutW / heroW : 0.1;

    // 2. Opponents' ranges (excluding combos blocked by board OR Hero's hole cards)
    let oppAvgTierTotal = 0;
    let oppNutShareTotal = 0;
    let oppConcTotal = 0;
    let oppEffCombosTotal = 0;

    for (const oppId of opponentIds) {
      const oppWeights = this.ensurePlayer(oppId);
      let wSum = 0;
      let tSum = 0;
      let nutW = 0;
      let unblockedCount = 0;

      for (let i = 0; i < COMBO_COUNT; i++) {
        const t = tier[i];
        if (t < 0) continue;
        const c0 = COMBO_C0[i];
        const c1 = COMBO_C1[i];
        if (c0 === heroC0 || c0 === heroC1 || c1 === heroC0 || c1 === heroC1) continue;
        unblockedCount++;
        const w = oppWeights[i];
        if (w <= 0) continue;
        wSum += w;
        tSum += w * t;
        if (t >= 4.0) nutW += w;
      }

      oppAvgTierTotal += wSum > 0 ? tSum / wSum : 2.0;
      oppNutShareTotal += wSum > 0 ? nutW / wSum : 0.1;
      oppConcTotal += unblockedCount > 0 ? wSum / unblockedCount : 1;
      oppEffCombosTotal += wSum;
    }

    const n = opponentIds.length;
    const oppAvgTier = oppAvgTierTotal / n;
    const oppNutShare = oppNutShareTotal / n;
    const oppConcentration = oppConcTotal / n;
    const oppEffectiveCombos = oppEffCombosTotal / n;

    const rangeAdvantage = Math.max(-1, Math.min(1, (heroAvgTier - oppAvgTier) / 1.4));
    const nutAdvantage = Math.max(-1, Math.min(1, (heroNutShare - oppNutShare) * 3.0));

    return {
      heroAvgTier,
      oppAvgTier,
      heroNutShare,
      oppNutShare,
      rangeAdvantage,
      nutAdvantage,
      oppConcentration,
      oppEffectiveCombos,
    };
  }

  private zeroBlockedCombos(arr: Float32Array): void {
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (this.boardBlocked[COMBO_C0[i]] || this.boardBlocked[COMBO_C1[i]]) {
        arr[i] = 0;
      }
    }
  }

  private renormalizeMax(arr: Float32Array): void {
    let maxW = 0;
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (arr[i] > maxW) maxW = arr[i];
    }
    if (maxW < 1e-6) {
      // Safety fallback: restore uniform unblocked range so probability never collapses
      for (let i = 0; i < COMBO_COUNT; i++) {
        arr[i] =
          this.boardBlocked[COMBO_C0[i]] || this.boardBlocked[COMBO_C1[i]] ? 0 : 1;
      }
      return;
    }
    const inv = 1 / maxW;
    for (let i = 0; i < COMBO_COUNT; i++) {
      arr[i] *= inv;
    }
  }
}

interface EngineSyncCache {
  handNumber: number;
  processedActions: number;
  lastBoardLen: number;
  tracker: HandRangeTracker;
}

const ENGINE_RANGE_CACHE = new WeakMap<PokerTableEngine, EngineSyncCache>();

/**
 * Incrementally synchronizes and returns the public-information HandRangeTracker
 * for a PokerTableEngine instance. Processes each action at most once per hand.
 */
export function getSyncedHandRangeTracker(engine: PokerTableEngine): HandRangeTracker {
  let cache = ENGINE_RANGE_CACHE.get(engine);
  if (!cache || cache.handNumber !== engine.handNumber) {
    const tracker = new HandRangeTracker();
    tracker.resetForHand(engine.players.map((p) => p.id));
    cache = {
      handNumber: engine.handNumber,
      processedActions: 0,
      lastBoardLen: 0,
      tracker,
    };
    ENGINE_RANGE_CACHE.set(engine, cache);
  }

  const log = engine.currentHandActionLog;
  while (cache.processedActions < log.length) {
    const snap = log[cache.processedActions];
    cache.tracker.applyActionSnapshot(snap, engine.config, engine.bigBlind);
    cache.processedActions++;
  }

  if (engine.communityCards.length > cache.lastBoardLen) {
    cache.tracker.applyBoardCards(engine.communityCards);
    cache.lastBoardLen = engine.communityCards.length;
  }

  return cache.tracker;
}
