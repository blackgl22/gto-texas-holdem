import type { CardCode } from '@gto/shared';
import {
  COMBO_C0,
  COMBO_C1,
  COMBO_COUNT,
  buildBoardComboProfile,
  comboIndexFromCardCodes,
} from './rangeTracker.js';
import type { BoardComboProfile } from './rangeTracker.js';

export type RiverActionKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export interface RiverTreeAction {
  kind: RiverActionKind;
  /** Additional chips invested in THIS river subgame by the acting player (total subgame investment after action). */
  targetSubgameInv: number;
  /** Target sizing label for diagnostics (e.g. '33%', '75%', '125%', 'allin'). */
  label: string;
}

interface DecisionNode {
  kind: 'decision';
  nodeId: number;
  /** 0 = root actor, 1 = root opponent */
  player: 0 | 1;
  actions: RiverTreeAction[];
  children: RiverNode[];
}

interface FoldNode {
  kind: 'fold';
  /** Player who folded (0 or 1). */
  folder: 0 | 1;
  /** Payoff magnitude in shifted zero-sum coordinates: potBase/2 + folderInv. */
  payoffMag: number;
}

interface ShowdownNode {
  kind: 'showdown';
  /** Half of the final matched pot: potBase/2 + min(inv0, inv1). */
  halfPot: number;
}

type RiverNode = DecisionNode | FoldNode | ShowdownNode;

export interface RiverDcfrParams {
  holeCards: [CardCode, CardCode];
  boardCards: CardCode[];
  /** Total pot currently in the middle (including any unmatched bet toCall). */
  pot: number;
  /** Chips Hero must put in to call (0 if facing no bet). */
  toCall: number;
  /** Hero's remaining stack. */
  heroStack: number;
  /** Opponent's remaining stack. */
  oppStack: number;
  /** Minimum legal bet/raise increment (typically bigBlind or last full raise delta). */
  minRaiseIncrement: number;
  /** Whether Hero is legally allowed to raise at the root (false if facing non-reopening short all-in). */
  canRaise: boolean;
  /** True if checking at the root immediately closes action to showdown (e.g. IP after OOP checked). */
  isClosingCheck: boolean;
  /** Hero's tracked 1326-combo public range weights. */
  heroRange: Float32Array;
  /** Opponent's tracked 1326-combo public range weights. */
  oppRange: Float32Array;
  /** Optional precomputed 5-card board profile (contains cached riverScore). */
  boardProfile?: BoardComboProfile | null;
  /** Max DCFR iterations (default 160). */
  maxIterations?: number;
  /** Hard time budget in milliseconds (default 120ms). */
  timeBudgetMs?: number;
  /** Max active combos retained in the sorted subgame (default 340). */
  maxActiveCombos?: number;
}

export interface RiverDcfrStrategyOption {
  action: RiverTreeAction;
  probability: number;
}

export interface RiverDcfrResult {
  /** Converged average Nash equilibrium strategy for Hero's exact hand at the root. */
  heroStrategy: RiverDcfrStrategyOption[];
  /** Number of completed DCFR iterations. */
  iterations: number;
  /** Active combo count used in the solver. */
  activeCombos: number;
  /** Number of decision nodes in the constructed river tree. */
  decisionNodes: number;
  /** Elapsed wall-clock time in ms. */
  elapsedMs: number;
  /** Whether the solver hit the time budget before maxIterations. */
  timedOut: boolean;
  /** Internal root node and full average strategies (for exploitability testing). */
  _debug?: {
    exploitabilityChips: () => number;
  };
}

interface ActiveComboSet {
  count: number;
  /** Global 0..1325 combo index for each local index 0..count-1 (sorted ascending by riverScore). */
  globalIdx: Int16Array;
  /** Card 0 (0..51) for each local combo. */
  c0: Uint8Array;
  /** Card 1 (0..51) for each local combo. */
  c1: Uint8Array;
  /** Monotonic 7-card river score for each local combo (non-decreasing). */
  score: Int32Array;
  /** Normalized initial reach weights for player 0 (root actor) and player 1 (root opponent). */
  initReach0: Float64Array;
  initReach1: Float64Array;
  /** Local index of Hero's exact hole cards (-1 only if invalid/blocked). */
  heroLocalIdx: number;
  /** Tie-group boundaries: group g covers [groupStart[g], groupEnd[g]). */
  groupStart: Int32Array;
  groupEnd: Int32Array;
  groupCount: number;
}

/**
 * Selects up to maxActiveCombos unblocked combos sorted ascending by riverScore,
 * always guaranteeing Hero's actual hand is included, and precomputes tie-group boundaries
 * for O(M) exact card-removal showdown evaluation.
 */
function buildActiveComboSet(
  heroCards: [CardCode, CardCode],
  boardProfile: BoardComboProfile,
  heroRange: Float32Array,
  oppRange: Float32Array,
  maxActiveCombos: number,
): ActiveComboSet {
  const heroGlobalIdx = comboIndexFromCardCodes(heroCards[0], heroCards[1]);
  const { tier, riverScore } = boardProfile;

  // Gather all unblocked combos on this 5-card river board
  const candidates: Array<{ gIdx: number; combined: number; score: number }> = [];
  for (let i = 0; i < COMBO_COUNT; i++) {
    if (tier[i] < 0) continue; // blocked by board
    const w0 = heroRange[i] > 0 ? heroRange[i] : 0;
    const w1 = oppRange[i] > 0 ? oppRange[i] : 0;
    const combined = w0 + w1;
    if (combined > 1e-6 || i === heroGlobalIdx) {
      candidates.push({ gIdx: i, combined, score: riverScore[i] });
    }
  }

  // Fallback if ranges were completely empty
  if (candidates.length === 0) {
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (tier[i] < 0) continue;
      candidates.push({ gIdx: i, combined: 1, score: riverScore[i] });
    }
  }

  // Prune to top maxActiveCombos by combined reach mass, preserving Hero's exact combo
  let selected = candidates;
  if (candidates.length > maxActiveCombos) {
    candidates.sort((a, b) => {
      if (a.gIdx === heroGlobalIdx) return -1;
      if (b.gIdx === heroGlobalIdx) return 1;
      return b.combined - a.combined;
    });
    selected = candidates.slice(0, maxActiveCombos);
  }

  // Sort ascending by 7-card riverScore for O(M) showdown sweep
  selected.sort((a, b) => a.score - b.score);

  const count = selected.length;
  const globalIdx = new Int16Array(count);
  const c0 = new Uint8Array(count);
  const c1 = new Uint8Array(count);
  const score = new Int32Array(count);
  const initReach0 = new Float64Array(count);
  const initReach1 = new Float64Array(count);

  let heroLocalIdx = -1;
  let sum0 = 0;
  let sum1 = 0;

  for (let i = 0; i < count; i++) {
    const g = selected[i].gIdx;
    globalIdx[i] = g;
    c0[i] = COMBO_C0[g];
    c1[i] = COMBO_C1[g];
    score[i] = selected[i].score;
    if (g === heroGlobalIdx) heroLocalIdx = i;

    const w0 = heroRange[g] > 0 ? heroRange[g] : 0;
    const w1 = oppRange[g] > 0 ? oppRange[g] : 0;
    initReach0[i] = w0;
    initReach1[i] = w1;
    sum0 += w0;
    sum1 += w1;
  }

  // Ensure Hero's hand always has positive reach so its strategy receives valid regret updates
  if (heroLocalIdx >= 0 && initReach0[heroLocalIdx] <= 1e-9) {
    initReach0[heroLocalIdx] = sum0 > 0 ? (sum0 / count) * 0.25 : 1;
    sum0 += initReach0[heroLocalIdx];
  }

  // Normalize initial reaches to sum to 1.0 (fallback to uniform if zero)
  if (sum0 > 1e-9) {
    const inv0 = 1 / sum0;
    for (let i = 0; i < count; i++) initReach0[i] *= inv0;
  } else {
    const u = 1 / Math.max(1, count);
    initReach0.fill(u);
  }

  if (sum1 > 1e-9) {
    const inv1 = 1 / sum1;
    for (let i = 0; i < count; i++) initReach1[i] *= inv1;
  } else {
    const u = 1 / Math.max(1, count);
    initReach1.fill(u);
  }

  // Precompute tie groups [groupStart[g], groupEnd[g])
  const groupStartTmp: number[] = [];
  const groupEndTmp: number[] = [];
  let idx = 0;
  while (idx < count) {
    const s = score[idx];
    const start = idx;
    while (idx < count && score[idx] === s) idx++;
    groupStartTmp.push(start);
    groupEndTmp.push(idx);
  }

  return {
    count,
    globalIdx,
    c0,
    c1,
    score,
    initReach0,
    initReach1,
    heroLocalIdx,
    groupStart: Int32Array.from(groupStartTmp),
    groupEnd: Int32Array.from(groupEndTmp),
    groupCount: groupStartTmp.length,
  };
}

/**
 * Builds a compact, balanced heads-up river betting tree rooted at the current decision.
 * Uses symmetric potBase = pot - toCall with inv0 = 0, inv1 = toCall so all payoffs are exact zero-sum.
 */
function buildRiverGameTree(params: {
  potBase: number;
  toCall: number;
  maxInv0: number;
  maxInv1: number;
  minRaiseIncrement: number;
  canRaiseAtRoot: boolean;
  isClosingCheck: boolean;
}): { root: DecisionNode; decisionNodeCount: number } {
  const { potBase, toCall, maxInv0, maxInv1, minRaiseIncrement, canRaiseAtRoot, isClosingCheck } =
    params;
  const maxEffInv = Math.min(maxInv0, maxInv1);
  const MAX_RAISE_DEPTH = 2; // Supports Bet -> Raise -> 3-Bet/Jam

  let nextNodeId = 0;

  function buildNode(
    player: 0 | 1,
    inv0: number,
    inv1: number,
    lastFullInc: number,
    raiseDepth: number,
    checkCloses: boolean,
    allowRaise: boolean,
  ): RiverNode {
    const myInv = player === 0 ? inv0 : inv1;
    const oppInv = player === 0 ? inv1 : inv0;
    const myMaxInv = player === 0 ? maxInv0 : maxInv1;
    const oppMaxInv = player === 0 ? maxInv1 : maxInv0;
    const effCap = Math.min(myMaxInv, oppMaxInv);
    const toMatch = Math.max(0, oppInv - myInv);
    const currentPot = potBase + inv0 + inv1;
    const opp: 0 | 1 = player === 0 ? 1 : 0;

    const actions: RiverTreeAction[] = [];
    const children: RiverNode[] = [];

    if (toMatch === 0) {
      // Facing no bet: Check + discrete Bet sizes
      actions.push({ kind: 'check', targetSubgameInv: myInv, label: 'check' });
      if (checkCloses || effCap <= myInv) {
        children.push({
          kind: 'showdown',
          halfPot: potBase * 0.5 + Math.min(inv0, inv1),
        });
      } else {
        children.push(
          buildNode(opp, inv0, inv1, minRaiseIncrement, raiseDepth, true, true),
        );
      }

      const remainingEff = effCap - myInv;
      if (remainingEff > 0) {
        const minBet = Math.min(remainingEff, Math.max(1, minRaiseIncrement));
        const rawFracs = [0.33, 0.75, 1.25];
        const betTargets: Array<{ target: number; label: string; isAllIn: boolean }> = [];

        for (const frac of rawFracs) {
          const rawAmt = Math.round(currentPot * frac);
          const clamped = Math.max(minBet, Math.min(remainingEff, rawAmt));
          // Snap near-all-in commitments (leaving < 18% of remaining effective stack) directly to All-In
          const isAllIn = clamped >= remainingEff * 0.82;
          const finalTarget = myInv + (isAllIn ? remainingEff : clamped);
          const label = isAllIn ? 'allin' : `${Math.round(frac * 100)}%`;

          if (
            !betTargets.some(
              (b) => Math.abs(b.target - finalTarget) <= Math.max(minBet * 0.35, currentPot * 0.12),
            )
          ) {
            betTargets.push({ target: finalTarget, label, isAllIn });
          }
        }

        // Always include All-In when SPR <= 2.5 and not already present
        if (
          remainingEff <= currentPot * 2.5 &&
          !betTargets.some((b) => b.isAllIn)
        ) {
          betTargets.push({ target: myInv + remainingEff, label: 'allin', isAllIn: true });
        }

        betTargets.sort((a, b) => a.target - b.target);

        for (const b of betTargets) {
          const nextInv0 = player === 0 ? b.target : inv0;
          const nextInv1 = player === 1 ? b.target : inv1;
          const inc = Math.max(lastFullInc, b.target - myInv);
          actions.push({
            kind: b.isAllIn ? 'allin' : 'bet',
            targetSubgameInv: b.target,
            label: b.label,
          });
          children.push(
            buildNode(opp, nextInv0, nextInv1, inc, 0, true, !b.isAllIn),
          );
        }
      }
    } else {
      // Facing a bet/raise: Fold, Call, and optional Raise/All-In
      actions.push({ kind: 'fold', targetSubgameInv: myInv, label: 'fold' });
      children.push({
        kind: 'fold',
        folder: player,
        payoffMag: potBase * 0.5 + myInv,
      });

      const callTarget = Math.min(myMaxInv, oppInv);
      const nextCallInv0 = player === 0 ? callTarget : inv0;
      const nextCallInv1 = player === 1 ? callTarget : inv1;
      actions.push({
        kind: callTarget >= myMaxInv && callTarget < oppInv ? 'allin' : 'call',
        targetSubgameInv: callTarget,
        label: 'call',
      });
      children.push({
        kind: 'showdown',
        halfPot: potBase * 0.5 + Math.min(nextCallInv0, nextCallInv1),
      });

      // Raises allowed if stack exceeds oppInv, opponent has chips behind, and within raise depth
      const minRaiseTo = oppInv + Math.max(1, lastFullInc);
      if (allowRaise && raiseDepth < MAX_RAISE_DEPTH && effCap > oppInv) {
        const raiseTargets: Array<{ target: number; label: string; isAllIn: boolean }> = [];

        if (effCap <= minRaiseTo * 1.15 || raiseDepth >= MAX_RAISE_DEPTH - 1) {
          // Only a jam raise makes sense here
          raiseTargets.push({ target: effCap, label: 'allin', isAllIn: true });
        } else {
          // Standard ~0.75 pot raise (or ~2.75x bet) + All-In option when reasonable SPR
          const potAfterCall = currentPot + toMatch;
          const stdRaise = Math.round(Math.max(minRaiseTo, oppInv + potAfterCall * 0.75));
          const isStdAllIn = stdRaise >= effCap * 0.82;
          const finalStd = isStdAllIn ? effCap : Math.min(effCap, stdRaise);
          raiseTargets.push({
            target: finalStd,
            label: isStdAllIn ? 'allin' : 'raise_75%',
            isAllIn: isStdAllIn,
          });

          if (!isStdAllIn && effCap <= currentPot * 3.0 && effCap > finalStd * 1.35) {
            raiseTargets.push({ target: effCap, label: 'allin', isAllIn: true });
          }
        }

        for (const r of raiseTargets) {
          const nextInv0 = player === 0 ? r.target : inv0;
          const nextInv1 = player === 1 ? r.target : inv1;
          const raiseDelta = r.target - oppInv;
          const nextInc = Math.max(lastFullInc, raiseDelta);
          actions.push({
            kind: r.isAllIn ? 'allin' : 'raise',
            targetSubgameInv: r.target,
            label: r.label,
          });
          children.push(
            buildNode(opp, nextInv0, nextInv1, nextInc, raiseDepth + 1, true, !r.isAllIn),
          );
        }
      }
    }

    return {
      kind: 'decision',
      nodeId: nextNodeId++,
      player,
      actions,
      children,
    };
  }

  // Note: If maxEffInv === 0 (e.g. facing an all-in with 0 stack), tree still builds Fold/Call safely
  void maxEffInv;
  const root = buildNode(
    0,
    0,
    toCall,
    Math.max(1, minRaiseIncrement),
    0,
    isClosingCheck,
    canRaiseAtRoot,
  ) as DecisionNode;

  return { root, decisionNodeCount: nextNodeId };
}

/**
 * O(M) exact card-removal evaluation of Fold terminal node EV for `traverser`.
 */
function evalFoldNode(
  node: FoldNode,
  traverser: 0 | 1,
  oppReach: Float64Array,
  combos: ActiveComboSet,
  cardBuf: Float64Array,
  outEv: Float64Array,
): void {
  const { count, c0, c1 } = combos;
  cardBuf.fill(0);

  let totalOpp = 0;
  for (let i = 0; i < count; i++) {
    const r = oppReach[i];
    if (r === 0) continue;
    totalOpp += r;
    cardBuf[c0[i]] += r;
    cardBuf[c1[i]] += r;
  }

  const sign = node.folder === traverser ? -node.payoffMag : node.payoffMag;
  for (let i = 0; i < count; i++) {
    const validOpp = totalOpp - cardBuf[c0[i]] - cardBuf[c1[i]] + oppReach[i];
    outEv[i] = sign * validOpp;
  }
}

/**
 * O(M) exact card-removal evaluation of Showdown terminal node EV for `traverser`.
 * Exploits ascending-score tie groups so inclusion-exclusion needs only a 52-card accumulator
 * for strictly weaker (forward sweep) and strictly stronger (backward sweep) opponent combos.
 */
export function evalShowdownNodeExact(
  halfPot: number,
  oppReach: Float64Array,
  combos: ActiveComboSet,
  cardBuf: Float64Array,
  outEv: Float64Array,
): void {
  const { count, c0, c1, groupStart, groupEnd, groupCount } = combos;

  // 1. Forward sweep: accumulate strictly weaker opponent combos (winReach)
  cardBuf.fill(0);
  let prefixTotal = 0;
  for (let g = 0; g < groupCount; g++) {
    const start = groupStart[g];
    const end = groupEnd[g];

    for (let i = start; i < end; i++) {
      outEv[i] = prefixTotal - cardBuf[c0[i]] - cardBuf[c1[i]];
    }
    for (let i = start; i < end; i++) {
      const r = oppReach[i];
      if (r === 0) continue;
      prefixTotal += r;
      cardBuf[c0[i]] += r;
      cardBuf[c1[i]] += r;
    }
  }

  // 2. Backward sweep: subtract strictly stronger opponent combos (loseReach) and scale by halfPot
  cardBuf.fill(0);
  let suffixTotal = 0;
  for (let g = groupCount - 1; g >= 0; g--) {
    const start = groupStart[g];
    const end = groupEnd[g];

    for (let i = start; i < end; i++) {
      const loseReach = suffixTotal - cardBuf[c0[i]] - cardBuf[c1[i]];
      outEv[i] = halfPot * (outEv[i] - loseReach);
    }
    for (let i = start; i < end; i++) {
      const r = oppReach[i];
      if (r === 0) continue;
      suffixTotal += r;
      cardBuf[c0[i]] += r;
      cardBuf[c1[i]] += r;
    }
  }
}

/**
 * Solves a heads-up river subgame in real time using Alternating Discounted CFR (DCFR: alpha=1.5, beta=0, gamma=2).
 */
export function solveRiverDcfr(params: RiverDcfrParams): RiverDcfrResult {
  const start = performance.now();
  const maxIterations = params.maxIterations ?? 160;
  const timeBudgetMs = params.timeBudgetMs ?? 120;
  const maxActiveCombos = params.maxActiveCombos ?? 340;

  const boardProfile =
    params.boardProfile && params.boardProfile.boardLen === 5
      ? params.boardProfile
      : buildBoardComboProfile(params.boardCards);

  const combos = buildActiveComboSet(
    params.holeCards,
    boardProfile,
    params.heroRange,
    params.oppRange,
    maxActiveCombos,
  );
  const M = combos.count;

  const potBase = Math.max(1, params.pot - params.toCall);
  const { root, decisionNodeCount } = buildRiverGameTree({
    potBase,
    toCall: params.toCall,
    maxInv0: Math.max(0, params.heroStack),
    maxInv1: Math.max(0, params.oppStack + params.toCall),
    minRaiseIncrement: Math.max(1, params.minRaiseIncrement),
    canRaiseAtRoot: params.canRaise,
    isClosingCheck: params.isClosingCheck,
  });

  // Allocate flat per-node Regret & StrategySum tables: [nodeId] -> Float64Array(numActions * M)
  const regretTables: Float64Array[] = new Array(decisionNodeCount);
  const stratSumTables: Float64Array[] = new Array(decisionNodeCount);
  const actionCounts = new Uint8Array(decisionNodeCount);

  function initTables(node: RiverNode): void {
    if (node.kind !== 'decision') return;
    const A = node.actions.length;
    actionCounts[node.nodeId] = A;
    regretTables[node.nodeId] = new Float64Array(A * M);
    stratSumTables[node.nodeId] = new Float64Array(A * M);
    for (const child of node.children) initTables(child);
  }
  initTables(root);

  // Scratch buffers reused across recursive traversal (depth <= 8)
  const cardBuf = new Float64Array(52);
  const MAX_DEPTH = 12;
  const reachScratch: Float64Array[] = Array.from({ length: MAX_DEPTH }, () => new Float64Array(M));
  const evScratch: Float64Array[] = Array.from({ length: MAX_DEPTH }, () => new Float64Array(M));
  const childEvScratch: Float64Array[][] = Array.from({ length: MAX_DEPTH }, () =>
    Array.from({ length: 6 }, () => new Float64Array(M)),
  );
  const stratScratch: Float64Array[] = Array.from(
    { length: MAX_DEPTH },
    () => new Float64Array(6 * M),
  );

  function computeCurrentStrategy(nodeId: number, A: number, outStrat: Float64Array): void {
    const regrets = regretTables[nodeId];
    const invA = 1 / A;
    for (let i = 0; i < M; i++) {
      let posSum = 0;
      for (let a = 0; a < A; a++) {
        const r = regrets[a * M + i];
        if (r > 0) posSum += r;
      }
      if (posSum > 0) {
        const inv = 1 / posSum;
        for (let a = 0; a < A; a++) {
          const r = regrets[a * M + i];
          outStrat[a * M + i] = r > 0 ? r * inv : 0;
        }
      } else {
        for (let a = 0; a < A; a++) {
          outStrat[a * M + i] = invA;
        }
      }
    }
  }

  function cfrTraverse(
    node: RiverNode,
    traverser: 0 | 1,
    reach0: Float64Array,
    reach1: Float64Array,
    depth: number,
    posDiscount: number,
    negDiscount: number,
    stratWeight: number,
    outEv: Float64Array,
  ): void {
    const oppReach = traverser === 0 ? reach1 : reach0;

    if (node.kind === 'fold') {
      evalFoldNode(node, traverser, oppReach, combos, cardBuf, outEv);
      return;
    }
    if (node.kind === 'showdown') {
      evalShowdownNodeExact(node.halfPot, oppReach, combos, cardBuf, outEv);
      return;
    }

    const A = node.actions.length;
    const strat = stratScratch[depth];
    computeCurrentStrategy(node.nodeId, A, strat);

    if (node.player === traverser) {
      const selfReach = traverser === 0 ? reach0 : reach1;
      const childEvs = childEvScratch[depth];
      const nextSelfReach = reachScratch[depth];

      for (let a = 0; a < A; a++) {
        const base = a * M;
        for (let i = 0; i < M; i++) {
          nextSelfReach[i] = selfReach[i] * strat[base + i];
        }
        if (traverser === 0) {
          cfrTraverse(
            node.children[a],
            traverser,
            nextSelfReach,
            reach1,
            depth + 1,
            posDiscount,
            negDiscount,
            stratWeight,
            childEvs[a],
          );
        } else {
          cfrTraverse(
            node.children[a],
            traverser,
            reach0,
            nextSelfReach,
            depth + 1,
            posDiscount,
            negDiscount,
            stratWeight,
            childEvs[a],
          );
        }
      }

      // Compute node EV, apply DCFR discounted regret update & weighted average strategy accumulation
      const regrets = regretTables[node.nodeId];
      const stratSums = stratSumTables[node.nodeId];

      for (let i = 0; i < M; i++) {
        let nodeVal = 0;
        for (let a = 0; a < A; a++) {
          nodeVal += strat[a * M + i] * childEvs[a][i];
        }
        outEv[i] = nodeVal;

        const wSelf = selfReach[i] * stratWeight;
        for (let a = 0; a < A; a++) {
          const idx = a * M + i;
          const prevReg = regrets[idx];
          const discounted = prevReg > 0 ? prevReg * posDiscount : prevReg * negDiscount;
          regrets[idx] = discounted + (childEvs[a][i] - nodeVal);
          stratSums[idx] += wSelf * strat[idx];
        }
      }
    } else {
      // Opponent's node: propagate opponent's reach through each action and sum EVs
      const nextOppReach = reachScratch[depth];
      const tmpEv = evScratch[depth];
      outEv.fill(0);

      for (let a = 0; a < A; a++) {
        const base = a * M;
        for (let i = 0; i < M; i++) {
          nextOppReach[i] = oppReach[i] * strat[base + i];
        }
        if (traverser === 0) {
          cfrTraverse(
            node.children[a],
            traverser,
            reach0,
            nextOppReach,
            depth + 1,
            posDiscount,
            negDiscount,
            stratWeight,
            tmpEv,
          );
        } else {
          cfrTraverse(
            node.children[a],
            traverser,
            nextOppReach,
            reach1,
            depth + 1,
            posDiscount,
            negDiscount,
            stratWeight,
            tmpEv,
          );
        }
        for (let i = 0; i < M; i++) {
          outEv[i] += tmpEv[i];
        }
      }
    }
  }

  // Alternating DCFR loop (Brown & Sandholm 2019: alpha=1.5, beta=0, gamma=2)
  const rootEvOut = new Float64Array(M);
  let completedIters = 0;
  let timedOut = false;

  for (let t = 1; t <= maxIterations; t++) {
    if ((t & 7) === 0 && performance.now() - start >= timeBudgetMs) {
      timedOut = true;
      break;
    }

    const tPow15 = t * Math.sqrt(t);
    const posDiscount = tPow15 / (tPow15 + 1);
    const negDiscount = 0.5; // t^0 / (t^0 + 1) = 0.5 (beta = 0)
    const stratWeight = t * t; // gamma = 2

    // Alternating updates: Player 0 then Player 1
    cfrTraverse(
      root,
      0,
      combos.initReach0,
      combos.initReach1,
      0,
      posDiscount,
      negDiscount,
      stratWeight,
      rootEvOut,
    );
    cfrTraverse(
      root,
      1,
      combos.initReach0,
      combos.initReach1,
      0,
      posDiscount,
      negDiscount,
      stratWeight,
      rootEvOut,
    );

    completedIters = t;
  }

  // Extract normalized average Nash strategy for Hero's exact hand at the root
  const rootA = root.actions.length;
  const rootStratSums = stratSumTables[root.nodeId];
  const heroIdx = combos.heroLocalIdx >= 0 ? combos.heroLocalIdx : 0;

  let probSum = 0;
  const rawProbs = new Float64Array(rootA);
  for (let a = 0; a < rootA; a++) {
    const val = rootStratSums[a * M + heroIdx];
    rawProbs[a] = val > 0 ? val : 0;
    probSum += rawProbs[a];
  }

  const heroStrategy: RiverDcfrStrategyOption[] = [];
  if (probSum > 1e-12) {
    for (let a = 0; a < rootA; a++) {
      heroStrategy.push({
        action: root.actions[a],
        probability: rawProbs[a] / probSum,
      });
    }
  } else {
    // Fallback to current regret-matched strategy if average sum is 0
    const curStrat = new Float64Array(rootA * M);
    computeCurrentStrategy(root.nodeId, rootA, curStrat);
    for (let a = 0; a < rootA; a++) {
      heroStrategy.push({
        action: root.actions[a],
        probability: curStrat[a * M + heroIdx],
      });
    }
  }

  // Helper for unit tests to measure exact Nash exploitability in chips
  const computeExploitabilityChips = (): number => {
    const avgStrats: Float64Array[] = new Array(decisionNodeCount);
    for (let nid = 0; nid < decisionNodeCount; nid++) {
      const A = actionCounts[nid];
      const sums = stratSumTables[nid];
      const avg = new Float64Array(A * M);
      const invA = 1 / A;
      for (let i = 0; i < M; i++) {
        let s = 0;
        for (let a = 0; a < A; a++) s += sums[a * M + i];
        if (s > 1e-12) {
          const inv = 1 / s;
          for (let a = 0; a < A; a++) avg[a * M + i] = sums[a * M + i] * inv;
        } else {
          for (let a = 0; a < A; a++) avg[a * M + i] = invA;
        }
      }
      avgStrats[nid] = avg;
    }

    function bestResponseEv(
      node: RiverNode,
      brPlayer: 0 | 1,
      oppReach: Float64Array,
      outEv: Float64Array,
    ): void {
      if (node.kind === 'fold') {
        evalFoldNode(node, brPlayer, oppReach, combos, cardBuf, outEv);
        return;
      }
      if (node.kind === 'showdown') {
        evalShowdownNodeExact(node.halfPot, oppReach, combos, cardBuf, outEv);
        return;
      }
      const A = node.actions.length;
      if (node.player === brPlayer) {
        const cEv = new Float64Array(M);
        bestResponseEv(node.children[0], brPlayer, oppReach, outEv);
        for (let a = 1; a < A; a++) {
          bestResponseEv(node.children[a], brPlayer, oppReach, cEv);
          for (let i = 0; i < M; i++) {
            if (cEv[i] > outEv[i]) outEv[i] = cEv[i];
          }
        }
      } else {
        const oppAvg = avgStrats[node.nodeId];
        const nextOpp = new Float64Array(M);
        const cEv = new Float64Array(M);
        outEv.fill(0);
        for (let a = 0; a < A; a++) {
          const base = a * M;
          for (let i = 0; i < M; i++) nextOpp[i] = oppReach[i] * oppAvg[base + i];
          bestResponseEv(node.children[a], brPlayer, nextOpp, cEv);
          for (let i = 0; i < M; i++) outEv[i] += cEv[i];
        }
      }
    }

    // Total valid reach pair mass for proper normalization (excluding colliding card pairs)
    let validPairMass = 0;
    cardBuf.fill(0);
    let sum1 = 0;
    for (let i = 0; i < M; i++) {
      const r = combos.initReach1[i];
      sum1 += r;
      cardBuf[combos.c0[i]] += r;
      cardBuf[combos.c1[i]] += r;
    }
    for (let i = 0; i < M; i++) {
      const valid1 = sum1 - cardBuf[combos.c0[i]] - cardBuf[combos.c1[i]] + combos.initReach1[i];
      validPairMass += combos.initReach0[i] * valid1;
    }
    if (validPairMass <= 1e-12) return 0;

    const br0 = new Float64Array(M);
    const br1 = new Float64Array(M);
    bestResponseEv(root, 0, combos.initReach1, br0);
    bestResponseEv(root, 1, combos.initReach0, br1);

    let totalBr0 = 0;
    let totalBr1 = 0;
    for (let i = 0; i < M; i++) {
      totalBr0 += combos.initReach0[i] * br0[i];
      totalBr1 += combos.initReach1[i] * br1[i];
    }

    // In a zero-sum game, Nash exploitability = (BR_0 + BR_1) / (2 * validPairMass)
    return Math.max(0, (totalBr0 + totalBr1) / (2 * validPairMass));
  };

  return {
    heroStrategy,
    iterations: completedIters,
    activeCombos: M,
    decisionNodes: decisionNodeCount,
    elapsedMs: performance.now() - start,
    timedOut,
    _debug: {
      exploitabilityChips: computeExploitabilityChips,
    },
  };
}

/**
 * Samples a concrete root action from the solved Nash mixed strategy distribution.
 */
export function sampleRiverDcfrAction(
  strategy: RiverDcfrStrategyOption[],
  roll = Math.random(),
): RiverTreeAction {
  let cumulative = 0;
  for (let i = 0; i < strategy.length; i++) {
    cumulative += strategy[i].probability;
    if (roll <= cumulative) {
      return strategy[i].action;
    }
  }
  return strategy[strategy.length - 1].action;
}
