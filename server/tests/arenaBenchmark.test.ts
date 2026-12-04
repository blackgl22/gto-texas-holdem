import { describe, expect, it } from 'vitest';
import {
  buildArenaSolverProAgent,
  buildLegacyHeuristicProAgent,
  runContinuousEnduranceAudit,
  runDuplicateArenaMatch,
} from '../src/ai/arenaBenchmark.js';
import { BOT_DIFFICULTY_PROFILES } from '../src/ai/difficultyProfiles.js';

describe('M5: Duplicate Poker Arena Benchmark, Winrate Verification & 1,000-Hand Stress Audit', () => {
  it('enforces exact 0.00 bb/100 positional & Common-Random-Number symmetry when pitting identical agents', async () => {
    const baselineA = buildLegacyHeuristicProAgent('Mirror-A');
    const baselineB = buildLegacyHeuristicProAgent('Mirror-B');

    const huMirror = await runDuplicateArenaMatch({
      agentA: baselineA,
      agentB: baselineB,
      numPairs: 25,
      mode: 'heads_up',
      concurrency: 4,
    });

    expect(huMirror.totalHands).toBe(50);
    expect(Math.abs(huMirror.bbPer100)).toBeLessThan(1e-9);
    expect(huMirror.illegalActions).toBe(0);
    expect(huMirror.fallbacksUsed).toBe(0);
    expect(huMirror.chipConservationErrors).toBe(0);

    const sixMaxMirror = await runDuplicateArenaMatch({
      agentA: baselineA,
      agentB: baselineB,
      numPairs: 15,
      mode: 'six_max',
      concurrency: 3,
    });

    expect(sixMaxMirror.totalHands).toBe(30);
    expect(Math.abs(sixMaxMirror.bbPer100)).toBeLessThan(1e-9);
    expect(sixMaxMirror.illegalActions).toBe(0);
    expect(sixMaxMirror.fallbacksUsed).toBe(0);
    expect(sixMaxMirror.chipConservationErrors).toBe(0);
  });

  it(
    'achieves > +8 bb/100 positive winrate for Wasm Solver-Pro against Legacy Heuristic Pro and crushes Easy tier',
    async () => {
      const solverPro = buildArenaSolverProAgent();
      const legacyPro = buildLegacyHeuristicProAgent();
      const easyAgent = {
        name: 'Easy (Loose-Passive)',
        profile: BOT_DIFFICULTY_PROFILES.easy,
        useAsyncSolver: false,
      };

      const vsLegacy = await runDuplicateArenaMatch({
        agentA: solverPro,
        agentB: legacyPro,
        numPairs: 60,
        mode: 'heads_up',
        baseSeed: 20261202,
        concurrency: 4,
      });

      console.info(
        `[M5 Arena vs Legacy] hands=${vsLegacy.totalHands}, winrate=${vsLegacy.bbPer100.toFixed(2)} bb/100 (±${vsLegacy.ci95BbPer100.toFixed(1)}), solves=F:${vsLegacy.solverCallsA.flop}/T:${vsLegacy.solverCallsA.turn}/R:${vsLegacy.solverCallsA.river}, time=${(vsLegacy.elapsedMs / 1000).toFixed(1)}s`,
      );

      expect(vsLegacy.totalHands).toBe(120);
      expect(vsLegacy.bbPer100).toBeGreaterThan(8.0);
      expect(vsLegacy.solverCallsA.flop).toBeGreaterThan(0);
      expect(vsLegacy.solverCallsA.turn).toBeGreaterThan(0);
      expect(vsLegacy.solverCallsA.river).toBeGreaterThan(0);
      expect(vsLegacy.illegalActions).toBe(0);
      expect(vsLegacy.fallbacksUsed).toBe(0);
      expect(vsLegacy.chipConservationErrors).toBe(0);

      const vsEasy = await runDuplicateArenaMatch({
        agentA: solverPro,
        agentB: easyAgent,
        numPairs: 30,
        mode: 'heads_up',
        baseSeed: 20261202,
        concurrency: 4,
      });

      console.info(
        `[M5 Arena vs Easy]   hands=${vsEasy.totalHands}, winrate=${vsEasy.bbPer100.toFixed(2)} bb/100 (±${vsEasy.ci95BbPer100.toFixed(1)}), time=${(vsEasy.elapsedMs / 1000).toFixed(1)}s`,
      );

      expect(vsEasy.bbPer100).toBeGreaterThan(15.0);
      expect(vsEasy.illegalActions).toBe(0);
      expect(vsEasy.fallbacksUsed).toBe(0);
      expect(vsEasy.chipConservationErrors).toBe(0);
    },
    60_000,
  );

  it(
    'completes 1,000 continuous multi-table hands with 0 illegal actions, 0 fallbacks, 100% chip conservation, and bounded heap',
    () => {
      const audit = runContinuousEnduranceAudit(1000);

      console.info(
        `[M5 1000-Hand Audit] decisions=${audit.totalDecisions}, wasmRiverSolves=${audit.wasmRiverSolves}, P50=${audit.p50Ms.toFixed(2)}ms, P95=${audit.p95Ms.toFixed(2)}ms, heapDelta=${audit.heapDeltaMB.toFixed(1)}MB, time=${(audit.elapsedMs / 1000).toFixed(2)}s`,
      );

      expect(audit.handsCompleted).toBeGreaterThanOrEqual(1000);
      expect(audit.wasmRiverSolves).toBeGreaterThan(100);
      expect(audit.illegalActions).toBe(0);
      expect(audit.fallbacksUsed).toBe(0);
      expect(audit.chipConservationErrors).toBe(0);
      expect(audit.p95Ms).toBeLessThan(50);
      expect(audit.heapDeltaMB).toBeLessThan(80);
    },
    45_000,
  );
});
