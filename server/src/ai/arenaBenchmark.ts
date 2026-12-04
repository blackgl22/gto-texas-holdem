import { performance } from 'node:perf_hooks';
import type { CardCode, RoomConfig, StackDepth, TableSize } from '@gto/shared';
import { Deck } from '../engine/deck.js';
import { PokerTableEngine } from '../engine/gameEngine.js';
import { BOT_DIFFICULTY_PROFILES, type BotDifficultyProfile } from './difficultyProfiles.js';
import { chooseBotAction, chooseBotActionAsync } from './gtoBot.js';
import { HandRangeTracker } from './rangeTracker.js';

const CANONICAL_52_DECK: readonly CardCode[] = (() => {
  const suits = ['s', 'h', 'd', 'c'] as const;
  const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'] as const;
  const cards: CardCode[] = [];
  for (const s of suits) {
    for (const r of ranks) {
      cards.push(`${r}${s}`);
    }
  }
  return cards;
})();

/**
 * Generates a deterministic 52-card permutation from `seed` via SplitMix32 Fisher-Yates.
 */
export function createDeterministicDeckCards(seed: number): CardCode[] {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };

  const arr = [...CANONICAL_52_DECK];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = nextU32() % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export interface ArenaAgentSpec {
  name: string;
  profile: BotDifficultyProfile;
  /** Whether to invoke full async Worker-Pool multi-street Wasm solving (`true` for Solver Pro / Hard). */
  useAsyncSolver: boolean;
}

/**
 * Builds the Wasm SIMD PDCFR+ `Solver Pro` profile tuned for high-throughput Duplicate Arena benchmarking.
 */
export function buildArenaSolverProAgent(
  overrides: Partial<BotDifficultyProfile> = {},
  name = 'Solver-Pro (Wasm PDCFR+)',
): ArenaAgentSpec {
  return {
    name,
    useAsyncSolver: true,
    profile: {
      ...BOT_DIFFICULTY_PROFILES.pro,
      dcfrIterations: 120,
      dcfrTimeBudgetMs: 120,
      dcfrMaxActiveCombos: 480,
      turnMaxIterations: 84,
      turnBaseTimeBudgetMs: 700,
      turnMaxTimeBudgetMs: 1600,
      turnMaxActiveCombos: 300,
      flopMaxIterations: 64,
      flopBaseTimeBudgetMs: 950,
      flopMaxTimeBudgetMs: 2200,
      flopMaxActiveCombos: 240,
      ...overrides,
    },
  };
}

/**
 * Builds the pre-Wasm `Legacy Heuristic Pro` baseline agent (identical preflop & L1 Range Tracker,
 * but uses heuristic Monte-Carlo/MDF/Blocker `postflopEngine.ts` with all CFR solvers disabled).
 */
export function buildLegacyHeuristicProAgent(
  name = 'Legacy-Pro (Heuristic MC)',
): ArenaAgentSpec {
  return {
    name,
    useAsyncSolver: false,
    profile: {
      ...BOT_DIFFICULTY_PROFILES.pro,
      useRiverDcfr: false,
      useRealtimeTurnSolver: false,
      useRealtimeFlopSolver: false,
    },
  };
}

export type DuplicateArenaMode = 'heads_up' | 'six_max';

export interface DuplicateMatchParams {
  agentA: ArenaAgentSpec;
  agentB: ArenaAgentSpec;
  /** Number of mirrored deck pairs (`totalHands = numPairs * 2`). */
  numPairs: number;
  mode?: DuplicateArenaMode;
  stackDepth?: StackDepth;
  bigBlind?: number;
  baseSeed?: number;
  /** Number of independent duplicate pairs evaluated concurrently across the Worker Pool (default 4). */
  concurrency?: number;
}

export interface DuplicateMatchReport {
  agentAName: string;
  agentBName: string;
  mode: DuplicateArenaMode;
  stackDepth: StackDepth;
  numPairs: number;
  totalHands: number;
  /** Net winrate of `agentA` against `agentB` in Big Blinds per 100 hands. */
  bbPer100: number;
  /** Sample standard deviation of duplicate pair gains (scaled to bb/100). */
  stdDevBbPer100: number;
  /** Standard error of `bbPer100` (`stdDev / sqrt(numPairs)`). */
  stdErrorBbPer100: number;
  /** Half-width of the 95% confidence interval (`1.96 * stdErrorBbPer100`). */
  ci95BbPer100: number;
  /** Statistical z-score (`bbPer100 / stdErrorBbPer100`). */
  zScore: number;
  totalDecisions: number;
  solverCallsA: { flop: number; turn: number; river: number };
  illegalActions: number;
  fallbacksUsed: number;
  chipConservationErrors: number;
  elapsedMs: number;
}

interface SingleLegOutcome {
  netBBForA: number;
  decisions: number;
  solverFlopA: number;
  solverTurnA: number;
  solverRiverA: number;
  illegalActions: number;
  fallbacks: number;
  conservationError: boolean;
}

function makeSeededActionRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  };
}

async function playSingleDuplicateLeg(params: {
  deckCards: CardCode[];
  deckSeed: number;
  agentA: ArenaAgentSpec;
  agentB: ArenaAgentSpec;
  aPlaysEvenSeats: boolean;
  mode: DuplicateArenaMode;
  stackDepth: StackDepth;
  bigBlind: number;
}): Promise<SingleLegOutcome> {
  const { deckCards, deckSeed, agentA, agentB, aPlaysEvenSeats, mode, stackDepth, bigBlind } =
    params;
  const seatCount = mode === 'six_max' ? 6 : 2;
  const tableSize: TableSize = 6;

  const config: RoomConfig = {
    tableSize,
    humanCount: 1,
    stackDepth,
    bigBlind: bigBlind as RoomConfig['bigBlind'],
    turnTimerSeconds: 0,
    botDifficulty: 'pro',
  };

  const engine = new PokerTableEngine(config);
  const seatAgent = new Map<string, ArenaAgentSpec>();
  const seatIsA = new Set<string>();
  // Give Team A and Team B strictly isolated public-information Range Trackers (zero cross-talk)
  const trackerA = new HandRangeTracker();
  const trackerB = new HandRangeTracker();

  for (let s = 0; s < seatCount; s++) {
    const isA = (s % 2 === 0) === aPlaysEvenSeats;
    const spec = isA ? agentA : agentB;
    const pid = `p-${s}`;
    engine.addPlayer({
      id: pid,
      seatIndex: s,
      name: `${spec.name}#${s}`,
      isBot: true,
      isHost: s === 0,
    });
    seatAgent.set(pid, spec);
    trackerA.setPlayerDifficulty(pid, spec.profile.difficulty);
    trackerB.setPlayerDifficulty(pid, spec.profile.difficulty);
    if (isA) seatIsA.add(pid);
  }

  const startStacks = new Map<string, number>();
  for (const pl of engine.players) {
    startStacks.set(pl.id, pl.stack);
  }

  const startRes = engine.startNewHand(new Deck([...deckCards]));
  if (!startRes.ok) {
    throw new Error(`Failed to start duplicate leg: ${startRes.errorCode}`);
  }

  let decisions = 0;
  let solverFlopA = 0;
  let solverTurnA = 0;
  let solverRiverA = 0;
  let illegalActions = 0;
  let fallbacks = 0;

  while (engine.handInProgress && engine.actingSeat !== null && decisions < 240) {
    decisions++;
    const actor = engine.getPlayerBySeat(engine.actingSeat)!;
    const spec = seatAgent.get(actor.id)!;
    const isA = seatIsA.has(actor.id);
    // Common Random Numbers (CRN) keyed by `(deckSeed, seatIndex, decisionIdx)` so mirrored seats draw
    // identical random numbers across Leg 1 & Leg 2, cancelling preflop/mixed coinflip variance!
    const stepRng = makeSeededActionRng(
      (deckSeed ^ Math.imul(actor.seatIndex + 1, 0x27d4eb2d) ^ Math.imul(decisions, 0x165667b1)) >>> 0,
    );
    const opts = {
      profileOverride: spec.profile,
      trackerOverride: isA ? trackerA : trackerB,
      rng: stepRng,
    };

    // Disable cross-hand cache collisions on custom range overrides only if needed; LRU hashes ranges cleanly!
    const report = spec.useAsyncSolver
      ? await chooseBotActionAsync(engine, actor.id, opts)
      : chooseBotAction(engine, actor.id, opts);

    if (report.usedFallback) fallbacks++;
    if (isA && report.solverDiagnostics) {
      if (report.solverDiagnostics.street === 'flop') solverFlopA++;
      else if (report.solverDiagnostics.street === 'turn') solverTurnA++;
      else if (report.solverDiagnostics.street === 'river') solverRiverA++;
    }

    const exec = engine.applyAction(actor.id, report.action);
    if (!exec.ok) {
      illegalActions++;
      const legal = engine.getLegalActions(actor.id);
      engine.applyAction(actor.id, { type: legal?.canCheck ? 'check' : 'fold' });
    }
  }

  const cons = engine.verifyChipConservation();
  let netChipsA = 0;
  for (const pl of engine.players) {
    if (seatIsA.has(pl.id)) {
      netChipsA += pl.stack - (startStacks.get(pl.id) ?? 0);
    }
  }

  return {
    netBBForA: netChipsA / bigBlind,
    decisions,
    solverFlopA,
    solverTurnA,
    solverRiverA,
    illegalActions,
    fallbacks,
    conservationError: !cons.conserved,
  };
}

/**
 * Executes an ACPC-style Duplicate Poker match (`numPairs` mirrored decks = `2 * numPairs` hands).
 */
export async function runDuplicateArenaMatch(
  params: DuplicateMatchParams,
): Promise<DuplicateMatchReport> {
  const startMs = performance.now();
  const mode = params.mode ?? 'heads_up';
  const stackDepth = params.stackDepth ?? 100;
  const bigBlind = params.bigBlind ?? 100;
  const baseSeed = params.baseSeed ?? 20261202;
  const numPairs = Math.max(1, params.numPairs);
  const concurrency = Math.max(1, Math.min(6, params.concurrency ?? 4));

  const pairGainsBB = new Float64Array(numPairs);
  let totalDecisions = 0;
  let solverFlopA = 0;
  let solverTurnA = 0;
  let solverRiverA = 0;
  let illegalActions = 0;
  let fallbacksUsed = 0;
  let chipConservationErrors = 0;

  let nextPairIdx = 0;

  const workerLoop = async () => {
    while (true) {
      const idx = nextPairIdx++;
      if (idx >= numPairs) break;

      const deckSeed = (baseSeed + idx * 7919) >>> 0;
      const deckCards = createDeterministicDeckCards(deckSeed);

      const leg1 = await playSingleDuplicateLeg({
        deckCards,
        deckSeed,
        agentA: params.agentA,
        agentB: params.agentB,
        aPlaysEvenSeats: true,
        mode,
        stackDepth,
        bigBlind,
      });

      const leg2 = await playSingleDuplicateLeg({
        deckCards,
        deckSeed,
        agentA: params.agentA,
        agentB: params.agentB,
        aPlaysEvenSeats: false,
        mode,
        stackDepth,
        bigBlind,
      });

      pairGainsBB[idx] = (leg1.netBBForA + leg2.netBBForA) * 0.5;
      totalDecisions += leg1.decisions + leg2.decisions;
      solverFlopA += leg1.solverFlopA + leg2.solverFlopA;
      solverTurnA += leg1.solverTurnA + leg2.solverTurnA;
      solverRiverA += leg1.solverRiverA + leg2.solverRiverA;
      illegalActions += leg1.illegalActions + leg2.illegalActions;
      fallbacksUsed += leg1.fallbacks + leg2.fallbacks;
      if (leg1.conservationError) chipConservationErrors++;
      if (leg2.conservationError) chipConservationErrors++;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

  let sum = 0;
  for (let i = 0; i < numPairs; i++) sum += pairGainsBB[i];
  const meanBB = sum / numPairs;

  let varSum = 0;
  for (let i = 0; i < numPairs; i++) {
    const d = pairGainsBB[i] - meanBB;
    varSum += d * d;
  }
  const sampleVariance = numPairs > 1 ? varSum / (numPairs - 1) : 0;
  const stdDevBB = Math.sqrt(sampleVariance);
  const stdErrorBB = stdDevBB / Math.sqrt(numPairs);

  const bbPer100 = meanBB * 100;
  const stdDevBbPer100 = stdDevBB * 100;
  const stdErrorBbPer100 = stdErrorBB * 100;
  const ci95BbPer100 = 1.96 * stdErrorBbPer100;
  const zScore = stdErrorBbPer100 > 1e-9 ? bbPer100 / stdErrorBbPer100 : 0;

  return {
    agentAName: params.agentA.name,
    agentBName: params.agentB.name,
    mode,
    stackDepth,
    numPairs,
    totalHands: numPairs * 2,
    bbPer100,
    stdDevBbPer100,
    stdErrorBbPer100,
    ci95BbPer100,
    zScore,
    totalDecisions,
    solverCallsA: {
      flop: solverFlopA,
      turn: solverTurnA,
      river: solverRiverA,
    },
    illegalActions,
    fallbacksUsed,
    chipConservationErrors,
    elapsedMs: performance.now() - startMs,
  };
}

export interface ContinuousStressReport {
  handsCompleted: number;
  totalDecisions: number;
  wasmRiverSolves: number;
  illegalActions: number;
  fallbacksUsed: number;
  chipConservationErrors: number;
  heapUsedStartMB: number;
  heapUsedEndMB: number;
  heapDeltaMB: number;
  p50Ms: number;
  p95Ms: number;
  elapsedMs: number;
}

/**
 * Runs a continuous 1,000+ hand multi-table endurance & memory-leak audit across `easy`, `medium`,
 * `hard`, and `pro` tables (`6-max` & `9-max`, `100bb` & `200bb`) with live Wasm River solving.
 */
export function runContinuousEnduranceAudit(totalHands = 1000): ContinuousStressReport {
  const startMs = performance.now();
  const heapStart = process.memoryUsage().heapUsed / (1024 * 1024);

  const scenarios: Array<{
    tableSize: TableSize;
    stackDepth: StackDepth;
    difficulty: 'easy' | 'medium' | 'hard' | 'pro';
  }> = [
    { tableSize: 6, stackDepth: 100, difficulty: 'pro' },
    { tableSize: 6, stackDepth: 200, difficulty: 'pro' },
    { tableSize: 9, stackDepth: 100, difficulty: 'hard' },
    { tableSize: 9, stackDepth: 200, difficulty: 'medium' },
    { tableSize: 6, stackDepth: 100, difficulty: 'easy' },
  ];

  const handsPerScenario = Math.max(1, Math.ceil(totalHands / scenarios.length));
  const latencies: number[] = [];

  let handsCompleted = 0;
  let totalDecisions = 0;
  let wasmRiverSolves = 0;
  let illegalActions = 0;
  let fallbacksUsed = 0;
  let chipConservationErrors = 0;

  let seed = 9001;
  for (const sc of scenarios) {
    const engine = new PokerTableEngine({
      tableSize: sc.tableSize,
      humanCount: 1,
      stackDepth: sc.stackDepth,
      bigBlind: 100,
      turnTimerSeconds: 0,
      botDifficulty: sc.difficulty,
    });

    for (let s = 0; s < sc.tableSize; s++) {
      engine.addPlayer({
        id: `stress-${sc.difficulty}-${s}`,
        seatIndex: s,
        name: `Bot${s}`,
        isBot: true,
        isHost: s === 0,
      });
    }

    for (let h = 0; h < handsPerScenario && handsCompleted < totalHands; h++) {
      seed += 1337;
      const startRes = engine.startNewHand(new Deck(createDeterministicDeckCards(seed)));
      if (!startRes.ok) break;

      let guard = 0;
      while (engine.handInProgress && engine.actingSeat !== null && guard < 240) {
        guard++;
        const actor = engine.getPlayerBySeat(engine.actingSeat)!;
        const rep = chooseBotAction(engine, actor.id);
        latencies.push(rep.computeMs);
        totalDecisions++;
        if (rep.usedFallback) fallbacksUsed++;
        if (rep.solverDiagnostics?.street === 'river') wasmRiverSolves++;

        const exec = engine.applyAction(actor.id, rep.action);
        if (!exec.ok) {
          illegalActions++;
          const legal = engine.getLegalActions(actor.id);
          engine.applyAction(actor.id, { type: legal?.canCheck ? 'check' : 'fold' });
        }
      }

      if (!engine.verifyChipConservation().conserved) {
        chipConservationErrors++;
      }
      handsCompleted++;
    }
  }

  latencies.sort((a, b) => a - b);
  const p50Ms = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95Ms = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  const heapEnd = process.memoryUsage().heapUsed / (1024 * 1024);

  return {
    handsCompleted,
    totalDecisions,
    wasmRiverSolves,
    illegalActions,
    fallbacksUsed,
    chipConservationErrors,
    heapUsedStartMB: heapStart,
    heapUsedEndMB: heapEnd,
    heapDeltaMB: Math.max(0, heapEnd - heapStart),
    p50Ms,
    p95Ms,
    elapsedMs: performance.now() - startMs,
  };
}
