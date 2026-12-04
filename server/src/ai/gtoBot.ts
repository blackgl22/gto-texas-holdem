import type { CardCode, LegalActions, PlayerActionRequest, PositionLabel, Street } from '@gto/shared';
import type { PokerTableEngine } from '../engine/gameEngine.js';
import { getBotDifficultyProfile, type BotDifficultyProfile } from './difficultyProfiles.js';
import { computePostflopDecision } from './postflopEngine.js';
import { getPreflopActionFrequencies, type PreflopActionState } from './preflopRanges.js';
import { getSyncedHandRangeTracker, type HandRangeTracker } from './rangeTracker.js';
import {
  sampleSubgameAction,
  solveSubgameAsync,
  solveSubgameSync,
  type RealtimeSubgameParams,
  type RealtimeSubgameResult,
  type SubgameActionSpec,
} from './realtimeGtoSolver.js';

export interface SolverDecisionDiagnostics {
  street: Street;
  iterations: number;
  decisionNodes: number;
  activeCombos: number;
  elapsedMs: number;
  timedOut: boolean;
  fromCache: boolean;
  chosenEvChips: number;
}

export interface BotDecisionReport {
  action: PlayerActionRequest;
  computeMs: number;
  usedFallback: boolean;
  reason: string;
  solverDiagnostics?: SolverDecisionDiagnostics;
}

export interface BotDecisionOptions {
  /** Optional custom difficulty profile (used by Head-to-Head Duplicate Arena to pit distinct AI configs on one table). */
  profileOverride?: BotDifficultyProfile;
  /** Optional isolated per-agent range tracker so competing Arena agents never share internal state. */
  trackerOverride?: HandRangeTracker;
  /** Optional seeded RNG for Common-Random-Numbers variance reduction in Duplicate Poker benchmarks. */
  rng?: () => number;
}

export interface PreparedAsyncSubgameJob {
  playerId: string;
  actionSeq: number;
  street: 'flop' | 'turn' | 'river';
  streetBetBefore: number;
  bigBlind: number;
  executionNoise: number;
  solverParams: RealtimeSubgameParams;
  options?: BotDecisionOptions;
}

export type PreparedBotTurn =
  | { kind: 'immediate'; report: BotDecisionReport }
  | { kind: 'async_subgame'; job: PreparedAsyncSubgameJob; startMs: number };

function resolveSyncedTracker(
  engine: PokerTableEngine,
  options?: BotDecisionOptions,
): HandRangeTracker {
  if (!options?.trackerOverride) {
    return getSyncedHandRangeTracker(engine);
  }
  const tr = options.trackerOverride;
  for (const snap of engine.currentHandActionLog) {
    // Idempotently sync only unprocessed actions via internal marker on tracker instance
    syncExternalTracker(engine, tr);
    void snap;
    break;
  }
  if (engine.currentHandActionLog.length === 0) {
    syncExternalTracker(engine, tr);
  }
  return tr;
}

const EXTERNAL_SYNC_STATE = new WeakMap<
  HandRangeTracker,
  { handNumber: number; processedActions: number; lastBoardLen: number }
>();

function syncExternalTracker(engine: PokerTableEngine, tracker: HandRangeTracker): void {
  let st = EXTERNAL_SYNC_STATE.get(tracker);
  if (!st || st.handNumber !== engine.handNumber) {
    tracker.resetForHand(engine.players.map((p) => p.id));
    st = { handNumber: engine.handNumber, processedActions: 0, lastBoardLen: 0 };
    EXTERNAL_SYNC_STATE.set(tracker, st);
  }
  const log = engine.currentHandActionLog;
  while (st.processedActions < log.length) {
    tracker.applyActionSnapshot(log[st.processedActions], engine.config, engine.bigBlind);
    st.processedActions++;
  }
  if (engine.communityCards.length > st.lastBoardLen) {
    tracker.applyBoardCards(engine.communityCards);
    st.lastBoardLen = engine.communityCards.length;
  }
}

/**
 * Synchronous GTO bot decision entrypoint (used by deterministic tests, stress suites, & sync callers).
 * Uses in-thread Wasm SIMD PCFR+ on Heads-Up Rivers (`< 20ms`) and fast range-aware decisions elsewhere.
 */
export function chooseBotAction(
  engine: PokerTableEngine,
  playerId: string,
  options?: BotDecisionOptions,
): BotDecisionReport {
  const start = performance.now();
  const legal = engine.getLegalActions(playerId);
  const player = engine.getPlayerById(playerId);

  if (!legal || !player || !player.holeCards) {
    return {
      action: { type: 'fold' },
      computeMs: performance.now() - start,
      usedFallback: true,
      reason: 'missing_state_fallback',
    };
  }

  try {
    let rawAction: PlayerActionRequest;
    let reason: string;
    let solverDiagnostics: SolverDecisionDiagnostics | undefined;

    if (engine.street === 'preflop') {
      const res = decidePreflop(engine, playerId, legal, options);
      rawAction = res.action;
      reason = res.reason;
    } else {
      const res = decidePostflopSync(engine, playerId, legal, options);
      rawAction = res.action;
      reason = res.reason;
      solverDiagnostics = res.solverDiagnostics;
    }

    const sanitized = sanitizeAction(rawAction, legal);
    return {
      action: sanitized,
      computeMs: performance.now() - start,
      usedFallback: false,
      reason,
      solverDiagnostics,
    };
  } catch (err) {
    const safe = safeFallbackAction(engine, legal);
    return {
      action: safe,
      computeMs: performance.now() - start,
      usedFallback: true,
      reason: `exception_fallback:${err instanceof Error ? err.message : 'unknown'}`,
    };
  }
}

/**
 * Full Asynchronous GTO bot decision entrypoint.
 * Dispatches Heads-Up Flop (depth-limited), Turn (exact 2-street), and River subgames to the
 * background Rust->Wasm SIMD Worker Pool with adaptive human-like tanking budgets (`800ms ~ 9s`).
 */
export async function chooseBotActionAsync(
  engine: PokerTableEngine,
  playerId: string,
  options?: BotDecisionOptions,
): Promise<BotDecisionReport> {
  const prepared = prepareBotTurn(engine, playerId, options);
  if (prepared.kind === 'immediate') {
    return prepared.report;
  }

  try {
    const solved = await solveSubgameAsync(prepared.job.solverParams);
    return finalizePreparedSubgameTurn(engine, prepared.job, solved, prepared.startMs);
  } catch {
    return chooseBotAction(engine, playerId, options);
  }
}

/**
 * Phase 1 (lock-held, `< 1ms`): Either computes an immediate fast decision OR extracts an immutable
 * `PreparedAsyncSubgameJob` so the room lock can be released while Worker threads solve the subgame.
 */
export function prepareBotTurn(
  engine: PokerTableEngine,
  playerId: string,
  options?: BotDecisionOptions,
): PreparedBotTurn {
  const startMs = performance.now();
  const legal = engine.getLegalActions(playerId);
  const player = engine.getPlayerById(playerId);

  if (!legal || !player || !player.holeCards) {
    return {
      kind: 'immediate',
      report: {
        action: { type: 'fold' },
        computeMs: performance.now() - startMs,
        usedFallback: true,
        reason: 'missing_state_fallback',
      },
    };
  }

  if (engine.street === 'preflop') {
    return { kind: 'immediate', report: chooseBotAction(engine, playerId, options) };
  }

  const activeOpponents = engine.players.filter((pl) => !pl.hasFolded && pl.id !== player.id);
  const diffProfile =
    options?.profileOverride ?? getBotDifficultyProfile(engine.config.botDifficulty);
  const street = engine.street;

  const shouldUseWasmSubgame =
    activeOpponents.length === 1 &&
    diffProfile.useRangeTracker &&
    ((street === 'river' && engine.communityCards.length === 5 && diffProfile.useRiverDcfr) ||
      (street === 'turn' && engine.communityCards.length === 4 && diffProfile.useRealtimeTurnSolver) ||
      (street === 'flop' && engine.communityCards.length === 3 && diffProfile.useRealtimeFlopSolver));

  if (!shouldUseWasmSubgame) {
    return { kind: 'immediate', report: chooseBotAction(engine, playerId, options) };
  }

  const opp = activeOpponents[0];
  const tracker = resolveSyncedTracker(engine, options);
  const pot = Math.max(engine.bigBlind, engine.getTotalPot());
  const postflopOrder = getPostflopOrderSeats(engine);
  const myOrderIdx = postflopOrder.indexOf(player.seatIndex);
  const oppOrderIdx = postflopOrder.indexOf(opp.seatIndex);
  const isInPosition = myOrderIdx >= 0 && oppOrderIdx >= 0 && myOrderIdx > oppOrderIdx;
  const isClosingCheck =
    legal.callAmount === 0 && (isInPosition || opp.actedThisStreet || opp.isAllIn);

  const budget = computeAdaptiveSubgameBudget(
    street as 'flop' | 'turn' | 'river',
    diffProfile,
    pot,
    legal.callAmount,
    engine.bigBlind,
  );

  const solverParams: RealtimeSubgameParams = {
    holeCards: [player.holeCards[0], player.holeCards[1]],
    boardCards: [...engine.communityCards],
    pot,
    toCall: legal.callAmount,
    heroStack: player.stack,
    oppStack: opp.stack,
    minRaiseIncrement: engine.minRaiseIncrement,
    canRaise: legal.canRaise,
    isClosingCheck,
    heroIsIpPostflop: isInPosition,
    heroRange: new Float32Array(tracker.getRange(player.id)),
    oppRange: new Float32Array(tracker.getRange(opp.id)),
    maxActiveCombos: budget.maxActiveCombos,
    maxIterations: budget.maxIterations,
    minIterations: street === 'flop' ? 24 : 16,
    timeBudgetMs: budget.timeBudgetMs,
    enableIsomorphism: true,
    useCache: true,
  };

  return {
    kind: 'async_subgame',
    startMs,
    job: {
      playerId: player.id,
      actionSeq: engine.currentHandActionLog.length,
      street: street as 'flop' | 'turn' | 'river',
      streetBetBefore: player.streetBet,
      bigBlind: engine.bigBlind,
      executionNoise: diffProfile.dcfrExecutionNoise,
      solverParams,
      options,
    },
  };
}

/**
 * Phase 3 (lock-held, `< 0.5ms`): Records Nash range feedback onto `HandRangeTracker` and converts
 * the solved subgame strategy into a legal `PlayerActionRequest`.
 */
export function finalizePreparedSubgameTurn(
  engine: PokerTableEngine,
  job: PreparedAsyncSubgameJob,
  solved: RealtimeSubgameResult,
  startMs: number,
): BotDecisionReport {
  const legal = engine.getLegalActions(job.playerId);
  const player = engine.getPlayerById(job.playerId);

  if (!legal || !player || !player.holeCards) {
    return {
      action: { type: 'fold' },
      computeMs: performance.now() - startMs,
      usedFallback: true,
      reason: 'missing_state_fallback',
    };
  }

  try {
    // Register solved strategy matrix so `rangeTracker` updates posterior ranges with exact Nash likelihoods!
    const tracker = resolveSyncedTracker(engine, job.options);
    if (engine.currentHandActionLog.length === job.actionSeq) {
      tracker.recordSolvedNodeStrategy(job.actionSeq, {
        playerId: job.playerId,
        streetBetBefore: job.streetBetBefore,
        potBase: solved.potBase,
        actions: solved.actions,
        rootStrategyMatrix: solved.rootStrategyMatrix,
      });
    }

    const chosenSpec = sampleSubgameAction(
      solved.heroStrategy,
      job.executionNoise,
      job.options?.rng ?? Math.random,
      job.solverParams.pot,
    );
    const chosenEntry = solved.heroStrategy.find((h) => h.action === chosenSpec);
    const prefix =
      job.street === 'river'
        ? 'postflop_river_dcfr'
        : job.street === 'turn'
          ? 'postflop_turn_pcfr'
          : 'postflop_flop_pcfr';

    const mapped = mapSubgameSpecToActionRequest(
      chosenSpec,
      player.streetBet,
      player.stack,
      engine.bigBlind,
      legal,
      prefix,
    );

    const sanitized = sanitizeAction(mapped.action, legal);
    return {
      action: sanitized,
      computeMs: performance.now() - startMs,
      usedFallback: false,
      reason: mapped.reason,
      solverDiagnostics: {
        street: job.street,
        iterations: solved.iterations,
        decisionNodes: solved.decisionNodes,
        activeCombos: solved.activeCombos,
        elapsedMs: solved.elapsedMs,
        timedOut: solved.timedOut,
        fromCache: solved.fromCache,
        chosenEvChips: chosenEntry?.evChips ?? 0,
      },
    };
  } catch {
    return chooseBotAction(engine, job.playerId, job.options);
  }
}

/**
 * Scales live solver time budget (`800ms ~ 9,000ms`) organically with pot size (in BBs) and facing pressure,
 * mirroring human tanking cadence while concentrating maximum PCFR+ iterations on high-stakes pots.
 */
function computeAdaptiveSubgameBudget(
  street: 'flop' | 'turn' | 'river',
  profile: BotDifficultyProfile,
  pot: number,
  toCall: number,
  bigBlind: number,
): { timeBudgetMs: number; maxIterations: number; maxActiveCombos: number } {
  if (street === 'river') {
    return {
      timeBudgetMs: profile.dcfrTimeBudgetMs,
      maxIterations: profile.dcfrIterations,
      maxActiveCombos: profile.dcfrMaxActiveCombos,
    };
  }

  const potBB = Math.max(2, pot / Math.max(1, bigBlind));
  const facingFactor = toCall > 0 ? 1.3 : 1.0;
  // Smooth logarithmic pot scaling: ~0.8x in tiny 5bb pots -> ~1.4x in 20bb 3BP -> ~2.2x in 60bb+ big pots
  const potScale = Math.min(2.4, 0.65 + Math.log2(1 + potBB / 6) * 0.48) * facingFactor;

  if (street === 'turn') {
    const rawMs = Math.round(profile.turnBaseTimeBudgetMs * potScale);
    const timeBudgetMs = Math.max(
      Math.min(800, profile.turnMaxTimeBudgetMs),
      Math.min(profile.turnMaxTimeBudgetMs, rawMs),
    );
    return {
      timeBudgetMs,
      maxIterations: profile.turnMaxIterations,
      maxActiveCombos: profile.turnMaxActiveCombos,
    };
  }

  const rawFlopMs = Math.round(profile.flopBaseTimeBudgetMs * potScale);
  const timeBudgetMs = Math.max(
    Math.min(900, profile.flopMaxTimeBudgetMs),
    Math.min(profile.flopMaxTimeBudgetMs, rawFlopMs),
  );
  return {
    timeBudgetMs,
    maxIterations: profile.flopMaxIterations,
    maxActiveCombos: profile.flopMaxActiveCombos,
  };
}

function decidePreflop(
  engine: PokerTableEngine,
  playerId: string,
  legal: LegalActions,
  options?: BotDecisionOptions,
): { action: PlayerActionRequest; reason: string } {
  const p = engine.getPlayerById(playerId)!;
  const position: PositionLabel = p.position ?? 'CO';
  const bb = engine.bigBlind;
  const dealtPlayersCount = engine.players.filter((pl) => pl.holeCards !== null).length;

  let actionState: PreflopActionState = 'unopened';
  if (engine.preflopRaiseCount === 0 && engine.currentBet <= bb) {
    actionState = 'unopened';
  } else if (engine.preflopRaiseCount <= 1) {
    actionState = 'vs_open';
  } else if (engine.preflopRaiseCount === 2) {
    actionState = 'vs_3bet';
  } else {
    actionState = 'vs_4bet';
  }

  const limperCount =
    actionState === 'unopened'
      ? engine.players.filter(
          (pl) =>
            !pl.hasFolded &&
            pl.id !== p.id &&
            pl.seatIndex !== engine.bbSeat &&
            pl.streetBet >= bb,
        ).length
      : 0;

  const maxOppStack = engine.players
    .filter((pl) => !pl.hasFolded && pl.id !== p.id)
    .reduce((m, pl) => Math.max(m, pl.stack + pl.streetBet), 0);
  const effectiveStackBB = Math.min(p.stack + p.streetBet, maxOppStack) / bb;

  const freqs = getPreflopActionFrequencies({
    cards: p.holeCards as [CardCode, CardCode],
    tableSize: engine.config.tableSize,
    stackDepth: engine.config.stackDepth,
    effectiveStackBB,
    position,
    actionState,
    currentBetBB: engine.currentBet / bb,
    limperCount,
    difficulty: engine.config.botDifficulty,
    profileOverride: options?.profileOverride,
    dealtPlayersCount,
  });

  const rng = options?.rng ?? Math.random;
  const roll = rng();

  if (roll < freqs.raise && (legal.canRaise || legal.canBet)) {
    const shouldJam = rng() < freqs.jamWeight;
    if (shouldJam) {
      return { action: { type: 'allin' }, reason: `preflop_${actionState}_jam` };
    }
    const jitter = 0.95 + rng() * 0.1;
    const targetRaw = Math.round((freqs.raiseSizeBB * bb * jitter) / (bb / 2)) * (bb / 2);
    const target = clampBet(targetRaw, legal);
    if (target >= legal.maxRaiseTo) {
      return { action: { type: 'allin' }, reason: `preflop_${actionState}_allin` };
    }
    return {
      action: { type: legal.canBet ? 'bet' : 'raise', amount: target },
      reason: `preflop_${actionState}_raise`,
    };
  }

  if (roll < freqs.raise + freqs.call) {
    if (legal.canCheck) {
      return { action: { type: 'check' }, reason: `preflop_${actionState}_check` };
    }
    return { action: { type: 'call' }, reason: `preflop_${actionState}_call` };
  }

  if (legal.canCheck) {
    return { action: { type: 'check' }, reason: `preflop_${actionState}_free_check` };
  }
  return { action: { type: 'fold' }, reason: `preflop_${actionState}_fold` };
}

function decidePostflopSync(
  engine: PokerTableEngine,
  playerId: string,
  legal: LegalActions,
  options?: BotDecisionOptions,
): {
  action: PlayerActionRequest;
  reason: string;
  solverDiagnostics?: SolverDecisionDiagnostics;
} {
  const p = engine.getPlayerById(playerId)!;
  const activeOpponents = engine.players.filter((pl) => !pl.hasFolded && pl.id !== p.id);
  const pot = Math.max(engine.bigBlind, engine.getTotalPot());

  const postflopOrder = getPostflopOrderSeats(engine);
  const myOrderIdx = postflopOrder.indexOf(p.seatIndex);
  const isInPosition =
    myOrderIdx >= 0 &&
    activeOpponents.every((opp) => postflopOrder.indexOf(opp.seatIndex) < myOrderIdx);

  const wasPreflopAggressor = engine.preflopAggressorId === p.id;
  const diffProfile =
    options?.profileOverride ?? getBotDifficultyProfile(engine.config.botDifficulty);

  const tracker = diffProfile.useRangeTracker ? resolveSyncedTracker(engine, options) : null;
  const activeOppIds = activeOpponents.map((opp) => opp.id);
  const opponentRanges = tracker ? activeOppIds.map((id) => tracker.getRange(id)) : undefined;
  const boardProfile = tracker ? tracker.getBoardProfile(engine.communityCards) : null;

  // L2: Synchronous In-Thread Wasm SIMD PCFR+ Heads-Up River Solver (`< 15ms`)
  if (
    diffProfile.useRiverDcfr &&
    tracker &&
    opponentRanges &&
    engine.street === 'river' &&
    engine.communityCards.length === 5 &&
    activeOpponents.length === 1
  ) {
    const opp = activeOpponents[0];
    const isClosingCheck =
      legal.callAmount === 0 && (isInPosition || opp.actedThisStreet || opp.isAllIn);
    const actionSeq = engine.currentHandActionLog.length;

    const solved = solveSubgameSync({
      holeCards: p.holeCards!,
      boardCards: engine.communityCards,
      pot,
      toCall: legal.callAmount,
      heroStack: p.stack,
      oppStack: opp.stack,
      minRaiseIncrement: engine.minRaiseIncrement,
      canRaise: legal.canRaise,
      isClosingCheck,
      heroIsIpPostflop: isInPosition,
      heroRange: tracker.getRange(p.id),
      oppRange: opponentRanges[0],
      maxActiveCombos: diffProfile.dcfrMaxActiveCombos,
      maxIterations: diffProfile.dcfrIterations,
      timeBudgetMs: diffProfile.dcfrTimeBudgetMs,
      enableIsomorphism: true,
    });

    tracker.recordSolvedNodeStrategy(actionSeq, {
      playerId: p.id,
      streetBetBefore: p.streetBet,
      potBase: solved.potBase,
      actions: solved.actions,
      rootStrategyMatrix: solved.rootStrategyMatrix,
    });

    const chosen = sampleSubgameAction(
      solved.heroStrategy,
      diffProfile.dcfrExecutionNoise,
      options?.rng ?? Math.random,
      pot,
    );
    const chosenEntry = solved.heroStrategy.find((h) => h.action === chosen);
    const mapped = mapSubgameSpecToActionRequest(
      chosen,
      p.streetBet,
      p.stack,
      engine.bigBlind,
      legal,
      'postflop_river_dcfr',
    );
    return {
      ...mapped,
      solverDiagnostics: {
        street: 'river',
        iterations: solved.iterations,
        decisionNodes: solved.decisionNodes,
        activeCombos: solved.activeCombos,
        elapsedMs: solved.elapsedMs,
        timedOut: solved.timedOut,
        fromCache: solved.fromCache,
        chosenEvChips: chosenEntry?.evChips ?? 0,
      },
    };
  }

  const rangeContext = tracker
    ? tracker.summarizeRangeComparison(
        p.id,
        activeOppIds,
        p.holeCards!,
        engine.communityCards,
      )
    : undefined;

  const decision = computePostflopDecision({
    street: engine.street,
    holeCards: p.holeCards!,
    boardCards: engine.communityCards,
    pot,
    toCall: legal.callAmount,
    stack: p.stack,
    activeOpponents: activeOpponents.length,
    isInPosition,
    wasPreflopAggressor,
    canRaise: legal.canRaise,
    opponentRanges,
    rangeContext,
    boardProfile,
    difficultyProfile: diffProfile,
    rng: options?.rng,
  });

  if (decision.intent === 'check') {
    return { action: { type: 'check' }, reason: `postflop_${decision.texture}_check` };
  }
  if (decision.intent === 'fold') {
    if (legal.canCheck) {
      return { action: { type: 'check' }, reason: `postflop_${decision.texture}_free_check` };
    }
    return { action: { type: 'fold' }, reason: `postflop_${decision.texture}_fold` };
  }
  if (decision.intent === 'call') {
    if (legal.canCheck) {
      return { action: { type: 'check' }, reason: `postflop_${decision.texture}_check` };
    }
    return { action: { type: 'call' }, reason: `postflop_${decision.texture}_call` };
  }
  if (decision.intent === 'allin') {
    if (legal.canAllIn) {
      return { action: { type: 'allin' }, reason: `postflop_${decision.texture}_allin` };
    }
    return {
      action: legal.canCheck ? { type: 'check' } : { type: 'call' },
      reason: 'postflop_allin_capped',
    };
  }

  const halfBB = Math.max(1, engine.bigBlind / 2);
  let targetRaw: number;
  if (legal.canBet) {
    targetRaw = Math.round((pot * decision.potFraction) / halfBB) * halfBB;
  } else if (legal.canRaise) {
    const rng = options?.rng ?? Math.random;
    const potRaise = engine.currentBet + (pot + legal.callAmount) * decision.potFraction;
    const multRaise = engine.currentBet * (2.5 + rng() * 0.5);
    targetRaw = Math.round(Math.max(potRaise, multRaise) / halfBB) * halfBB;
  } else {
    return {
      action: legal.canCheck ? { type: 'check' } : { type: 'call' },
      reason: 'postflop_cannot_reopen_call',
    };
  }

  const target = clampBet(targetRaw, legal);
  if (target >= legal.maxRaiseTo || legal.maxRaiseTo - target <= p.stack * 0.15) {
    return { action: { type: 'allin' }, reason: `postflop_${decision.texture}_commit_allin` };
  }

  return {
    action: { type: legal.canBet ? 'bet' : 'raise', amount: target },
    reason: `postflop_${decision.texture}_${decision.intent}`,
  };
}

function mapSubgameSpecToActionRequest(
  chosen: SubgameActionSpec,
  streetBet: number,
  stack: number,
  bigBlind: number,
  legal: LegalActions,
  prefix: string,
): { action: PlayerActionRequest; reason: string } {
  if (chosen.kind === 'fold') {
    if (legal.canCheck) {
      return { action: { type: 'check' }, reason: `${prefix}_free_check` };
    }
    return { action: { type: 'fold' }, reason: `${prefix}_fold` };
  }
  if (chosen.kind === 'check') {
    return { action: { type: 'check' }, reason: `${prefix}_check` };
  }
  if (chosen.kind === 'call') {
    if (legal.canCheck) {
      return { action: { type: 'check' }, reason: `${prefix}_check` };
    }
    return { action: { type: 'call' }, reason: `${prefix}_call` };
  }
  if (chosen.kind === 'allin') {
    if (chosen.targetSubgameInv >= stack * 0.98 && legal.canAllIn) {
      return { action: { type: 'allin' }, reason: `${prefix}_allin` };
    }
    if (!legal.canBet && !legal.canRaise) {
      return {
        action: legal.canCheck ? { type: 'check' } : { type: 'call' },
        reason: `${prefix}_allin_capped`,
      };
    }
    const effTarget = clampBet(streetBet + chosen.targetSubgameInv, legal);
    if (effTarget >= legal.maxRaiseTo || legal.maxRaiseTo - effTarget <= stack * 0.15) {
      return { action: { type: 'allin' }, reason: `${prefix}_allin` };
    }
    return {
      action: { type: legal.canBet ? 'bet' : 'raise', amount: effTarget },
      reason: `${prefix}_eff_allin`,
    };
  }

  if (!legal.canBet && !legal.canRaise) {
    return {
      action: legal.canCheck ? { type: 'check' } : { type: 'call' },
      reason: `${prefix}_cannot_reopen`,
    };
  }
  const halfBB = Math.max(1, bigBlind / 2);
  const rawTarget = Math.round((streetBet + chosen.targetSubgameInv) / halfBB) * halfBB;
  const target = clampBet(rawTarget, legal);
  if (target >= legal.maxRaiseTo || legal.maxRaiseTo - target <= stack * 0.15) {
    return { action: { type: 'allin' }, reason: `${prefix}_commit_allin` };
  }
  return {
    action: { type: legal.canBet ? 'bet' : 'raise', amount: target },
    reason: `${prefix}_${chosen.kind}_${chosen.label}`,
  };
}

function getPostflopOrderSeats(engine: PokerTableEngine): number[] {
  const activeSeats = engine.players
    .filter((p) => !p.hasFolded)
    .map((p) => p.seatIndex)
    .sort((a, b) => a - b);
  if (activeSeats.length === 0) return [];
  let startIdx = activeSeats.findIndex((s) => s > engine.buttonSeat);
  if (startIdx === -1) startIdx = 0;
  return [...activeSeats.slice(startIdx), ...activeSeats.slice(0, startIdx)];
}

function clampBet(raw: number, legal: LegalActions): number {
  const floored = Math.floor(raw);
  return Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, floored));
}

function sanitizeAction(req: PlayerActionRequest, legal: LegalActions): PlayerActionRequest {
  if (req.type === 'check') {
    return legal.canCheck ? { type: 'check' } : { type: 'fold' };
  }
  if (req.type === 'call') {
    if (legal.canCheck) return { type: 'check' };
    return { type: 'call' };
  }
  if (req.type === 'bet') {
    if (!legal.canBet) return legal.canCheck ? { type: 'check' } : { type: 'fold' };
    const amt = clampBet(req.amount ?? legal.minRaiseTo, legal);
    return amt >= legal.maxRaiseTo ? { type: 'allin' } : { type: 'bet', amount: amt };
  }
  if (req.type === 'raise') {
    if (!legal.canRaise) {
      return legal.canCheck ? { type: 'check' } : { type: 'call' };
    }
    const amt = clampBet(req.amount ?? legal.minRaiseTo, legal);
    return amt >= legal.maxRaiseTo ? { type: 'allin' } : { type: 'raise', amount: amt };
  }
  if (req.type === 'allin') {
    if (legal.canAllIn) return { type: 'allin' };
    return legal.canCheck ? { type: 'check' } : { type: 'call' };
  }
  return { type: 'fold' };
}

function safeFallbackAction(engine: PokerTableEngine, legal: LegalActions): PlayerActionRequest {
  if (legal.canCheck) return { type: 'check' };
  const pot = Math.max(1, engine.getTotalPot());
  const potOdds = legal.callAmount / (pot + legal.callAmount);
  return potOdds <= 0.2 ? { type: 'call' } : { type: 'fold' };
}
