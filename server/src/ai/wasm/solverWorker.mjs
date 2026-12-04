import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';

const COMBO_COUNT = 1326;

/** @type {WebAssembly.Exports & Record<string, any> | null} */
let wasmExports = null;

function ensureWasmLoaded() {
  if (wasmExports) return wasmExports;
  const wasmPath = workerData?.wasmPath;
  if (!wasmPath) {
    throw new Error('Missing workerData.wasmPath for solverWorker');
  }
  const bytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  wasmExports = /** @type {any} */ (inst.exports);
  wasmExports.wasm_init();
  return wasmExports;
}

if (!parentPort) {
  throw new Error('solverWorker.mjs must be executed inside a worker_thread');
}

parentPort.on('message', (msg) => {
  if (!msg || msg.kind !== 'solve') return;
  const { id, payload } = msg;
  const startMs = performance.now();

  try {
    const ex = ensureWasmLoaded();
    /** @type {WebAssembly.Memory} */
    const memory = ex.memory;

    const boardPtr = ex.wasm_board_ptr();
    const range0Ptr = ex.wasm_range0_ptr();
    const range1Ptr = ex.wasm_range1_ptr();

    const boardLen = payload.boardIndices.length;
    new Uint8Array(memory.buffer, boardPtr, 5).set(payload.boardIndices.slice(0, 5));
    new Float32Array(memory.buffer, range0Ptr, COMBO_COUNT).set(payload.range0);
    new Float32Array(memory.buffer, range1Ptr, COMBO_COUNT).set(payload.range1);

    ex.wasm_prepare_subgame(
      boardLen,
      payload.pot,
      payload.toCall,
      payload.heroStack,
      payload.oppStack,
      payload.minRaiseIncrement,
      payload.canRaise ? 1 : 0,
      payload.isClosingCheck ? 1 : 0,
      payload.heroIsIpPostflop ? 1 : 0,
      payload.heroComboIdx,
      payload.maxActiveCombos,
      payload.enableIsomorphism ? 1 : 0,
    );

    const maxIters = Math.max(1, payload.maxIterations);
    const minIters = Math.max(1, Math.min(maxIters, payload.minIterations ?? 12));
    const stepBatch = boardLen === 3 ? 12 : boardLen === 4 ? 8 : 24;
    const budgetMs = Math.max(5, payload.timeBudgetMs);

    let doneIters = 0;
    let timedOut = false;

    while (doneIters < maxIters) {
      if (doneIters >= minIters && performance.now() - startMs >= budgetMs) {
        timedOut = true;
        break;
      }
      const nextBatch = Math.min(stepBatch, maxIters - doneIters);
      doneIters = ex.wasm_step_iterations(nextBatch);
    }

    const numActions = ex.wasm_finalize_subgame(payload.computeExploitability ? 1 : 0);

    // Re-read views after `finalize` in case `memory.grow` occurred during solving
    const buf = memory.buffer;
    const kindsView = new Uint8Array(buf, ex.wasm_out_action_kinds_ptr(), numActions);
    const targetsView = new Float32Array(buf, ex.wasm_out_action_targets_ptr(), numActions);
    const stratView = new Float32Array(
      buf,
      ex.wasm_out_strategy_ptr(),
      numActions * COMBO_COUNT,
    );
    const evView = new Float32Array(
      buf,
      ex.wasm_out_action_ev_ptr(),
      numActions * COMBO_COUNT,
    );
    const metaU32 = new Uint32Array(buf, ex.wasm_out_meta_u32_ptr(), 4);
    const metaF32 = new Float32Array(buf, ex.wasm_out_meta_f32_ptr(), 2);

    const actionKinds = new Uint8Array(kindsView);
    const actionTargets = new Float32Array(targetsView);
    const rootStrategy = new Float32Array(stratView);
    const rootActionEv = new Float32Array(evView);

    const elapsedMs = performance.now() - startMs;

    parentPort.postMessage(
      {
        id,
        ok: true,
        result: {
          actionKinds,
          actionTargets,
          rootStrategy,
          rootActionEv,
          decisionNodes: metaU32[1],
          activeCombos: metaU32[2],
          iterations: metaU32[3],
          exploitabilityPct: metaF32[0],
          potBase: metaF32[1],
          elapsedMs,
          timedOut,
        },
      },
      [
        actionKinds.buffer,
        actionTargets.buffer,
        rootStrategy.buffer,
        rootActionEv.buffer,
      ],
    );
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
