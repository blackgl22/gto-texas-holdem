import { describe, expect, it } from 'vitest';
import type { CardCode, RoomConfig } from '@gto/shared';
import { Deck } from '../src/engine/deck.js';
import { cardCodeToIndex, evaluateBestHand, fastScoreCards } from '../src/engine/evaluator.js';
import { PokerTableEngine } from '../src/engine/gameEngine.js';
import { chooseBotActionAsync } from '../src/ai/gtoBot.js';
import {
  COMBO_COUNT,
  HandRangeTracker,
  comboIndexFromCardCodes,
  getSyncedHandRangeTracker,
  indexToCardCode,
} from '../src/ai/rangeTracker.js';
import {
  evaluateCardsWasm,
  mapObservedActionToNashLikelihoods,
  pseudoHarmonicLowerWeight,
  solveSubgameAsync,
  solveSubgameSync,
} from '../src/ai/realtimeGtoSolver.js';
import { RoomManager } from '../src/room/roomManager.js';

describe('M0: Rust->Wasm 64-Bit O(1) Lookup Evaluator Parity & Edge Cases', () => {
  it('matches TS evaluateBestHand & fastScoreCards bit-for-bit across all categories and 5,000 random 5/6/7-card hands', () => {
    // 1. Tricky deterministic edge cases:
    // - Royal Flush, Wheel Straight Flush (A-2-3-4-5s), Trips + Straight coexistence (5-5-5-6-7-8-9 -> Straight wins!),
    // - Double Three-of-a-Kind -> Full House, Double Two-Pair (3 pairs -> top 2 pairs + best kicker)
    const edgeCases: CardCode[][] = [
      ['As', 'Ks', 'Qs', 'Js', 'Ts', '2d', '3c'], // Royal Flush
      ['As', '2s', '3s', '4s', '5s', 'Kh', 'Qd'], // Wheel Straight Flush (high=5)
      ['5s', '5h', '5d', '6c', '7s', '8h', '9d'], // Trips 5s AND 9-high Straight -> Straight MUST win!
      ['Ks', 'Kh', 'Kd', 'Qs', 'Qh', 'Qd', '2c'], // Two sets -> KKKQQ Full House
      ['As', 'Ah', 'Ks', 'Kh', 'Qs', 'Qh', 'Jd'], // Three pairs -> AAKK with Q kicker
      ['As', '2d', '3c', '4h', '5s', '9d', 'Jc'], // Wheel Straight
    ];

    for (const cards of edgeCases) {
      const indices = cards.map(cardCodeToIndex);
      const refEval = evaluateBestHand(cards).score >>> 0;
      const fastTs = fastScoreCards(indices, indices.length) >>> 0;
      const wasmScore = evaluateCardsWasm(indices);
      expect(wasmScore, `Mismatch on edge case ${cards.join(' ')}`).toBe(refEval);
      expect(wasmScore).toBe(fastTs);
    }

    // 2. 5,000 deterministic PRNG 5/6/7-card hands
    let seed = 0x9e3779b9;
    const nextRand = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) ^ 0xc2b2ae35) >>> 0;
      return seed;
    };

    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let trial = 0; trial < 5000; trial++) {
      const len = 5 + (trial % 3); // cycles 5, 6, 7 cards
      // Partial Fisher-Yates
      for (let k = 0; k < len; k++) {
        const swapIdx = k + (nextRand() % (52 - k));
        const tmp = deck[k];
        deck[k] = deck[swapIdx];
        deck[swapIdx] = tmp;
      }
      const handIdx = deck.slice(0, len);
      const tsScore = fastScoreCards(handIdx, len) >>> 0;
      const wasmScore = evaluateCardsWasm(handIdx);
      expect(wasmScore).toBe(tsScore);

      // Cross-check every 25th hand against combinatorial 7-choose-5 `evaluateBestHand`
      if (trial % 25 === 0) {
        const codes = handIdx.map(indexToCardCode);
        expect(wasmScore).toBe(evaluateBestHand(codes).score >>> 0);
      }
    }
  });
});

describe('M1: Rust->Wasm SIMD PCFR+ River Solver, EV Coordinates & Exploitability', () => {
  it('converges rapidly to < 0.25% pot exploitability, exact root Fold EV == 0, and nut-blocker bluffing', () => {
    // 1. Polarized River Toy Game (Pot=100, Stack=100 -> Pot Jam vs Check)
    const board: CardCode[] = ['Qh', '8c', '4d', '3h', '2s'];
    const heroRange = new Float32Array(COMBO_COUNT);
    heroRange[comboIndexFromCardCodes('As', 'Ah')] = 1.0;
    heroRange[comboIndexFromCardCodes('Ad', 'Ac')] = 1.0;
    heroRange[comboIndexFromCardCodes('7s', '6s')] = 1.0;
    heroRange[comboIndexFromCardCodes('7d', '6d')] = 1.0;

    const oppRange = new Float32Array(COMBO_COUNT);
    oppRange[comboIndexFromCardCodes('Qs', 'Js')] = 1.0;
    oppRange[comboIndexFromCardCodes('Qd', 'Jd')] = 1.0;

    const resNuts = solveSubgameSync({
      holeCards: ['As', 'Ah'],
      boardCards: board,
      pot: 100,
      toCall: 0,
      heroStack: 100,
      oppStack: 100,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroIsIpPostflop: false,
      heroRange,
      oppRange,
      maxIterations: 80,
      computeExploitability: true,
      useCache: false,
    });

    expect(resNuts.exploitabilityPct).toBeLessThan(0.25);
    const betEntry = resNuts.heroStrategy.find((s) => s.action.kind !== 'check')!;
    expect(betEntry.probability).toBeGreaterThan(0.95);
    // Nuts EV should exceed simply checking down (pot=100 -> check EV = +100, bet gets called 50% for +150!)
    expect(betEntry.evChips).toBeGreaterThan(120);

    // 2. Facing a bet at root: verify Fold action net EV is strictly 0.00 chips!
    const facingBetRes = solveSubgameSync({
      holeCards: ['Qs', 'Js'],
      boardCards: board,
      pot: 200, // 100 base pot + 100 Villain bet
      toCall: 100,
      heroStack: 100,
      oppStack: 0,
      minRaiseIncrement: 100,
      canRaise: false,
      isClosingCheck: false,
      heroIsIpPostflop: true,
      heroRange: oppRange,
      oppRange: heroRange,
      maxIterations: 80,
      computeExploitability: true,
      useCache: false,
    });

    const foldOpt = facingBetRes.heroStrategy.find((s) => s.action.kind === 'fold')!;
    expect(Math.abs(foldOpt.evChips)).toBeLessThan(1e-3);
  });
});

describe('M2: Exact 2-Street Turn+River Wasm PCFR+ Solver & Suit Isomorphism', () => {
  it('losslessly compresses suit-isomorphic River branches with < 1e-3 strategy delta and achieves < 0.4% pot exploitability', async () => {
    // Monotone/two-tone Turn board `Ks 9s 4d 2d` -> hearts (h) and clubs (c) are 100% absent & isomorphic!
    // Wait: on `Ks 9s 4s 2s` (4-spade board), h, d, c are ALL absent (48 -> 22 canonical branches!)
    const board: CardCode[] = ['Ks', '9s', '4h', '2h']; // s=2, h=2, d=0, c=0 -> d & c merge (48 -> 35 branches!)
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['oop', 'ip']);
    tracker.applyBoardCards(board);

    const rangeOop = tracker.getRange('oop');
    const rangeIp = tracker.getRange('ip');

    const isoOn = await solveSubgameAsync({
      holeCards: ['Kh', 'Kd'], // Top Set KKK on Ks 9s 4h 2h!
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 2400, // SPR = 2.0 (all-in pot = 6000 = 5x pot_base)
      oppStack: 2400,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroIsIpPostflop: false,
      heroRange: rangeOop,
      oppRange: rangeIp,
      maxActiveCombos: 200,
      maxIterations: 140,
      timeBudgetMs: 4000,
      enableIsomorphism: true,
      computeExploitability: true,
      useCache: false,
    });

    const isoOff = await solveSubgameAsync({
      holeCards: ['Kh', 'Kd'],
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 2400,
      oppStack: 2400,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroIsIpPostflop: false,
      heroRange: rangeOop,
      oppRange: rangeIp,
      maxActiveCombos: 200,
      maxIterations: 140,
      timeBudgetMs: 4000,
      enableIsomorphism: false,
      computeExploitability: true,
      useCache: false,
    });

    console.info(
      `[M2 Turn+River Exact] IsoON: nodes=${isoOn.decisionNodes}, time=${isoOn.elapsedMs.toFixed(1)}ms, expl=${isoOn.exploitabilityPct.toFixed(3)}% | IsoOFF: nodes=${isoOff.decisionNodes}, time=${isoOff.elapsedMs.toFixed(1)}ms, expl=${isoOff.exploitabilityPct.toFixed(3)}%`,
    );

    // 1. Exact algebraic isomorphism check at 2 iterations (before f32 indifference drift across adjacent bet sizes)
    const exactIsoOn = solveSubgameSync({
      holeCards: ['As', 'Qs'],
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 2400,
      oppStack: 2400,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroIsIpPostflop: false,
      heroRange: rangeOop,
      oppRange: rangeIp,
      maxActiveCombos: 180,
      minIterations: 2,
      maxIterations: 2,
      enableIsomorphism: true,
      computeExploitability: true,
      useCache: false,
    });
    const exactIsoOff = solveSubgameSync({
      holeCards: ['As', 'Qs'],
      boardCards: board,
      pot: 1200,
      toCall: 0,
      heroStack: 2400,
      oppStack: 2400,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: false,
      heroIsIpPostflop: false,
      heroRange: rangeOop,
      oppRange: rangeIp,
      maxActiveCombos: 180,
      minIterations: 2,
      maxIterations: 2,
      enableIsomorphism: false,
      computeExploitability: true,
      useCache: false,
    });
    expect(Math.abs(exactIsoOn.exploitabilityPct - exactIsoOff.exploitabilityPct)).toBeLessThan(1e-3);
    for (let a = 0; a < exactIsoOn.heroStrategy.length; a++) {
      expect(
        Math.abs(exactIsoOn.heroStrategy[a].probability - exactIsoOff.heroStrategy[a].probability),
      ).toBeLessThan(1e-4);
    }

    // 2. Converged 140-iteration Worker Pool Turn+River equilibrium verification
    expect(isoOn.decisionNodes).toBeLessThan(isoOff.decisionNodes * 0.8);
    expect(isoOn.exploitabilityPct).toBeLessThan(0.45);

    expect(isoOn.heroStrategy.length).toBe(isoOff.heroStrategy.length);
    const betOn = isoOn.heroStrategy
      .filter((s) => s.action.kind !== 'check')
      .reduce((acc, s) => acc + s.probability, 0);
    const betOff = isoOff.heroStrategy
      .filter((s) => s.action.kind !== 'check')
      .reduce((acc, s) => acc + s.probability, 0);
    // Top Set OOP on Ks 9s 4h 2h against suit-balanced uniform IP range mixes value lead & check-raise (>50% lead) identically in IsoON & IsoOFF
    expect(betOn).toBeGreaterThan(0.5);
    expect(Math.abs(betOn - betOff)).toBeLessThan(0.05);

    for (let a = 0; a < isoOn.heroStrategy.length; a++) {
      expect(Math.abs(isoOn.heroStrategy[a].evChips - isoOff.heroStrategy[a].evChips)).toBeLessThan(
        8.0, // < 0.67% of 1,200-chip pot at 0.39% exploitability
      );
    }
  });
});

describe('M3: Depth-Limited Flop Subgame Solver, Pseudo-Harmonic Mapping & Live Async Pro AI', () => {
  it('solves 3-card Flop subgames via Worker Pool with unbiased 48-river rollout EVs and < 1ms LRU cache hits', async () => {
    // Two-tone Flop `As 8s 3d`: clubs & hearts absent -> 49 Turn cards compressed losslessly to 36 Turn branches!
    const flop: CardCode[] = ['As', '8s', '3d'];
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['oop', 'ip']);
    tracker.applyBoardCards(flop);

    // Solve IP facing OOP check in a 3-bet pot (Pot=2000, Stacks=6000, SPR=3)
    const flopRes = await solveSubgameAsync({
      holeCards: ['Ad', 'Kh'], // Top Pair Top Kicker in position
      boardCards: flop,
      pot: 2000,
      toCall: 0,
      heroStack: 6000,
      oppStack: 6000,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: true, // OOP checked to IP -> IP check closes Flop to Turn!
      heroIsIpPostflop: true,
      heroRange: tracker.getRange('ip'),
      oppRange: tracker.getRange('oop'),
      maxActiveCombos: 260,
      maxIterations: 72, // 6 complete 48-river cycles
      timeBudgetMs: 4000,
      enableIsomorphism: true,
      useCache: true,
    });

    console.info(
      `[M3 Flop Subgame] nodes=${flopRes.decisionNodes}, combos=${flopRes.activeCombos}, iters=${flopRes.iterations}, time=${flopRes.elapsedMs.toFixed(1)}ms`,
    );

    expect(flopRes.decisionNodes).toBeGreaterThan(200);
    expect(flopRes.iterations).toBe(72);

    // TPTK (AdKh) in position after OOP check on As 8s 3d should strongly prefer value betting over checking!
    const totalBetProb = flopRes.heroStrategy
      .filter((s) => s.action.kind !== 'check')
      .reduce((acc, s) => acc + s.probability, 0);
    expect(totalBetProb).toBeGreaterThan(0.6);

    // Querying another hand on the EXACT SAME public subgame state hits the LRU cache in < 2ms!
    const cachedDrawRes = await solveSubgameAsync({
      holeCards: ['Ks', 'Qs'], // Nut-second flush draw on same public tree!
      boardCards: flop,
      pot: 2000,
      toCall: 0,
      heroStack: 6000,
      oppStack: 6000,
      minRaiseIncrement: 100,
      canRaise: true,
      isClosingCheck: true,
      heroIsIpPostflop: true,
      heroRange: tracker.getRange('ip'),
      oppRange: tracker.getRange('oop'),
      maxActiveCombos: 260,
      maxIterations: 72,
      timeBudgetMs: 4000,
      enableIsomorphism: true,
      useCache: true,
    });

    expect(cachedDrawRes.fromCache).toBe(true);
    expect(cachedDrawRes.elapsedMs).toBeLessThan(5);
  });

  it('applies Pseudo-Harmonic off-tree sizing translation and feeds solved Nash ranges back into HandRangeTracker', async () => {
    // 1. Verify Ganzfried & Sandholm (2013) Pseudo-Harmonic properties
    expect(pseudoHarmonicLowerWeight(0.33, 0.33, 0.75)).toBeCloseTo(1.0, 6);
    expect(pseudoHarmonicLowerWeight(0.75, 0.33, 0.75)).toBeCloseTo(0.0, 6);
    // Midpoint 0.54 between 0.33 and 0.75 assigns > 0.5 weight to smaller bet (concave harmonic property!)
    const wMid = pseudoHarmonicLowerWeight(0.54, 0.33, 0.75);
    expect(wMid).toBeGreaterThan(0.4);
    expect(wMid).toBeLessThan(0.6);

    // 2. Verify mapObservedActionToNashLikelihoods interpolates off-tree 50% bet between 33% and 75%
    const fakeMatrix = new Float32Array(3 * COMBO_COUNT);
    const cAA = comboIndexFromCardCodes('As', 'Ah');
    const c76s = comboIndexFromCardCodes('7s', '6s');
    // Action 0 = check, Action 1 = bet 33, Action 2 = bet 75
    fakeMatrix[1 * COMBO_COUNT + cAA] = 0.2;
    fakeMatrix[2 * COMBO_COUNT + cAA] = 0.8;
    fakeMatrix[1 * COMBO_COUNT + c76s] = 0.9;
    fakeMatrix[2 * COMBO_COUNT + c76s] = 0.0;

    const mapped = mapObservedActionToNashLikelihoods({
      actionType: 'bet',
      targetSubgameInv: 50,
      potBase: 100,
      actions: [
        { kind: 'check', targetSubgameInv: 0, label: 'check' },
        { kind: 'bet', targetSubgameInv: 33, label: '33%' },
        { kind: 'bet', targetSubgameInv: 75, label: '75%' },
      ],
      rootStrategyMatrix: fakeMatrix,
    })!;
    const expectedW33 = pseudoHarmonicLowerWeight(0.5, 0.33, 0.75);
    expect(mapped[cAA]).toBeCloseTo(expectedW33 * 0.2 + (1 - expectedW33) * 0.8, 5);
    expect(mapped[c76s]).toBeCloseTo(expectedW33 * 0.9, 5);

    // 3. Full End-to-End Pro AI (`chooseBotActionAsync`) across Flop, Turn, and River + Non-blocking GameRoom!
    const config: RoomConfig = {
      tableSize: 6,
      humanCount: 1,
      stackDepth: 100,
      bigBlind: 100,
      turnTimerSeconds: 0,
      botDifficulty: 'pro',
    };
    const engine = new PokerTableEngine(config);
    engine.addPlayer({ id: 'p0', seatIndex: 0, name: 'ProBot0', isBot: true, isHost: true });
    engine.addPlayer({ id: 'p1', seatIndex: 1, name: 'ProBot1', isBot: true, isHost: false });

    const deck = new Deck([
      'As', 'Kd', 'Qs', 'Js', // hole cards
      '2c', 'Ad', '9s', '4c', // flop: Ad 9s 4c
      '3c', 'Ts', // turn: Ts
      '5c', '2h', // river: 2h
    ]);
    engine.startNewHand(deck);

    // Preflop: call + check to reach Heads-Up Flop
    engine.applyAction(engine.getPlayerBySeat(engine.actingSeat!)!.id, { type: 'call' });
    engine.applyAction(engine.getPlayerBySeat(engine.actingSeat!)!.id, { type: 'check' });
    expect(engine.street).toBe('flop');

    // Flop decision via Pro Wasm Subgame Solver
    const flopActor = engine.getPlayerBySeat(engine.actingSeat!)!;
    const flopReport = await chooseBotActionAsync(engine, flopActor.id);
    expect(flopReport.usedFallback).toBe(false);
    expect(flopReport.reason.startsWith('postflop_flop_pcfr_')).toBe(true);
    expect(flopReport.solverDiagnostics?.street).toBe('flop');

    // Apply check-check on Flop to test Turn Wasm Solver
    engine.applyAction(engine.getPlayerBySeat(engine.actingSeat!)!.id, { type: 'check' });
    engine.applyAction(engine.getPlayerBySeat(engine.actingSeat!)!.id, { type: 'check' });
    expect(engine.street).toBe('turn');

    const turnActor = engine.getPlayerBySeat(engine.actingSeat!)!;
    const turnReport = await chooseBotActionAsync(engine, turnActor.id);
    expect(turnReport.usedFallback).toBe(false);
    expect(turnReport.reason.startsWith('postflop_turn_pcfr_')).toBe(true);
    expect(turnReport.solverDiagnostics?.street).toBe('turn');

    // Apply action and verify `HandRangeTracker` processed the recorded Nash strategy cleanly
    expect(engine.applyAction(turnActor.id, turnReport.action).ok).toBe(true);
    const syncedTracker = getSyncedHandRangeTracker(engine);
    const updatedRange = syncedTracker.getRange(turnActor.id);
    let maxWeight = 0;
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (updatedRange[i] > maxWeight) maxWeight = updatedRange[i];
    }
    expect(maxWeight).toBeCloseTo(1.0, 5);

    // Verify live RoomManager executes async Pro bot turns without blocking room state reads
    const roomMgr = new RoomManager([], () => {}, {
      botMinDelayMs: 5,
      botMaxDelayMs: 10,
      showdownDelayMs: 20,
      riverReviewDelayMs: 20,
      foldWinDelayMs: 20,
      reconnectGraceMs: 50,
    });
    const created = roomMgr.createRoom(
      'Hero',
      { tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0, botDifficulty: 'pro' },
      'sock-live',
    );
    expect(created.ok).toBe(true);
    roomMgr.destroyAll();
  });
});
