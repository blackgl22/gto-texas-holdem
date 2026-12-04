import { describe, expect, it } from 'vitest';
import type { CardCode, RoomConfig } from '@gto/shared';
import { PokerTableEngine } from '../src/engine/gameEngine.js';
import { Deck } from '../src/engine/deck.js';
import { chooseBotAction } from '../src/ai/gtoBot.js';
import {
  COMBO_C0,
  COMBO_C1,
  COMBO_COUNT,
  HandRangeTracker,
  buildBoardComboProfile,
  comboIndexFromCardCodes,
} from '../src/ai/rangeTracker.js';
import {
  evalShowdownNodeExact,
  sampleRiverDcfrAction,
  solveRiverDcfr,
} from '../src/ai/riverDcfrSolver.js';

describe('L2 Real-Time Heads-Up River DCFR Equilibrium Solver', () => {
  it('O(M) showdown evaluator matches naive O(M^2) card-removal double loop to machine precision', () => {
    // Paired flushy board with rich ties and blockers
    const board: CardCode[] = ['Ks', 'Kd', '9s', '5s', '2c'];
    const profile = buildBoardComboProfile(board);

    const active: Array<{ g: number; score: number }> = [];
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (profile.tier[i] >= 0) {
        active.push({ g: i, score: profile.riverScore[i] });
      }
    }
    // Take 180 diverse combos sorted ascending by score
    active.sort((a, b) => a.score - b.score);
    const sampled = active.filter((_, idx) => idx % 5 === 0).slice(0, 180);
    const M = sampled.length;

    const c0 = new Uint8Array(M);
    const c1 = new Uint8Array(M);
    const score = new Int32Array(M);
    const oppReach = new Float64Array(M);

    for (let i = 0; i < M; i++) {
      c0[i] = COMBO_C0[sampled[i].g];
      c1[i] = COMBO_C1[sampled[i].g];
      score[i] = sampled[i].score;
      oppReach[i] = ((i * 37 + 13) % 100) / 100 + 0.05;
    }

    const groupStartTmp: number[] = [];
    const groupEndTmp: number[] = [];
    let idx = 0;
    while (idx < M) {
      const s = score[idx];
      const start = idx;
      while (idx < M && score[idx] === s) idx++;
      groupStartTmp.push(start);
      groupEndTmp.push(idx);
    }

    const halfPot = 250;
    const fastEv = new Float64Array(M);
    const cardBuf = new Float64Array(52);

    evalShowdownNodeExact(
      halfPot,
      oppReach,
      {
        count: M,
        globalIdx: Int16Array.from(sampled.map((x) => x.g)),
        c0,
        c1,
        score,
        initReach0: new Float64Array(M),
        initReach1: oppReach,
        heroLocalIdx: 0,
        groupStart: Int32Array.from(groupStartTmp),
        groupEnd: Int32Array.from(groupEndTmp),
        groupCount: groupStartTmp.length,
      },
      cardBuf,
      fastEv,
    );

    // Brute-force O(M^2) reference
    let maxAbsErr = 0;
    for (let i = 0; i < M; i++) {
      let ref = 0;
      for (let j = 0; j < M; j++) {
        if (c0[i] === c0[j] || c0[i] === c1[j] || c1[i] === c0[j] || c1[i] === c1[j]) {
          continue;
        }
        if (score[i] > score[j]) ref += halfPot * oppReach[j];
        else if (score[i] < score[j]) ref -= halfPot * oppReach[j];
      }
      const err = Math.abs(fastEv[i] - ref);
      if (err > maxAbsErr) maxAbsErr = err;
    }

    expect(maxAbsErr).toBeLessThan(1e-9);
  });

  it('converges to textbook polarized Nash equilibrium (Nuts + balanced Bluff ratio vs Bluff-Catcher)', () => {
    // Board: Qh 8c 4d 3h 2s
    // Hero (OOP): Nuts (As Ah, Ad Ac) and Air (7s 6s, 7d 6d)
    // Villain (IP): Bluff-Catcher (Qs Js, Qd Jd) — beats Air, loses to Nuts
    // Pot = 100, Effective Stack = 100 (pot-sized jam only: alpha = 100/200 = 0.5)
    // Theoretical Nash: Nuts bet ~100%, Air bluffs ~50% (value:bluff = 2:1), exploitability -> ~0
    const board: CardCode[] = ['Qh', '8c', '4d', '3h', '2s'];
    const profile = buildBoardComboProfile(board);

    const heroRange = new Float32Array(COMBO_COUNT).fill(0);
    heroRange[comboIndexFromCardCodes('As', 'Ah')] = 1.0;
    heroRange[comboIndexFromCardCodes('Ad', 'Ac')] = 1.0;
    heroRange[comboIndexFromCardCodes('7s', '6s')] = 1.0;
    heroRange[comboIndexFromCardCodes('7d', '6d')] = 1.0;

    const oppRange = new Float32Array(COMBO_COUNT).fill(0);
    oppRange[comboIndexFromCardCodes('Qs', 'Js')] = 1.0;
    oppRange[comboIndexFromCardCodes('Qd', 'Jd')] = 1.0;

    const solveForHeroHand = (holeCards: [CardCode, CardCode]) =>
      solveRiverDcfr({
        holeCards,
        boardCards: board,
        pot: 100,
        toCall: 0,
        heroStack: 100,
        oppStack: 100,
        minRaiseIncrement: 100, // Forces single pot-sized bet (100) vs check
        canRaise: true,
        isClosingCheck: false,
        heroRange,
        oppRange,
        boardProfile: profile,
        maxIterations: 250,
        timeBudgetMs: 150,
      });

    const nutsRes = solveForHeroHand(['As', 'Ah']);
    const airRes = solveForHeroHand(['7s', '6s']);

    const nutsBetProb = nutsRes.heroStrategy
      .filter((o) => o.action.kind !== 'check')
      .reduce((s, o) => s + o.probability, 0);
    const airBetProb = airRes.heroStrategy
      .filter((o) => o.action.kind !== 'check')
      .reduce((s, o) => s + o.probability, 0);

    expect(nutsBetProb).toBeGreaterThan(0.92);
    // Theoretical pot-sized bluff ratio = 0.50 (allow small tolerance for finite DCFR iterations)
    expect(airBetProb).toBeGreaterThan(0.38);
    expect(airBetProb).toBeLessThan(0.62);

    // Exploitability should be near zero (< 1% of the 100-chip pot)
    const expl = nutsRes._debug!.exploitabilityChips();
    expect(expl).toBeLessThan(1.0);
  });

  it('emergently prefers nut-flush blocker bluffs purely from DCFR card removal (zero hardcoded blocker rules)', () => {
    // 3-spade river board: Ks 9s 4s 2d 7c
    // Hero has Nuts (As Qs, As Js) plus two equally weak air combos:
    //   - As 3d (blocks Villain's nut flushes!)
    //   - Ah 3d (does NOT block Villain's nut flushes!)
    // Villain has Nut Flushes (As Ts, As 8s, As 6s, As 5s) + Bluff-catchers (Kh Qd, Kd Qc, Kc Qh)
    const board: CardCode[] = ['Ks', '9s', '4s', '2d', '7c'];
    const profile = buildBoardComboProfile(board);

    const heroRange = new Float32Array(COMBO_COUNT).fill(0);
    heroRange[comboIndexFromCardCodes('As', 'Qs')] = 1.0;
    heroRange[comboIndexFromCardCodes('As', 'Js')] = 1.0;
    heroRange[comboIndexFromCardCodes('As', '3d')] = 1.0; // Nut-flush blocker air
    heroRange[comboIndexFromCardCodes('Ah', '3d')] = 1.0; // Non-blocker air

    const oppRange = new Float32Array(COMBO_COUNT).fill(0);
    oppRange[comboIndexFromCardCodes('As', 'Ts')] = 1.0;
    oppRange[comboIndexFromCardCodes('As', '8s')] = 1.0;
    oppRange[comboIndexFromCardCodes('As', '6s')] = 1.0;
    oppRange[comboIndexFromCardCodes('As', '5s')] = 1.0;
    oppRange[comboIndexFromCardCodes('Kh', 'Qd')] = 1.0;
    oppRange[comboIndexFromCardCodes('Kd', 'Qc')] = 1.0;
    oppRange[comboIndexFromCardCodes('Kc', 'Qh')] = 1.0;

    const runSpot = (holeCards: [CardCode, CardCode]) =>
      solveRiverDcfr({
        holeCards,
        boardCards: board,
        pot: 200,
        toCall: 0,
        heroStack: 200,
        oppStack: 200,
        minRaiseIncrement: 200,
        canRaise: true,
        isClosingCheck: true, // IP facing check -> Check or Pot Jam
        heroRange,
        oppRange,
        boardProfile: profile,
        maxIterations: 250,
        timeBudgetMs: 150,
      });

    const blockerAir = runSpot(['As', '3d']);
    const nonBlockerAir = runSpot(['Ah', '3d']);

    const blockerBet = blockerAir.heroStrategy
      .filter((o) => o.action.kind !== 'check')
      .reduce((s, o) => s + o.probability, 0);
    const nonBlockerBet = nonBlockerAir.heroStrategy
      .filter((o) => o.action.kind !== 'check')
      .reduce((s, o) => s + o.probability, 0);

    // Pure Nash DCFR must bluff As 3d substantially more often than Ah 3d!
    expect(blockerBet).toBeGreaterThan(nonBlockerBet + 0.25);
  });

  it('reduces exploitability with more DCFR iterations on a realistic 200+ combo tracked river spot within time budget', () => {
    const board: CardCode[] = ['Kh', 'Td', '7c', '3s', '2d'];
    const profile = buildBoardComboProfile(board);
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['hero', 'villain']);
    tracker.applyBoardCards(board);

    const lowIter = solveRiverDcfr({
      holeCards: ['Ah', 'Kh'],
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 3000,
      oppStack: 3000,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroRange: tracker.getRange('hero'),
      oppRange: tracker.getRange('villain'),
      boardProfile: profile,
      maxIterations: 12,
      timeBudgetMs: 250,
      maxActiveCombos: 220,
    });

    const highIter = solveRiverDcfr({
      holeCards: ['Ah', 'Kh'],
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 3000,
      oppStack: 3000,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroRange: tracker.getRange('hero'),
      oppRange: tracker.getRange('villain'),
      boardProfile: profile,
      maxIterations: 120,
      timeBudgetMs: 250,
      maxActiveCombos: 220,
    });

    const explLow = lowIter._debug!.exploitabilityChips();
    const explHigh = highIter._debug!.exploitabilityChips();

    expect(highIter.iterations).toBeGreaterThan(lowIter.iterations);
    expect(explHigh).toBeLessThan(explLow);
    expect(explHigh).toBeLessThan(1200 * 0.03); // < 3% of pot exploitability
    expect(highIter.elapsedMs).toBeLessThan(250);

    const sampled = sampleRiverDcfrAction(highIter.heroStrategy, 0.5);
    expect(sampled).toBeDefined();
  });

  it('invokes L2 river DCFR solver end-to-end inside chooseBotAction on heads-up river hands', () => {
    const config: RoomConfig = {
      tableSize: 6,
      humanCount: 1,
      stackDepth: 100,
      bigBlind: 100,
      turnTimerSeconds: 0,
    };
    const engine = new PokerTableEngine(config);
    engine.addPlayer({ id: 'p0', seatIndex: 0, name: 'Bot0', isBot: true, isHost: true });
    engine.addPlayer({ id: 'p1', seatIndex: 1, name: 'Bot1', isBot: true, isHost: false });

    // Deterministic deck: 4 hole cards + burn/flop + burn/turn + burn/river
    const customDeck = new Deck([
      'As',
      'Kd',
      'Ah',
      'Qc',
      // burn + flop
      '2c',
      'Kh',
      '9d',
      '4c',
      // burn + turn
      '3c',
      '7s',
      // burn + river
      '5c',
      '2d',
    ]);

    engine.startNewHand(customDeck);
    // Preflop: BTN calls, BB checks -> Flop: check/check -> Turn: check/check -> River!
    let actor = engine.getPlayerBySeat(engine.actingSeat!)!;
    expect(engine.applyAction(actor.id, { type: 'call' }).ok).toBe(true);
    actor = engine.getPlayerBySeat(engine.actingSeat!)!;
    expect(engine.applyAction(actor.id, { type: 'check' }).ok).toBe(true);

    // Flop check-check
    for (let i = 0; i < 2; i++) {
      actor = engine.getPlayerBySeat(engine.actingSeat!)!;
      expect(engine.applyAction(actor.id, { type: 'check' }).ok).toBe(true);
    }
    // Turn check-check
    for (let i = 0; i < 2; i++) {
      actor = engine.getPlayerBySeat(engine.actingSeat!)!;
      expect(engine.applyAction(actor.id, { type: 'check' }).ok).toBe(true);
    }

    expect(engine.street).toBe('river');
    expect(engine.communityCards.length).toBe(5);

    // River decisions must execute L2 DCFR solver cleanly with 0 fallback
    let riverDecisions = 0;
    while (engine.handInProgress && engine.actingSeat !== null && engine.street === 'river') {
      actor = engine.getPlayerBySeat(engine.actingSeat)!;
      const report = chooseBotAction(engine, actor.id);
      expect(report.usedFallback).toBe(false);
      expect(report.reason.startsWith('postflop_river_dcfr_')).toBe(true);
      expect(engine.applyAction(actor.id, report.action).ok).toBe(true);
      riverDecisions++;
    }

    expect(riverDecisions).toBeGreaterThanOrEqual(2);
    expect(engine.verifyChipConservation().conserved).toBe(true);
  });
});
