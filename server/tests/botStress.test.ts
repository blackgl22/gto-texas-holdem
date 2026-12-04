import { describe, expect, it } from 'vitest';
import type { RoomConfig, StackDepth, TableSize } from '@gto/shared';
import { PokerTableEngine } from '../src/engine/gameEngine.js';
import { chooseBotAction } from '../src/ai/gtoBot.js';
import { getPreflopActionFrequencies } from '../src/ai/preflopRanges.js';
import { analyzeBoardTexture, estimateMonteCarloEquity } from '../src/ai/postflopEngine.js';

describe('Layered Approximate GTO Bot Intelligence', () => {
  it('enforces strictly tighter UTG opening ranges as table size grows (12-max < 9-max < 6-max)', () => {
    const sampleBorderlineHands: Array<[string, string]> = [
      ['KTs', 'Ks'], // placeholder replaced below
    ];
    void sampleBorderlineHands;

    const testHands: Array<[string, string]> = [
      ['As', 'Ts'],
      ['Ks', 'Js'],
      ['Qs', 'Js'],
      ['Js', 'Ts'],
      ['Ah', 'Jd'],
      ['Kh', 'Qd'],
      ['8s', '8h'],
      ['7s', '7h'],
      ['As', '5s'],
      ['Ts', '9s'],
    ];

    const avgOpenFreq = (tableSize: TableSize) => {
      let sum = 0;
      for (const cards of testHands) {
        const f = getPreflopActionFrequencies({
          cards,
          tableSize,
          stackDepth: 100,
          effectiveStackBB: 100,
          position: 'UTG',
          actionState: 'unopened',
          currentBetBB: 1,
          limperCount: 0,
        });
        sum += f.raise;
      }
      return sum / testHands.length;
    };

    const freq6 = avgOpenFreq(6);
    const freq9 = avgOpenFreq(9);
    const freq12 = avgOpenFreq(12);

    expect(freq6).toBeGreaterThan(freq9);
    expect(freq9).toBeGreaterThan(freq12);
  });

  it('reflects 200bb vs 100bb adjustments (higher implied-odds suited connectors/pairs & tighter non-nut 4-bet jams)', () => {
    // 1. Suited connector vs open calls more at 200bb than 100bb
    const sc100 = getPreflopActionFrequencies({
      cards: ['7s', '6s'],
      tableSize: 6,
      stackDepth: 100,
      effectiveStackBB: 100,
      position: 'BTN',
      actionState: 'vs_open',
      currentBetBB: 2.5,
      limperCount: 0,
    });
    const sc200 = getPreflopActionFrequencies({
      cards: ['7s', '6s'],
      tableSize: 6,
      stackDepth: 200,
      effectiveStackBB: 200,
      position: 'BTN',
      actionState: 'vs_open',
      currentBetBB: 2.5,
      limperCount: 0,
    });
    expect(sc200.call + sc200.raise).toBeGreaterThan(sc100.call + sc100.raise);

    // 2. Non-nut QQ facing 4-bet jams much less often at 200bb than 100bb
    const qq100 = getPreflopActionFrequencies({
      cards: ['Qs', 'Qh'],
      tableSize: 6,
      stackDepth: 100,
      effectiveStackBB: 100,
      position: 'CO',
      actionState: 'vs_4bet',
      currentBetBB: 24,
      limperCount: 0,
    });
    const qq200 = getPreflopActionFrequencies({
      cards: ['Qs', 'Qh'],
      tableSize: 6,
      stackDepth: 200,
      effectiveStackBB: 200,
      position: 'CO',
      actionState: 'vs_4bet',
      currentBetBB: 24,
      limperCount: 0,
    });
    expect(qq100.raise * qq100.jamWeight).toBeGreaterThan(qq200.raise * qq200.jamWeight);
  });

  it('classifies board textures accurately and estimates Monte Carlo equity within 150ms', () => {
    expect(analyzeBoardTexture(['As', '7d', '2c']).type).toBe('dry');
    expect(analyzeBoardTexture(['Kh', 'Kd', '5c']).type).toBe('paired');
    expect(analyzeBoardTexture(['Js', '8s', '4s']).type).toBe('monotone');
    expect(analyzeBoardTexture(['Ts', '9s', '8d']).type).toBe('wet');

    // AA on dry flop should have > 80% equity heads-up and complete well under 150ms
    const mc = estimateMonteCarloEquity(['As', 'Ah'], ['Kd', '7c', '2s'], 1, {
      maxRollouts: 450,
      timeBudgetMs: 150,
    });
    expect(mc.equity).toBeGreaterThan(0.75);
    expect(mc.elapsedMs).toBeLessThan(150);
  });
});

describe('60-Hand All-Bot Multi-Table Stress Test (6/9/12 players × 100bb/200bb)', () => {
  it('completes 60 hands with 0 crashes, 0 illegal moves, 100% chip conservation, and P95 latency < 300ms', () => {
    const configs: Array<{ tableSize: TableSize; stackDepth: StackDepth; hands: number }> = [
      { tableSize: 6, stackDepth: 100, hands: 20 },
      { tableSize: 9, stackDepth: 200, hands: 20 },
      { tableSize: 12, stackDepth: 100, hands: 10 },
      { tableSize: 12, stackDepth: 200, hands: 10 },
    ];

    const allLatencies: number[] = [];
    let totalDecisions = 0;
    let fallbackCount = 0;
    let handsCompleted = 0;

    for (const scenario of configs) {
      const config: RoomConfig = {
        tableSize: scenario.tableSize,
        humanCount: 1,
        stackDepth: scenario.stackDepth,
        bigBlind: 100,
        turnTimerSeconds: 0,
      };
      const engine = new PokerTableEngine(config);
      for (let i = 0; i < scenario.tableSize; i++) {
        engine.addPlayer({
          id: `bot-${scenario.tableSize}-${i}`,
          seatIndex: i,
          name: `Bot${i}`,
          isBot: true,
          isHost: i === 0,
        });
      }

      for (let h = 0; h < scenario.hands; h++) {
        const startRes = engine.startNewHand();
        expect(startRes.ok).toBe(true);

        let safetyCounter = 0;
        while (engine.handInProgress && engine.actingSeat !== null) {
          safetyCounter++;
          expect(safetyCounter).toBeLessThan(200);

          const actor = engine.getPlayerBySeat(engine.actingSeat)!;
          const report = chooseBotAction(engine, actor.id);
          allLatencies.push(report.computeMs);
          totalDecisions++;
          if (report.usedFallback) fallbackCount++;

          const execRes = engine.applyAction(actor.id, report.action);
          expect(execRes.ok, `Illegal bot action: ${JSON.stringify(report)} -> ${execRes.errorMessage}`).toBe(true);
        }

        expect(engine.handInProgress).toBe(false);
        const conservation = engine.verifyChipConservation();
        expect(conservation.conserved, `Chip mismatch: expected ${conservation.expected}, actual ${conservation.actual}`).toBe(true);
        handsCompleted++;
      }
    }

    expect(handsCompleted).toBe(60);
    expect(fallbackCount).toBe(0);
    expect(totalDecisions).toBeGreaterThan(200);

    allLatencies.sort((a, b) => a - b);
    const p50 = allLatencies[Math.floor(allLatencies.length * 0.5)];
    const p95 = allLatencies[Math.floor(allLatencies.length * 0.95)];
    const max = allLatencies[allLatencies.length - 1];

    console.info(
      `[Bot Stress Test] Hands=${handsCompleted}, Decisions=${totalDecisions}, P50=${p50.toFixed(2)}ms, P95=${p95.toFixed(2)}ms, Max=${max.toFixed(2)}ms`,
    );

    expect(p95).toBeLessThan(300);
  });
});
