import { describe, expect, it } from 'vitest';
import type { CardCode, RoomConfig } from '@gto/shared';
import { PokerTableEngine } from '../src/engine/gameEngine.js';
import type { HandActionSnapshot } from '../src/engine/gameEngine.js';
import {
  CANONICAL_KEYS,
  COMBO_C0,
  COMBO_C1,
  COMBO_COUNT,
  HandRangeTracker,
  buildBoardComboProfile,
  comboIndexFromCardCodes,
  getSyncedHandRangeTracker,
} from '../src/ai/rangeTracker.js';
import {
  computePostflopDecision,
  estimateMonteCarloEquity,
  estimateRangeMonteCarloEquity,
} from '../src/ai/postflopEngine.js';
import { cardCodeToIndex } from '../src/engine/evaluator.js';

const BASE_CONFIG: RoomConfig = {
  tableSize: 9,
  humanCount: 1,
  stackDepth: 100,
  bigBlind: 100,
  turnTimerSeconds: 0,
};

function makeSnap(partial: Partial<HandActionSnapshot>): HandActionSnapshot {
  return {
    seq: 0,
    handNumber: 1,
    street: 'preflop',
    playerId: 'villain',
    position: 'UTG',
    actionType: 'raise',
    deltaAmount: 250,
    totalStreetBet: 250,
    isAllIn: false,
    potBefore: 150,
    toCallBefore: 100,
    currentBetBefore: 100,
    preflopRaiseCountBefore: 0,
    limperCountBefore: 0,
    stackBefore: 10000,
    effectiveStackBB: 100,
    activeOpponentsBefore: 8,
    isInPosition: false,
    wasPreflopAggressor: false,
    boardCards: [],
    ...partial,
  };
}

describe('L1 1326-Combo Range Tracker & Range vs. Range Equity', () => {
  it('initializes all 1326 unique combos and 169 canonical hand keys', () => {
    expect(COMBO_COUNT).toBe(1326);
    expect(CANONICAL_KEYS.length).toBe(169);

    const idx1 = comboIndexFromCardCodes('As', 'Kd');
    const idx2 = comboIndexFromCardCodes('Kd', 'As');
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx1).toBe(idx2);
  });

  it('narrows preflop ranges via Bayesian updates and enforces board card removal', () => {
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['hero', 'villain']);

    // Villain opens UTG, then 4-bets vs 3-bet in 9-max 100bb
    tracker.applyActionSnapshot(
      makeSnap({
        seq: 0,
        playerId: 'villain',
        position: 'UTG',
        actionType: 'raise',
        preflopRaiseCountBefore: 0,
        currentBetBefore: 100,
        totalStreetBet: 250,
      }),
      BASE_CONFIG,
      100,
    );
    tracker.applyActionSnapshot(
      makeSnap({
        seq: 1,
        playerId: 'villain',
        position: 'UTG',
        actionType: 'raise',
        preflopRaiseCountBefore: 2,
        currentBetBefore: 900,
        totalStreetBet: 2200,
      }),
      BASE_CONFIG,
      100,
    );

    const range = tracker.getRange('villain');
    const wAA = range[comboIndexFromCardCodes('As', 'Ah')];
    const wKK = range[comboIndexFromCardCodes('Ks', 'Kh')];
    const w72o = range[comboIndexFromCardCodes('7c', '2d')];

    expect(wAA).toBeGreaterThan(0.7);
    expect(wKK).toBeGreaterThan(0.7);
    expect(wAA / Math.max(1e-9, w72o)).toBeGreaterThan(20);

    // Apply board containing As -> all combos using As must be zeroed
    tracker.applyBoardCards(['As', '8d', '3c']);
    const asIdx = cardCodeToIndex('As');
    for (let i = 0; i < COMBO_COUNT; i++) {
      if (COMBO_C0[i] === asIdx || COMBO_C1[i] === asIdx) {
        expect(range[i]).toBe(0);
      }
    }
    // Unblocked AA combo (Ah Ad) remains strong
    expect(range[comboIndexFromCardCodes('Ah', 'Ad')]).toBeGreaterThan(0.7);
  });

  it('updates postflop ranges accurately for polarized raises vs calls without collapsing', () => {
    const board: CardCode[] = ['Ks', '8d', '3c'];
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['raiser', 'caller']);
    tracker.applyBoardCards(board);

    // Raiser check-raises on Ks 8d 3c
    tracker.applyActionSnapshot(
      makeSnap({
        street: 'flop',
        playerId: 'raiser',
        actionType: 'raise',
        potBefore: 600,
        toCallBefore: 400,
        currentBetBefore: 400,
        totalStreetBet: 1200,
        deltaAmount: 1200,
        stackBefore: 9000,
        activeOpponentsBefore: 1,
        boardCards: board,
      }),
      BASE_CONFIG,
      100,
    );

    const raiserRange = tracker.getRange('raiser');
    const set88 = raiserRange[comboIndexFromCardCodes('8h', '8c')];
    const twoPairK8 = raiserRange[comboIndexFromCardCodes('Kh', '8h')];
    const air72 = raiserRange[comboIndexFromCardCodes('7h', '2d')];
    expect(set88).toBeGreaterThan(air72 * 8);
    expect(twoPairK8).toBeGreaterThan(air72 * 8);

    // Caller calls a pot-sized bet on Ks 8d 3c
    tracker.applyActionSnapshot(
      makeSnap({
        street: 'flop',
        playerId: 'caller',
        actionType: 'call',
        potBefore: 600,
        toCallBefore: 600,
        currentBetBefore: 600,
        totalStreetBet: 600,
        deltaAmount: 600,
        stackBefore: 9000,
        activeOpponentsBefore: 1,
        boardCards: board,
      }),
      BASE_CONFIG,
      100,
    );

    const callerRange = tracker.getRange('caller');
    const topPairKQ = callerRange[comboIndexFromCardCodes('Kh', 'Qh')];
    const callerAir = callerRange[comboIndexFromCardCodes('7h', '2d')];
    expect(topPairKQ).toBeGreaterThan(callerAir * 5);

    // Stress off-GTO sequence: weights must remain finite and non-zero
    for (let k = 0; k < 5; k++) {
      tracker.applyActionSnapshot(
        makeSnap({
          street: 'flop',
          playerId: 'caller',
          actionType: 'raise',
          potBefore: 2000,
          toCallBefore: 1000,
          currentBetBefore: 1000,
          totalStreetBet: 3000,
          deltaAmount: 3000,
          stackBefore: 5000,
          activeOpponentsBefore: 1,
          boardCards: board,
        }),
        BASE_CONFIG,
        100,
      );
    }
    let sum = 0;
    for (let i = 0; i < COMBO_COUNT; i++) {
      expect(Number.isFinite(callerRange[i])).toBe(true);
      sum += callerRange[i];
    }
    expect(sum).toBeGreaterThan(0);
  });

  it('dramatically lowers medium Top Pair equity against a narrow 4-bet range vs uniform random', () => {
    const board: CardCode[] = ['Qs', '8d', '3c'];
    const heroCards: [CardCode, CardCode] = ['Qd', 'Jd'];

    // Build UTG 4-bet range (heavily weighted toward AA, KK, QQ, AKs, AQs)
    const tracker = new HandRangeTracker();
    tracker.resetForHand(['hero', 'utg']);
    tracker.applyActionSnapshot(
      makeSnap({
        playerId: 'utg',
        position: 'UTG',
        actionType: 'raise',
        preflopRaiseCountBefore: 0,
        currentBetBefore: 100,
        totalStreetBet: 250,
      }),
      BASE_CONFIG,
      100,
    );
    tracker.applyActionSnapshot(
      makeSnap({
        playerId: 'utg',
        position: 'UTG',
        actionType: 'raise',
        preflopRaiseCountBefore: 2,
        currentBetBefore: 900,
        totalStreetBet: 2200,
      }),
      BASE_CONFIG,
      100,
    );
    tracker.applyBoardCards(board);

    const uniformEq = estimateMonteCarloEquity(heroCards, board, 1, { maxRollouts: 600 }).equity;
    const rangeEq = estimateRangeMonteCarloEquity(heroCards, board, [tracker.getRange('utg')], {
      maxRollouts: 600,
      boardProfile: tracker.getBoardProfile(board),
    }).equity;

    // Against random cards, Qd Jd on Qs 8d 3c is ~80%+; against UTG 4-bet range (AA/KK/QQ/AK/AQ), it drops sharply (~40-44%)
    expect(uniformEq).toBeGreaterThan(0.75);
    expect(rangeEq).toBeLessThan(uniformEq - 0.28);
    expect(rangeEq).toBeLessThan(0.5);

    const decision = computePostflopDecision({
      street: 'flop',
      holeCards: heroCards,
      boardCards: board,
      pot: 4500,
      toCall: 0,
      stack: 7800,
      activeOpponents: 1,
      isInPosition: true,
      wasPreflopAggressor: false,
      canRaise: true,
      opponentRanges: [tracker.getRange('utg')],
      rangeContext: tracker.summarizeRangeComparison('hero', ['utg'], heroCards, board),
      boardProfile: tracker.getBoardProfile(board),
    });
    expect(decision.usedRangeEquity).toBe(true);
    expect(decision.equity).toBeLessThan(0.52);
  });

  it('computes EXACT zero-variance deterministic equity on heads-up river', () => {
    const board: CardCode[] = ['Ks', '8d', '3c', '4h', '2s'];
    const heroCards: [CardCode, CardCode] = ['Kd', 'Jd'];
    const boardProfile = buildBoardComboProfile(board);

    // Construct exact 2-combo opponent range: 50% As Ah (beats Kd Jd), 50% Qs Qh (loses to Kd Jd)
    const oppRange = new Float32Array(COMBO_COUNT).fill(0);
    oppRange[comboIndexFromCardCodes('As', 'Ah')] = 1.0;
    oppRange[comboIndexFromCardCodes('Qs', 'Qh')] = 1.0;

    const eq1 = estimateRangeMonteCarloEquity(heroCards, board, [oppRange], { boardProfile });
    const eq2 = estimateRangeMonteCarloEquity(heroCards, board, [oppRange], { boardProfile });

    expect(eq1.equity).toBeCloseTo(0.5, 6);
    expect(eq1.equity).toBe(eq2.equity);
    expect(eq1.rollouts).toBe(2);
    expect(eq1.elapsedMs).toBeLessThan(20);
  });

  it('strictly uses public information only (independent of hidden opponent hole cards)', () => {
    const config: RoomConfig = {
      tableSize: 6,
      humanCount: 1,
      stackDepth: 100,
      bigBlind: 100,
      turnTimerSeconds: 0,
    };

    const runScenarioWithOppCards = (oppCards: [CardCode, CardCode]) => {
      const engine = new PokerTableEngine(config);
      for (let i = 0; i < 6; i++) {
        engine.addPlayer({
          id: `p${i}`,
          seatIndex: i,
          name: `P${i}`,
          isBot: i > 0,
          isHost: i === 0,
        });
      }
      engine.startNewHand();

      // Override acting player's hole cards to verify tracker ignores private cards completely
      const firstActor = engine.getPlayerBySeat(engine.actingSeat!)!;
      firstActor.holeCards = oppCards;
      const legal = engine.getLegalActions(firstActor.id)!;
      engine.applyAction(firstActor.id, { type: 'raise', amount: Math.max(legal.minRaiseTo, 250) });

      const tracker = getSyncedHandRangeTracker(engine);
      return Float32Array.from(tracker.getRange(firstActor.id));
    };

    const rangeA = runScenarioWithOppCards(['As', 'Ah']);
    const rangeB = runScenarioWithOppCards(['7c', '2d']);

    for (let i = 0; i < COMBO_COUNT; i++) {
      expect(rangeA[i]).toBe(rangeB[i]);
    }
  });
});
