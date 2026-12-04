import {
  buildArenaSolverProAgent,
  buildLegacyHeuristicProAgent,
  runContinuousEnduranceAudit,
  runDuplicateArenaMatch,
  type DuplicateMatchReport,
} from '../ai/arenaBenchmark.js';
import { BOT_DIFFICULTY_PROFILES } from '../ai/difficultyProfiles.js';

function parseArgInt(flag: string, fallback: number): number {
  const found = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (!found) return fallback;
  const val = Number(found.split('=')[1]);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
}

function formatRow(r: DuplicateMatchReport): string {
  const sign = r.bbPer100 >= 0 ? '+' : '';
  return [
    `${r.agentAName} vs ${r.agentBName}`.padEnd(44),
    `${r.totalHands}`.padStart(6),
    `${sign}${r.bbPer100.toFixed(2)} bb/100`.padStart(16),
    `±${r.ci95BbPer100.toFixed(2)}`.padStart(10),
    `z=${r.zScore >= 0 ? '+' : ''}${r.zScore.toFixed(2)}`.padStart(9),
    `F:${r.solverCallsA.flop}/T:${r.solverCallsA.turn}/R:${r.solverCallsA.river}`.padStart(18),
    `${(r.elapsedMs / 1000).toFixed(1)}s`.padStart(7),
  ].join(' | ');
}

async function main() {
  const pairs = parseArgInt('--pairs', 80);
  const enduranceHands = parseArgInt('--endurance', 1000);

  console.log('\n========================================================================================================================');
  console.log('  GTO Hold\'em Arena · M5 Duplicate Poker Benchmark & 1,000-Hand Endurance Audit');
  console.log('========================================================================================================================\n');

  // 1. 1,000-Hand Endurance & Memory Conservation Audit
  const endurance = runContinuousEnduranceAudit(enduranceHands);
  console.log(`[1] ${endurance.handsCompleted}-Hand Multi-Table Endurance Audit:`);
  console.log(
    `    Decisions=${endurance.totalDecisions.toLocaleString()} | WasmRiverSolves=${endurance.wasmRiverSolves} | Illegal=${endurance.illegalActions} | Fallbacks=${endurance.fallbacksUsed} | ChipErrors=${endurance.chipConservationErrors}`,
  );
  console.log(
    `    Latency P50=${endurance.p50Ms.toFixed(2)}ms, P95=${endurance.p95Ms.toFixed(2)}ms | HeapStart=${endurance.heapUsedStartMB.toFixed(1)}MB -> HeapEnd=${endurance.heapUsedEndMB.toFixed(1)}MB (Δ=${endurance.heapDeltaMB.toFixed(1)}MB) | Time=${(endurance.elapsedMs / 1000).toFixed(2)}s\n`,
  );

  // 2. Duplicate Mirror Head-to-Head Matches
  const solverPro = buildArenaSolverProAgent();
  const legacyHeuristic = buildLegacyHeuristicProAgent();
  const mediumAgent = {
    name: 'Medium (ABC Regular)',
    profile: BOT_DIFFICULTY_PROFILES.medium,
    useAsyncSolver: false,
  };
  const easyAgent = {
    name: 'Easy (Loose-Passive)',
    profile: BOT_DIFFICULTY_PROFILES.easy,
    useAsyncSolver: false,
  };

  console.log(`[2] Duplicate Mirror Head-to-Head Matches (${pairs} mirrored decks = ${pairs * 2} hands per matchup):`);
  console.log(
    [
      'Matchup'.padEnd(44),
      'Hands'.padStart(6),
      'Net Winrate'.padStart(16),
      '95% CI'.padStart(10),
      'Z-Score'.padStart(9),
      'Wasm Solves (A)'.padStart(18),
      'Time'.padStart(7),
    ].join(' | '),
  );
  console.log('-'.repeat(120));

  const m1 = await runDuplicateArenaMatch({
    agentA: solverPro,
    agentB: legacyHeuristic,
    numPairs: pairs,
    mode: 'heads_up',
    concurrency: 4,
  });
  console.log(formatRow(m1));

  const m2 = await runDuplicateArenaMatch({
    agentA: solverPro,
    agentB: mediumAgent,
    numPairs: Math.max(30, Math.floor(pairs * 0.75)),
    mode: 'heads_up',
    concurrency: 4,
  });
  console.log(formatRow(m2));

  const m3 = await runDuplicateArenaMatch({
    agentA: solverPro,
    agentB: easyAgent,
    numPairs: Math.max(30, Math.floor(pairs * 0.75)),
    mode: 'heads_up',
    concurrency: 4,
  });
  console.log(formatRow(m3));

  console.log('========================================================================================================================\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
