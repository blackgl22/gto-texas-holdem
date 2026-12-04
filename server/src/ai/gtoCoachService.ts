import type {
  ActionType,
  CardCode,
  CoachVerdict,
  GtoCoachActionBreakdown,
  GtoHeroCoachEvaluation,
  GtoMatrixCell,
  GtoSpotAnalysis,
  PositionLabel,
  ReviewableHandSummary,
  ReviewableSpotSummary,
} from '@gto/shared';
import { cardCodeToIndex } from '../engine/evaluator.js';
import type { ArchivedHandRecord, HandActionSnapshot } from '../engine/gameEngine.js';
import { getCanonicalHandKey } from './preflopRanges.js';
import {
  COMBO_C0,
  COMBO_C1,
  COMBO_COUNT,
  HandRangeTracker,
  comboIndexFromCardCodes,
} from './rangeTracker.js';
import {
  pseudoHarmonicLowerWeight,
  solveSubgameAsync,
  type SubgameActionSpec,
} from './realtimeGtoSolver.js';

export const MATRIX_RANKS = [
  'A',
  'K',
  'Q',
  'J',
  'T',
  '9',
  '8',
  '7',
  '6',
  '5',
  '4',
  '3',
  '2',
] as const;

export const MATRIX_169_KEYS: string[] = [];
const MATRIX_KEY_TO_INDEX = new Map<string, number>();
const MATRIX_CELL_COMBOS: number[][] = Array.from({ length: 169 }, () => []);

(function initMatrix169Layout() {
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      let key: string;
      if (r === c) {
        key = `${MATRIX_RANKS[r]}${MATRIX_RANKS[c]}`;
      } else if (r < c) {
        key = `${MATRIX_RANKS[r]}${MATRIX_RANKS[c]}s`;
      } else {
        key = `${MATRIX_RANKS[c]}${MATRIX_RANKS[r]}o`;
      }
      MATRIX_KEY_TO_INDEX.set(key, MATRIX_169_KEYS.length);
      MATRIX_169_KEYS.push(key);
    }
  }

  const rankChars = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
  const suitChars = ['s', 'h', 'd', 'c'];
  const toCode = (idx: number): CardCode =>
    `${rankChars[idx % 13]}${suitChars[Math.floor(idx / 13)]}`;

  for (let g = 0; g < COMBO_COUNT; g++) {
    const key = getCanonicalHandKey([toCode(COMBO_C0[g]), toCode(COMBO_C1[g])]);
    const cellIdx = MATRIX_KEY_TO_INDEX.get(key);
    if (cellIdx !== undefined) {
      MATRIX_CELL_COMBOS[cellIdx].push(g);
    }
  }
})();

function isReviewablePostflopHeadsUpSpot(snap: HandActionSnapshot): boolean {
  return (
    (snap.street === 'flop' || snap.street === 'turn' || snap.street === 'river') &&
    snap.activeOpponentsBefore === 1 &&
    snap.boardCards.length >= 3 &&
    Boolean(snap.headsUpOpponentIdBefore)
  );
}

/**
 * Builds per-viewer sanitized summaries of completed hands eligible for post-hand GTO review (newest first).
 * Never exposes unshown opponent hole cards.
 */
export function buildReviewableHandsForViewer(
  archivedHands: readonly ArchivedHandRecord[],
  viewerPlayerId: string,
): ReviewableHandSummary[] {
  const summaries: ReviewableHandSummary[] = [];

  for (let i = archivedHands.length - 1; i >= 0 && summaries.length < 12; i--) {
    const rec = archivedHands[i];
    const viewerRec = rec.players.find((p) => p.id === viewerPlayerId);

    const spots: ReviewableSpotSummary[] = [];
    for (const snap of rec.actionLog) {
      if (!isReviewablePostflopHeadsUpSpot(snap)) continue;
      const actor = rec.players.find((p) => p.id === snap.playerId);
      spots.push({
        seq: snap.seq,
        street: snap.street as 'flop' | 'turn' | 'river',
        actorId: snap.playerId,
        actorName: snap.playerName ?? actor?.name ?? 'Player',
        actorPosition: snap.position,
        isViewer: snap.playerId === viewerPlayerId,
        boardCards: [...snap.boardCards],
        pot: snap.potBefore,
        toCall: snap.toCallBefore,
        chosenAction: snap.actionType,
        chosenTotalStreetBet: snap.totalStreetBet,
        deltaAmount: snap.deltaAmount,
      });
    }

    summaries.push({
      handNumber: rec.handNumber,
      timestamp: rec.timestamp,
      finalBoard: [...rec.communityCards],
      viewerHoleCards: viewerRec?.holeCards ? [...viewerRec.holeCards] : null,
      viewerPosition: viewerRec?.position ?? null,
      spots,
    });
  }

  return summaries;
}

function classifyCoachVerdict(evLossBB: number, chosenFreq: number): CoachVerdict {
  if (evLossBB <= 0.05 || (chosenFreq >= 0.25 && evLossBB <= 0.12)) {
    return 'optimal';
  }
  if (evLossBB <= 0.28) {
    return 'good';
  }
  if (evLossBB <= 0.85) {
    return 'inaccuracy';
  }
  if (evLossBB <= 2.2) {
    return 'mistake';
  }
  return 'blunder';
}

function findFirstUnblockedComboCards(boardCards: readonly CardCode[]): [CardCode, CardCode] {
  const blocked = new Set(boardCards.map(cardCodeToIndex));
  const rankChars = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
  const suitChars = ['s', 'h', 'd', 'c'];
  const toCode = (idx: number): CardCode =>
    `${rankChars[idx % 13]}${suitChars[Math.floor(idx / 13)]}`;

  for (let c0 = 0; c0 < 51; c0++) {
    if (blocked.has(c0)) continue;
    for (let c1 = c0 + 1; c1 < 52; c1++) {
      if (blocked.has(c1)) continue;
      return [toCode(c0), toCode(c1)];
    }
  }
  return ['As', 'Ks'];
}

/**
 * Reconstructs exact public Bayesian ranges entering `(handNumber, seq)` and solves the subgame via
 * the background Rust->Wasm SIMD Worker Pool (`< 900ms` interactive target, `< 1ms` on cache hit).
 */
export async function analyzeArchivedSpotAsync(
  archivedHand: ArchivedHandRecord,
  seq: number,
  viewerPlayerId: string,
): Promise<{ ok: true; analysis: GtoSpotAnalysis } | { ok: false; errorCode: string; errorMessage: string }> {
  const snap = archivedHand.actionLog.find((s) => s.seq === seq);
  if (!snap) {
    return {
      ok: false,
      errorCode: 'ERR_SPOT_NOT_FOUND',
      errorMessage: 'Requested action node does not exist in this hand.',
    };
  }

  if (!isReviewablePostflopHeadsUpSpot(snap)) {
    return {
      ok: false,
      errorCode: 'ERR_SPOT_NOT_HEADSUP_POSTFLOP',
      errorMessage: 'GTO subgame solver supports 2-player postflop (Flop/Turn/River) spots only.',
    };
  }

  const actorRec = archivedHand.players.find((p) => p.id === snap.playerId);
  const oppId = snap.headsUpOpponentIdBefore!;
  const oppRec = archivedHand.players.find((p) => p.id === oppId);
  if (!actorRec || !oppRec) {
    return {
      ok: false,
      errorCode: 'ERR_PLAYER_NOT_FOUND',
      errorMessage: 'Unable to locate players for this spot.',
    };
  }

  // Reconstruct public-information Bayesian ranges strictly from actions `0 .. seq - 1`
  const tracker = new HandRangeTracker();
  tracker.resetForHand(archivedHand.players.map((p) => p.id));
  for (const prev of archivedHand.actionLog) {
    if (prev.seq >= seq) break;
    tracker.applyActionSnapshot(prev, archivedHand.config, archivedHand.bigBlind);
  }
  tracker.applyBoardCards(snap.boardCards);

  const actorRange = new Float32Array(tracker.getRange(actorRec.id));
  const oppRange = new Float32Array(tracker.getRange(oppRec.id));

  // STRICT ANTI-CHEAT: Only reveal actor's hole cards if actor IS viewer OR actor showed at showdown!
  const canSeeActorCards = Boolean(
    actorRec.holeCards && (actorRec.id === viewerPlayerId || actorRec.shownAtShowdown),
  );
  const visibleActorCards: [CardCode, CardCode] | null = canSeeActorCards
    ? [actorRec.holeCards![0], actorRec.holeCards![1]]
    : null;
  const solverHoleCards = visibleActorCards ?? findFirstUnblockedComboCards(snap.boardCards);

  const street = snap.street as 'flop' | 'turn' | 'river';
  const streetBetBefore =
    snap.streetBetBefore ?? Math.max(0, snap.totalStreetBet - snap.deltaAmount);
  const oppStack = snap.headsUpOpponentStackBefore ?? archivedHand.bigBlind * 50;
  const minRaiseInc = snap.minRaiseIncrementBefore ?? archivedHand.bigBlind;
  const canRaise = snap.canRaiseBefore ?? true;
  const isClosingCheck =
    snap.isClosingCheckBefore ?? (snap.toCallBefore === 0 && snap.isInPosition);

  // Interactive `< 1s` budgets tuned per street
  const maxActiveCombos = street === 'river' ? 1081 : street === 'turn' ? 520 : 380;
  const maxIterations = street === 'river' ? 160 : street === 'turn' ? 64 : 36;
  const timeBudgetMs = street === 'river' ? 280 : street === 'turn' ? 780 : 880;

  const solved = await solveSubgameAsync({
    holeCards: solverHoleCards,
    boardCards: [...snap.boardCards],
    pot: snap.potBefore,
    toCall: snap.toCallBefore,
    heroStack: snap.stackBefore,
    oppStack,
    minRaiseIncrement: minRaiseInc,
    canRaise,
    isClosingCheck,
    heroIsIpPostflop: snap.isInPosition,
    heroRange: actorRange,
    oppRange,
    maxActiveCombos,
    maxIterations,
    minIterations: 12,
    timeBudgetMs,
    enableIsomorphism: true,
    computeExploitability: street !== 'flop',
    useCache: true,
  });

  const numActions = solved.actions.length;
  const boardBlocked = new Uint8Array(52);
  for (const code of snap.boardCards) {
    boardBlocked[cardCodeToIndex(code)] = 1;
  }

  // 1. Compute overall prior-weighted range frequencies across all 1,326 combos
  const rangeFreqSums = new Float64Array(numActions);
  let totalRangeWeight = 0;
  for (let g = 0; g < COMBO_COUNT; g++) {
    if (boardBlocked[COMBO_C0[g]] || boardBlocked[COMBO_C1[g]]) continue;
    const prior = Math.max(0, actorRange[g]);
    let stratMass = 0;
    for (let a = 0; a < numActions; a++) {
      stratMass += solved.rootStrategyMatrix[a * COMBO_COUNT + g];
    }
    if (stratMass <= 1e-6 || prior <= 1e-6) continue;
    totalRangeWeight += prior;
    for (let a = 0; a < numActions; a++) {
      rangeFreqSums[a] += prior * (solved.rootStrategyMatrix[a * COMBO_COUNT + g] / stratMass);
    }
  }

  // 2. Build 13x13 canonical 169 hand matrix (`matrix169`)
  const matrix169: GtoMatrixCell[] = new Array(169);
  for (let cellIdx = 0; cellIdx < 169; cellIdx++) {
    const handKey = MATRIX_169_KEYS[cellIdx];
    const combos = MATRIX_CELL_COMBOS[cellIdx];
    let unblockedCnt = 0;
    let priorSum = 0;
    let activeWeightSum = 0;
    const freqAcc = new Float64Array(numActions);
    const evAcc = new Float64Array(numActions);

    for (const g of combos) {
      if (boardBlocked[COMBO_C0[g]] || boardBlocked[COMBO_C1[g]]) continue;
      unblockedCnt++;
      const prior = Math.max(0, actorRange[g]);
      priorSum += prior;

      let stratMass = 0;
      for (let a = 0; a < numActions; a++) {
        stratMass += solved.rootStrategyMatrix[a * COMBO_COUNT + g];
      }
      if (stratMass <= 1e-6) continue;

      const w = prior > 1e-5 ? prior : 1e-4;
      activeWeightSum += w;
      for (let a = 0; a < numActions; a++) {
        freqAcc[a] += w * (solved.rootStrategyMatrix[a * COMBO_COUNT + g] / stratMass);
        evAcc[a] += w * solved.rootActionEvMatrix[a * COMBO_COUNT + g];
      }
    }

    if (unblockedCnt === 0 || activeWeightSum <= 1e-9) {
      matrix169[cellIdx] = {
        handKey,
        priorWeight: unblockedCnt > 0 ? priorSum / unblockedCnt : 0,
        frequencies: new Array(numActions).fill(0),
        bestEvChips: 0,
      };
      continue;
    }

    const invW = 1 / activeWeightSum;
    const frequencies: number[] = new Array(numActions);
    let bestEvChips = Number.NEGATIVE_INFINITY;
    for (let a = 0; a < numActions; a++) {
      frequencies[a] = freqAcc[a] * invW;
      const avgEv = evAcc[a] * invW;
      if (avgEv > bestEvChips) bestEvChips = avgEv;
    }

    matrix169[cellIdx] = {
      handKey,
      priorWeight: Math.min(1, priorSum / unblockedCnt),
      frequencies,
      bestEvChips: Number.isFinite(bestEvChips) ? bestEvChips : 0,
    };
  }

  // 3. Build `actions` breakdown & optional `heroEvaluation` (with Pseudo-Harmonic off-tree interpolation!)
  const actions: GtoCoachActionBreakdown[] = new Array(numActions);
  const heroComboIdx = visibleActorCards
    ? comboIndexFromCardCodes(visibleActorCards[0], visibleActorCards[1])
    : -1;

  const heroProbs: number[] = new Array(numActions).fill(0);
  const heroEvs: number[] = new Array(numActions).fill(0);
  if (heroComboIdx >= 0) {
    let pSum = 0;
    for (let a = 0; a < numActions; a++) {
      heroProbs[a] = solved.rootStrategyMatrix[a * COMBO_COUNT + heroComboIdx];
      heroEvs[a] = solved.rootActionEvMatrix[a * COMBO_COUNT + heroComboIdx];
      pSum += heroProbs[a];
    }
    if (pSum > 1e-6) {
      for (let a = 0; a < numActions; a++) heroProbs[a] /= pSum;
    } else if (numActions > 0) {
      heroProbs.fill(1 / numActions);
    }
  }

  for (let a = 0; a < numActions; a++) {
    const spec = solved.actions[a];
    const rangeFreq =
      totalRangeWeight > 1e-9 ? rangeFreqSums[a] / totalRangeWeight : 1 / Math.max(1, numActions);
    actions[a] = {
      kind: spec.kind,
      label: spec.label,
      targetTotalBet: Math.round(streetBetBefore + spec.targetSubgameInv),
      frequency: visibleActorCards ? heroProbs[a] : rangeFreq,
      rangeFrequency: rangeFreq,
      evChips: visibleActorCards ? heroEvs[a] : null,
    };
  }

  let heroEvaluation: GtoHeroCoachEvaluation | null = null;
  if (visibleActorCards && numActions > 0) {
    let bestActionIndex = 0;
    for (let a = 1; a < numActions; a++) {
      const evDiff = heroEvs[a] - heroEvs[bestActionIndex];
      if (
        evDiff > archivedHand.bigBlind * 0.015 ||
        (Math.abs(evDiff) <= archivedHand.bigBlind * 0.015 &&
          heroProbs[a] > heroProbs[bestActionIndex])
      ) {
        bestActionIndex = a;
      }
    }
    const bestEvChips = heroEvs[bestActionIndex];

    const targetSubgameInv = Math.max(0, snap.totalStreetBet - streetBetBefore);
    const evaluatedChosen = evaluateObservedHeroAction({
      actionType: snap.actionType,
      toCallBefore: snap.toCallBefore,
      currentBetBefore: snap.currentBetBefore,
      totalStreetBet: snap.totalStreetBet,
      targetSubgameInv,
      potBase: solved.potBase,
      specs: solved.actions,
      heroProbs,
      heroEvs,
    });

    const evLossChips = Math.max(0, bestEvChips - evaluatedChosen.evChips);
    const evLossBB = evLossChips / Math.max(1, archivedHand.bigBlind);
    heroEvaluation = {
      bestActionIndex,
      bestEvChips,
      chosenActionFrequency: evaluatedChosen.frequency,
      chosenEvChips: evaluatedChosen.evChips,
      evLossChips,
      evLossBB,
      verdict: classifyCoachVerdict(evLossBB, evaluatedChosen.frequency),
    };
  }

  const effStack = Math.min(
    snap.stackBefore + snap.toCallBefore,
    oppStack + snap.toCallBefore,
  );

  return {
    ok: true,
    analysis: {
      handNumber: archivedHand.handNumber,
      seq: snap.seq,
      street,
      boardCards: [...snap.boardCards],
      pot: snap.potBefore,
      toCall: snap.toCallBefore,
      effectiveStack: effStack,
      actorId: actorRec.id,
      actorName: snap.playerName ?? actorRec.name,
      actorPosition: snap.position,
      isInPosition: snap.isInPosition,
      opponentName: snap.headsUpOpponentNameBefore ?? oppRec.name,
      opponentPosition: (snap.headsUpOpponentPositionBefore ?? oppRec.position ?? 'BB') as PositionLabel,
      actorHoleCards: visibleActorCards,
      actorCanonicalHand: visibleActorCards ? getCanonicalHandKey(visibleActorCards) : null,
      chosenAction: snap.actionType,
      chosenTotalStreetBet: snap.totalStreetBet,
      deltaAmount: snap.deltaAmount,
      actions,
      matrix169,
      heroEvaluation,
      solverMeta: {
        iterations: solved.iterations,
        decisionNodes: solved.decisionNodes,
        activeCombos: solved.activeCombos,
        exploitabilityPct: solved.exploitabilityPct,
        elapsedMs: solved.elapsedMs,
        fromCache: solved.fromCache,
      },
    },
  };
}

function evaluateObservedHeroAction(params: {
  actionType: ActionType;
  toCallBefore: number;
  currentBetBefore: number;
  totalStreetBet: number;
  targetSubgameInv: number;
  potBase: number;
  specs: readonly SubgameActionSpec[];
  heroProbs: readonly number[];
  heroEvs: readonly number[];
}): { frequency: number; evChips: number } {
  const {
    actionType,
    toCallBefore,
    currentBetBefore,
    totalStreetBet,
    targetSubgameInv,
    potBase,
    specs,
    heroProbs,
    heroEvs,
  } = params;

  const isCallAllIn =
    actionType === 'allin' && toCallBefore > 0 && totalStreetBet <= currentBetBefore;

  if (actionType === 'fold' || actionType === 'check' || actionType === 'call' || isCallAllIn) {
    const wantKind = isCallAllIn ? 'call' : actionType;
    let idx = specs.findIndex((s) => s.kind === wantKind);
    if (idx < 0 && (wantKind === 'call' || isCallAllIn)) {
      idx = specs.findIndex((s) => s.kind === 'allin' && s.targetSubgameInv <= toCallBefore + 1);
    }
    if (idx >= 0) {
      return { frequency: heroProbs[idx], evChips: heroEvs[idx] };
    }
    return { frequency: 0, evChips: 0 };
  }

  // Aggressive action (`bet`, `raise`, or raise-`allin`): Pseudo-Harmonic interpolation across sizing branches
  const aggIndices: number[] = [];
  for (let i = 0; i < specs.length; i++) {
    const k = specs[i].kind;
    if (k === 'bet' || k === 'raise' || (k === 'allin' && specs[i].targetSubgameInv > toCallBefore + 0.5)) {
      aggIndices.push(i);
    }
  }
  if (aggIndices.length === 0) {
    return { frequency: heroProbs[0] ?? 0, evChips: heroEvs[0] ?? 0 };
  }
  aggIndices.sort((ia, ib) => specs[ia].targetSubgameInv - specs[ib].targetSubgameInv);

  const invPot = 1 / Math.max(1, potBase);
  const xFrac = targetSubgameInv * invPot;
  const first = aggIndices[0];
  const last = aggIndices[aggIndices.length - 1];

  if (aggIndices.length === 1 || xFrac <= specs[first].targetSubgameInv * invPot) {
    return { frequency: heroProbs[first], evChips: heroEvs[first] };
  }
  if (xFrac >= specs[last].targetSubgameInv * invPot) {
    return { frequency: heroProbs[last], evChips: heroEvs[last] };
  }

  let ia = first;
  let ib = last;
  for (let k = 0; k < aggIndices.length - 1; k++) {
    const c0 = aggIndices[k];
    const c1 = aggIndices[k + 1];
    if (
      xFrac >= specs[c0].targetSubgameInv * invPot &&
      xFrac <= specs[c1].targetSubgameInv * invPot
    ) {
      ia = c0;
      ib = c1;
      break;
    }
  }

  const wA = pseudoHarmonicLowerWeight(
    xFrac,
    specs[ia].targetSubgameInv * invPot,
    specs[ib].targetSubgameInv * invPot,
  );
  return {
    frequency: wA * heroProbs[ia] + (1 - wA) * heroProbs[ib],
    evChips: wA * heroEvs[ia] + (1 - wA) * heroEvs[ib],
  };
}
