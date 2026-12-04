import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { CardCode } from '@gto/shared';
import { cardCodeToIndex } from '../engine/evaluator.js';
import { COMBO_COUNT, comboIndexFromCardCodes } from './rangeTracker.js';

export type SolverActionKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

const ACTION_KIND_BY_CODE: readonly SolverActionKind[] = [
  'fold',
  'check',
  'call',
  'bet',
  'raise',
  'allin',
];

export interface SubgameActionSpec {
  kind: SolverActionKind;
  /** Total chips invested in the current subgame (since root) by Hero after this action. */
  targetSubgameInv: number;
  /** Human-readable sizing diagnostic label (e.g. 'check', '33%', '75%', 'raise', 'allin'). */
  label: string;
}

export interface HeroActionEvaluation {
  action: SubgameActionSpec;
  probability: number;
  /** Expected net chip gain/loss from the root decision point (`EV(root fold) == 0`). */
  evChips: number;
}

export interface RealtimeSubgameParams {
  holeCards: [CardCode, CardCode];
  boardCards: CardCode[];
  pot: number;
  toCall: number;
  heroStack: number;
  oppStack: number;
  minRaiseIncrement: number;
  canRaise: boolean;
  isClosingCheck: boolean;
  /** True if Hero acts LAST (IP) on future postflop streets (`Turn`, `River`). */
  heroIsIpPostflop: boolean;
  heroRange: Float32Array;
  oppRange: Float32Array;
  maxActiveCombos?: number;
  maxIterations?: number;
  minIterations?: number;
  timeBudgetMs?: number;
  enableIsomorphism?: boolean;
  computeExploitability?: boolean;
  useCache?: boolean;
}

export interface RealtimeSubgameResult {
  actions: SubgameActionSpec[];
  /** Hero's exact hole-card strategy & net EVs at the root node. */
  heroStrategy: HeroActionEvaluation[];
  /** Full 1,326-combo Nash strategy matrix `[actionIdx * 1326 + comboIdx]`. */
  rootStrategyMatrix: Float32Array;
  /** Full 1,326-combo net chip EV matrix `[actionIdx * 1326 + comboIdx]`. */
  rootActionEvMatrix: Float32Array;
  decisionNodes: number;
  activeCombos: number;
  iterations: number;
  exploitabilityPct: number;
  potBase: number;
  elapsedMs: number;
  timedOut: boolean;
  fromCache: boolean;
}

interface WasmSolverExports {
  memory: WebAssembly.Memory;
  wasm_init(): void;
  wasm_board_ptr(): number;
  wasm_range0_ptr(): number;
  wasm_range1_ptr(): number;
  wasm_out_action_kinds_ptr(): number;
  wasm_out_action_targets_ptr(): number;
  wasm_out_strategy_ptr(): number;
  wasm_out_action_ev_ptr(): number;
  wasm_out_meta_u32_ptr(): number;
  wasm_out_meta_f32_ptr(): number;
  wasm_eval_cards(
    c0: number,
    c1: number,
    c2: number,
    c3: number,
    c4: number,
    c5: number,
    c6: number,
  ): number;
  wasm_prepare_subgame(
    boardLen: number,
    pot: number,
    toCall: number,
    stack0: number,
    stack1: number,
    minRaiseInc: number,
    canRaiseRoot: number,
    isClosingCheckRoot: number,
    heroIsIpPostflop: number,
    forceIncludeCombo: number,
    maxActiveCombos: number,
    enableIsomorphism: number,
  ): number;
  wasm_step_iterations(batchIters: number): number;
  wasm_finalize_subgame(computeExploitability: number): number;
}

function resolveWasmAssetPath(filename: string): string {
  const candidates = [
    fileURLToPath(new URL(`./wasm/${filename}`, import.meta.url)),
    fileURLToPath(new URL(`../../../../src/ai/wasm/${filename}`, import.meta.url)),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`Unable to locate Wasm solver asset '${filename}' in [${candidates.join(', ')}]`);
}

let syncWasmExports: WasmSolverExports | null = null;
let cachedWasmPath: string | null = null;
let cachedWorkerPath: string | null = null;

function getWasmPath(): string {
  if (!cachedWasmPath) {
    cachedWasmPath = resolveWasmAssetPath('gto_solver_wasm.wasm');
  }
  return cachedWasmPath;
}

function getWorkerPath(): string {
  if (!cachedWorkerPath) {
    cachedWorkerPath = resolveWasmAssetPath('solverWorker.mjs');
  }
  return cachedWorkerPath;
}

function getSyncWasm(): WasmSolverExports {
  if (syncWasmExports) return syncWasmExports;
  const bytes = readFileSync(getWasmPath());
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  syncWasmExports = inst.exports as unknown as WasmSolverExports;
  syncWasmExports.wasm_init();
  return syncWasmExports;
}

/**
 * Evaluates 5, 6, or 7 card indices (`0..51`) via the Rust O(1) bitboard lookup evaluator.
 */
export function evaluateCardsWasm(cardIndices: readonly number[]): number {
  if (cardIndices.length < 5 || cardIndices.length > 7) {
    throw new Error(`evaluateCardsWasm expects 5..7 cards, got ${cardIndices.length}`);
  }
  const ex = getSyncWasm();
  return (
    ex.wasm_eval_cards(
      cardIndices[0],
      cardIndices[1],
      cardIndices[2],
      cardIndices[3],
      cardIndices[4],
      cardIndices.length >= 6 ? cardIndices[5] : -1,
      cardIndices.length >= 7 ? cardIndices[6] : -1,
    ) >>> 0
  );
}

function formatActionLabel(
  kind: SolverActionKind,
  targetInv: number,
  potBase: number,
  toCall: number,
): string {
  if (kind === 'fold' || kind === 'check' || kind === 'call' || kind === 'allin') {
    return kind;
  }
  if (kind === 'bet') {
    const pct = Math.round((targetInv / Math.max(1, potBase)) * 100);
    return `${pct}%`;
  }
  const potAfterCall = potBase + 2 * toCall;
  const raiseOver = Math.max(0, targetInv - toCall);
  const pct = Math.round((raiseOver / Math.max(1, potAfterCall)) * 100);
  return `raise_${pct}%`;
}

function buildResultFromBuffers(params: {
  heroComboIdx: number;
  potBase: number;
  toCall: number;
  actionKinds: Uint8Array;
  actionTargets: Float32Array;
  rootStrategy: Float32Array;
  rootActionEv: Float32Array;
  decisionNodes: number;
  activeCombos: number;
  iterations: number;
  exploitabilityPct: number;
  elapsedMs: number;
  timedOut: boolean;
  fromCache: boolean;
}): RealtimeSubgameResult {
  const numActions = params.actionKinds.length;
  const actions: SubgameActionSpec[] = new Array(numActions);
  const heroStrategy: HeroActionEvaluation[] = new Array(numActions);

  let probSum = 0;
  for (let a = 0; a < numActions; a++) {
    const kind = ACTION_KIND_BY_CODE[params.actionKinds[a]] ?? 'check';
    const targetSubgameInv = params.actionTargets[a];
    const spec: SubgameActionSpec = {
      kind,
      targetSubgameInv,
      label: formatActionLabel(kind, targetSubgameInv, params.potBase, params.toCall),
    };
    actions[a] = spec;

    const p =
      params.heroComboIdx >= 0
        ? params.rootStrategy[a * COMBO_COUNT + params.heroComboIdx]
        : 1 / Math.max(1, numActions);
    const ev =
      params.heroComboIdx >= 0
        ? params.rootActionEv[a * COMBO_COUNT + params.heroComboIdx]
        : 0;
    probSum += p;
    heroStrategy[a] = { action: spec, probability: p, evChips: ev };
  }

  if (numActions > 0) {
    if (probSum > 1e-6) {
      const inv = 1 / probSum;
      for (let a = 0; a < numActions; a++) {
        heroStrategy[a].probability *= inv;
      }
    } else {
      const uni = 1 / numActions;
      for (let a = 0; a < numActions; a++) {
        heroStrategy[a].probability = uni;
      }
    }
  }

  return {
    actions,
    heroStrategy,
    rootStrategyMatrix: params.rootStrategy,
    rootActionEvMatrix: params.rootActionEv,
    decisionNodes: params.decisionNodes,
    activeCombos: params.activeCombos,
    iterations: params.iterations,
    exploitabilityPct: params.exploitabilityPct,
    potBase: params.potBase,
    elapsedMs: params.elapsedMs,
    timedOut: params.timedOut,
    fromCache: params.fromCache,
  };
}

// --- LRU Subgame Solution Cache (shared across Hero combos for the same public tree state!) ---
interface CachedSubgameEntry {
  potBase: number;
  toCall: number;
  actionKinds: Uint8Array;
  actionTargets: Float32Array;
  rootStrategy: Float32Array;
  rootActionEv: Float32Array;
  decisionNodes: number;
  activeCombos: number;
  iterations: number;
  exploitabilityPct: number;
}

const MAX_CACHE_ENTRIES = 96;
const SUBGAME_LRU = new Map<string, CachedSubgameEntry>();

function computeSubgameCacheKey(params: RealtimeSubgameParams, boardIndices: number[]): string {
  const hash = createHash('sha1');
  hash.update(
    `${boardIndices.join(',')}|${Math.round(params.pot)}|${Math.round(params.toCall)}|${Math.round(params.heroStack)}|${Math.round(params.oppStack)}|${Math.round(params.minRaiseIncrement)}|${params.canRaise ? 1 : 0}|${params.isClosingCheck ? 1 : 0}|${params.heroIsIpPostflop ? 1 : 0}|${params.maxActiveCombos ?? 420}`,
  );
  // Quantize ranges to 8-bit buckets so tiny floating-point jitter doesn't miss identical spots
  const q = new Uint8Array(COMBO_COUNT * 2);
  for (let i = 0; i < COMBO_COUNT; i++) {
    q[i] = Math.min(255, Math.max(0, Math.round(params.heroRange[i] * 255)));
    q[COMBO_COUNT + i] = Math.min(255, Math.max(0, Math.round(params.oppRange[i] * 255)));
  }
  hash.update(q);
  return hash.digest('base64');
}

function putSubgameCache(key: string, entry: CachedSubgameEntry): void {
  if (SUBGAME_LRU.has(key)) {
    SUBGAME_LRU.delete(key);
  } else if (SUBGAME_LRU.size >= MAX_CACHE_ENTRIES) {
    const oldest = SUBGAME_LRU.keys().next().value;
    if (oldest !== undefined) SUBGAME_LRU.delete(oldest);
  }
  SUBGAME_LRU.set(key, entry);
}

/**
 * Synchronous in-thread Wasm SIMD PCFR+ solver (ideal for `< 20ms` River solves, sync APIs, & unit tests).
 */
export function solveSubgameSync(params: RealtimeSubgameParams): RealtimeSubgameResult {
  const startMs = performance.now();
  const boardIndices = params.boardCards.map(cardCodeToIndex);
  const heroComboIdx = comboIndexFromCardCodes(params.holeCards[0], params.holeCards[1]);
  const boardLen = boardIndices.length;

  const useCache = params.useCache !== false && !params.computeExploitability;
  const cacheKey = useCache ? computeSubgameCacheKey(params, boardIndices) : '';
  if (useCache) {
    const hit = SUBGAME_LRU.get(cacheKey);
    if (hit) {
      SUBGAME_LRU.delete(cacheKey);
      SUBGAME_LRU.set(cacheKey, hit);
      return buildResultFromBuffers({
        heroComboIdx,
        ...hit,
        elapsedMs: performance.now() - startMs,
        timedOut: false,
        fromCache: true,
      });
    }
  }

  const ex = getSyncWasm();
  const mem = ex.memory;

  new Uint8Array(mem.buffer, ex.wasm_board_ptr(), 5).set(boardIndices.slice(0, 5));
  new Float32Array(mem.buffer, ex.wasm_range0_ptr(), COMBO_COUNT).set(params.heroRange);
  new Float32Array(mem.buffer, ex.wasm_range1_ptr(), COMBO_COUNT).set(params.oppRange);

  const defaultMaxCombos = boardLen === 5 ? 600 : boardLen === 4 ? 420 : 340;
  const defaultMaxIters = boardLen === 5 ? 120 : boardLen === 4 ? 80 : 96;
  const defaultBudgetMs = boardLen === 5 ? 80 : boardLen === 4 ? 600 : 1500;

  const maxActiveCombos = params.maxActiveCombos ?? defaultMaxCombos;
  const maxIterations = Math.max(1, params.maxIterations ?? defaultMaxIters);
  const minIterations = Math.max(1, Math.min(maxIterations, params.minIterations ?? 12));
  const budgetMs = Math.max(5, params.timeBudgetMs ?? defaultBudgetMs);
  const stepBatch = boardLen === 3 ? 12 : boardLen === 4 ? 8 : 24;

  ex.wasm_prepare_subgame(
    boardLen,
    params.pot,
    params.toCall,
    params.heroStack,
    params.oppStack,
    params.minRaiseIncrement,
    params.canRaise ? 1 : 0,
    params.isClosingCheck ? 1 : 0,
    params.heroIsIpPostflop ? 1 : 0,
    heroComboIdx,
    maxActiveCombos,
    params.enableIsomorphism !== false ? 1 : 0,
  );

  let doneIters = 0;
  let timedOut = false;
  while (doneIters < maxIterations) {
    if (doneIters >= minIterations && performance.now() - startMs >= budgetMs) {
      timedOut = true;
      break;
    }
    const batch = Math.min(stepBatch, maxIterations - doneIters);
    doneIters = ex.wasm_step_iterations(batch);
  }

  const numActions = ex.wasm_finalize_subgame(params.computeExploitability ? 1 : 0);

  const buf = ex.memory.buffer;
  const actionKinds = new Uint8Array(
    new Uint8Array(buf, ex.wasm_out_action_kinds_ptr(), numActions),
  );
  const actionTargets = new Float32Array(
    new Float32Array(buf, ex.wasm_out_action_targets_ptr(), numActions),
  );
  const rootStrategy = new Float32Array(
    new Float32Array(buf, ex.wasm_out_strategy_ptr(), numActions * COMBO_COUNT),
  );
  const rootActionEv = new Float32Array(
    new Float32Array(buf, ex.wasm_out_action_ev_ptr(), numActions * COMBO_COUNT),
  );
  const metaU32 = new Uint32Array(buf, ex.wasm_out_meta_u32_ptr(), 4);
  const metaF32 = new Float32Array(buf, ex.wasm_out_meta_f32_ptr(), 2);

  const entry: CachedSubgameEntry = {
    potBase: metaF32[1],
    toCall: params.toCall,
    actionKinds,
    actionTargets,
    rootStrategy,
    rootActionEv,
    decisionNodes: metaU32[1],
    activeCombos: metaU32[2],
    iterations: metaU32[3],
    exploitabilityPct: metaF32[0],
  };

  if (useCache) {
    putSubgameCache(cacheKey, entry);
  }

  return buildResultFromBuffers({
    heroComboIdx,
    ...entry,
    elapsedMs: performance.now() - startMs,
    timedOut,
    fromCache: false,
  });
}

// --- Persistent Bounded Worker Thread Pool for Non-Blocking Live Gameplay (800ms ~ 10s Tanking) ---
interface PooledWorker {
  worker: Worker;
  busy: boolean;
}

interface PendingJob {
  id: number;
  payload: Record<string, unknown>;
  resolve: (raw: CachedSubgameEntry & { elapsedMs: number; timedOut: boolean }) => void;
  reject: (err: Error) => void;
}

class SolverWorkerPool {
  private workers: PooledWorker[] = [];
  private queue: PendingJob[] = [];
  private inFlight = new Map<
    number,
    { job: PendingJob; pw: PooledWorker }
  >();
  private nextJobId = 1;
  private readonly maxWorkers: number;

  constructor() {
    const coreCount = Math.max(2, cpus().length);
    this.maxWorkers = Math.max(2, Math.min(4, coreCount - 1));
  }

  get activeCount(): number {
    return this.inFlight.size + this.queue.length;
  }

  runSolve(
    payload: Record<string, unknown>,
  ): Promise<CachedSubgameEntry & { elapsedMs: number; timedOut: boolean }> {
    return new Promise((resolve, reject) => {
      const job: PendingJob = {
        id: this.nextJobId++,
        payload,
        resolve,
        reject,
      };
      this.queue.push(job);
      this.dispatch();
    });
  }

  private dispatch(): void {
    if (this.queue.length === 0) return;

    let idle = this.workers.find((w) => !w.busy);
    if (!idle && this.workers.length < this.maxWorkers) {
      idle = this.spawnWorker();
    }
    if (!idle) return;

    const job = this.queue.shift()!;
    idle.busy = true;
    idle.worker.ref();
    this.inFlight.set(job.id, { job, pw: idle });
    idle.worker.postMessage({ id: job.id, kind: 'solve', payload: job.payload });
  }

  private spawnWorker(): PooledWorker {
    const worker = new Worker(getWorkerPath(), {
      workerData: { wasmPath: getWasmPath() },
    });
    worker.unref();
    const pw: PooledWorker = { worker, busy: false };

    worker.on('message', (msg: any) => {
      const rec = this.inFlight.get(msg?.id);
      if (!rec) return;
      this.inFlight.delete(msg.id);
      rec.pw.busy = false;
      if (this.queue.length === 0) {
        rec.pw.worker.unref();
      }

      if (msg.ok && msg.result) {
        rec.job.resolve({
          potBase: msg.result.potBase,
          toCall: rec.job.payload.toCall as number,
          actionKinds: msg.result.actionKinds,
          actionTargets: msg.result.actionTargets,
          rootStrategy: msg.result.rootStrategy,
          rootActionEv: msg.result.rootActionEv,
          decisionNodes: msg.result.decisionNodes,
          activeCombos: msg.result.activeCombos,
          iterations: msg.result.iterations,
          exploitabilityPct: msg.result.exploitabilityPct,
          elapsedMs: msg.result.elapsedMs,
          timedOut: msg.result.timedOut,
        });
      } else {
        rec.job.reject(new Error(msg?.error ?? 'Worker solve failed'));
      }
      this.dispatch();
    });

    worker.on('error', (err) => {
      // Remove crashed worker and reject its active job
      this.workers = this.workers.filter((w) => w !== pw);
      for (const [id, rec] of this.inFlight.entries()) {
        if (rec.pw === pw) {
          this.inFlight.delete(id);
          rec.job.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      this.dispatch();
    });

    this.workers.push(pw);
    return pw;
  }
}

let globalWorkerPool: SolverWorkerPool | null = null;

function getWorkerPool(): SolverWorkerPool {
  if (!globalWorkerPool) {
    globalWorkerPool = new SolverWorkerPool();
  }
  return globalWorkerPool;
}

/**
 * Asynchronous off-main-thread Wasm SIMD PCFR+ solver.
 * Releases the Node.js event loop so WebSocket rooms, timers, and heartbeats remain 100% responsive
 * even during deep 1s~8s Turn/Flop tanking windows.
 */
export async function solveSubgameAsync(
  params: RealtimeSubgameParams,
): Promise<RealtimeSubgameResult> {
  const startMs = performance.now();
  const boardIndices = params.boardCards.map(cardCodeToIndex);
  const heroComboIdx = comboIndexFromCardCodes(params.holeCards[0], params.holeCards[1]);
  const boardLen = boardIndices.length;

  const useCache = params.useCache !== false && !params.computeExploitability;
  const cacheKey = useCache ? computeSubgameCacheKey(params, boardIndices) : '';
  if (useCache) {
    const hit = SUBGAME_LRU.get(cacheKey);
    if (hit) {
      SUBGAME_LRU.delete(cacheKey);
      SUBGAME_LRU.set(cacheKey, hit);
      return buildResultFromBuffers({
        heroComboIdx,
        ...hit,
        elapsedMs: performance.now() - startMs,
        timedOut: false,
        fromCache: true,
      });
    }
  }

  // Fast River spots (< 25ms) don't even need cross-thread dispatch unless heavily loaded
  const defaultMaxCombos = boardLen === 5 ? 700 : boardLen === 4 ? 520 : 420;
  const defaultMaxIters = boardLen === 5 ? 160 : boardLen === 4 ? 140 : 168;
  const defaultBudgetMs = boardLen === 5 ? 90 : boardLen === 4 ? 1800 : 3800;

  const pool = getWorkerPool();
  // Dynamically scale down budget if multiple rooms are queued concurrently
  const queueLoadFactor = pool.activeCount >= 3 ? 0.5 : 1.0;
  const effectiveBudgetMs = Math.max(
    40,
    (params.timeBudgetMs ?? defaultBudgetMs) * queueLoadFactor,
  );

  const raw = await pool.runSolve({
    boardIndices,
    pot: params.pot,
    toCall: params.toCall,
    heroStack: params.heroStack,
    oppStack: params.oppStack,
    minRaiseIncrement: params.minRaiseIncrement,
    canRaise: params.canRaise,
    isClosingCheck: params.isClosingCheck,
    heroIsIpPostflop: params.heroIsIpPostflop,
    heroComboIdx,
    maxActiveCombos: params.maxActiveCombos ?? defaultMaxCombos,
    maxIterations: params.maxIterations ?? defaultMaxIters,
    minIterations: params.minIterations ?? 12,
    timeBudgetMs: effectiveBudgetMs,
    enableIsomorphism: params.enableIsomorphism !== false,
    computeExploitability: Boolean(params.computeExploitability),
    range0: new Float32Array(params.heroRange),
    range1: new Float32Array(params.oppRange),
  });

  if (useCache) {
    putSubgameCache(cacheKey, raw);
  }

  return buildResultFromBuffers({
    heroComboIdx,
    ...raw,
    elapsedMs: performance.now() - startMs,
    fromCache: false,
  });
}

/**
 * Samples a mixed action from `heroStrategy` with optional execution noise.
 * When `executionNoise === 0`, applies Nash Support-Indifference Purification to prune
 * low-weight finite-iteration CFR dust whose counterfactual EV lags `bestEv` by `> 2%` of pot.
 */
export function sampleSubgameAction(
  strategy: readonly HeroActionEvaluation[],
  executionNoise = 0,
  rng: () => number = Math.random,
  potForPurification = 0,
): SubgameActionSpec {
  if (strategy.length === 0) {
    return { kind: 'check', targetSubgameInv: 0, label: 'check' };
  }
  const noise = Math.max(0, Math.min(1, executionNoise));
  if (noise <= 1e-6 && strategy.length > 1) {
    let bestIdx = 0;
    let bestEv = strategy[0].evChips;
    for (let i = 1; i < strategy.length; i++) {
      if (strategy[i].evChips > bestEv) {
        bestEv = strategy[i].evChips;
        bestIdx = i;
      }
    }
    const evTol = Math.max(1.5, potForPurification * 0.02);
    let keptSum = 0;
    const weights = new Float64Array(strategy.length);
    for (let i = 0; i < strategy.length; i++) {
      const p = strategy[i].probability;
      const evGap = bestEv - strategy[i].evChips;
      if (p >= 0.06 && evGap <= evTol) {
        weights[i] = p;
        keptSum += p;
      }
    }
    if (keptSum > 1e-6) {
      const u = rng() * keptSum;
      let cum = 0;
      for (let i = 0; i < strategy.length; i++) {
        if (weights[i] <= 0) continue;
        cum += weights[i];
        if (u <= cum) return strategy[i].action;
      }
    }
    return strategy[bestIdx].action;
  }

  const u = rng();
  let cum = 0;
  const invN = 1 / strategy.length;

  for (let i = 0; i < strategy.length; i++) {
    const p = (1 - noise) * strategy[i].probability + noise * invN;
    cum += p;
    if (u <= cum) return strategy[i].action;
  }
  return strategy[strategy.length - 1].action;
}

/**
 * Ganzfried & Sandholm (2013) Pseudo-Harmonic Action Translation:
 * Maps an off-tree pot-fraction sizing `x` in `[lowerA, upperB]` to the probability weight assigned to `lowerA`
 * (with `1 - pLower` assigned to `upperB`).
 */
export function pseudoHarmonicLowerWeight(x: number, lowerA: number, upperB: number): number {
  if (upperB <= lowerA + 1e-6) return 1.0;
  if (x <= lowerA) return 1.0;
  if (x >= upperB) return 0.0;
  const num = (upperB - x) * (1 + lowerA);
  const den = (upperB - lowerA) * (1 + x);
  return den > 1e-9 ? Math.max(0, Math.min(1, num / den)) : 0.5;
}

/**
 * Projects any observed player action `(actionType, deltaSubgameInv)` onto a solved node's
 * 1,326-combo strategy matrix using Pseudo-Harmonic Action Translation, returning exact
 * Nash likelihoods `Float32Array(1326)` for Bayesian range updating!
 */
export function mapObservedActionToNashLikelihoods(params: {
  actionType: SolverActionKind;
  targetSubgameInv: number;
  potBase: number;
  actions: readonly SubgameActionSpec[];
  rootStrategyMatrix: Float32Array;
}): Float32Array | null {
  const { actionType, targetSubgameInv, potBase, actions, rootStrategyMatrix } = params;
  const n = actions.length;
  if (n === 0) return null;

  const out = new Float32Array(COMBO_COUNT);

  // 1. Exact categorical actions: fold, check, call
  if (actionType === 'fold' || actionType === 'check' || actionType === 'call') {
    const idx = actions.findIndex(
      (a) => a.kind === actionType || (actionType === 'call' && a.kind === 'allin' && a.targetSubgameInv <= targetSubgameInv + 1),
    );
    if (idx < 0) return null;
    out.set(rootStrategyMatrix.subarray(idx * COMBO_COUNT, (idx + 1) * COMBO_COUNT));
    return out;
  }

  // 2. Aggressive actions (`bet`, `raise`, `allin`): interpolate across aggressive tree branches via Pseudo-Harmonic Mapping!
  const aggIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    const k = actions[i].kind;
    if (k === 'bet' || k === 'raise' || k === 'allin') {
      aggIndices.push(i);
    }
  }
  if (aggIndices.length === 0) return null;
  if (aggIndices.length === 1) {
    const idx = aggIndices[0];
    out.set(rootStrategyMatrix.subarray(idx * COMBO_COUNT, (idx + 1) * COMBO_COUNT));
    return out;
  }

  // Sort aggressive branches ascending by `targetSubgameInv`
  aggIndices.sort((ia, ib) => actions[ia].targetSubgameInv - actions[ib].targetSubgameInv);
  const invPot = 1 / Math.max(1, potBase);
  const xFrac = Math.max(0, targetSubgameInv * invPot);

  if (xFrac <= actions[aggIndices[0]].targetSubgameInv * invPot) {
    const idx = aggIndices[0];
    out.set(rootStrategyMatrix.subarray(idx * COMBO_COUNT, (idx + 1) * COMBO_COUNT));
    return out;
  }
  const lastAgg = aggIndices[aggIndices.length - 1];
  if (xFrac >= actions[lastAgg].targetSubgameInv * invPot) {
    out.set(rootStrategyMatrix.subarray(lastAgg * COMBO_COUNT, (lastAgg + 1) * COMBO_COUNT));
    return out;
  }

  // Find bracketing sizings `[A, B]`
  let lowerIdx = aggIndices[0];
  let upperIdx = lastAgg;
  for (let k = 0; k < aggIndices.length - 1; k++) {
    const ia = aggIndices[k];
    const ib = aggIndices[k + 1];
    const fA = actions[ia].targetSubgameInv * invPot;
    const fB = actions[ib].targetSubgameInv * invPot;
    if (xFrac >= fA && xFrac <= fB) {
      lowerIdx = ia;
      upperIdx = ib;
      break;
    }
  }

  const fA = actions[lowerIdx].targetSubgameInv * invPot;
  const fB = actions[upperIdx].targetSubgameInv * invPot;
  const wA = pseudoHarmonicLowerWeight(xFrac, fA, fB);
  const wB = 1 - wA;

  const baseA = lowerIdx * COMBO_COUNT;
  const baseB = upperIdx * COMBO_COUNT;
  for (let c = 0; c < COMBO_COUNT; c++) {
    out[c] = wA * rootStrategyMatrix[baseA + c] + wB * rootStrategyMatrix[baseB + c];
  }
  return out;
}
