import { describe, expect, it } from 'vitest';
import {
  ALLOWED_BIG_BLINDS,
  ALLOWED_HUMAN_COUNTS,
  ALLOWED_STACK_DEPTHS,
  ALLOWED_TABLE_SIZES,
  HandCategory,
  MAX_RAISES_PER_STREET,
  validateRoomConfig,
} from '@gto/shared';
import type { CardCode, RoomConfig } from '@gto/shared';
import { Deck } from '../src/engine/deck.js';
import { cardCodeToIndex, evaluateBestHand, fastScoreCards } from '../src/engine/evaluator.js';
import { buildPots, settlePots } from '../src/engine/potManager.js';
import { PokerTableEngine } from '../src/engine/gameEngine.js';

function makeConfig(overrides: Partial<RoomConfig> = {}): RoomConfig {
  return {
    tableSize: 6,
    humanCount: 1,
    stackDepth: 100,
    bigBlind: 20,
    turnTimerSeconds: 0,
    ...overrides,
  };
}

/**
 * Helper to create a deterministic deck where players are dealt specific hole cards
 * in clockwise dealing order from SB (round 1 then round 2), followed by burns and board cards.
 */
function buildDeterministicDeck(
  holeCardsInDealOrderFromSB: Array<[CardCode, CardCode]>,
  board: [CardCode, CardCode, CardCode, CardCode, CardCode],
): Deck {
  const used = new Set<CardCode>();
  const seq: CardCode[] = [];

  for (const [c1] of holeCardsInDealOrderFromSB) {
    seq.push(c1);
    used.add(c1);
  }
  for (const [, c2] of holeCardsInDealOrderFromSB) {
    seq.push(c2);
    used.add(c2);
  }

  for (const b of board) used.add(b);

  // Pick 3 unused burn cards
  const allRanks = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
  const allSuits = ['s', 'h', 'd', 'c'];
  const burns: CardCode[] = [];
  for (const s of allSuits) {
    for (const r of allRanks) {
      const code = `${r}${s}`;
      if (!used.has(code)) {
        burns.push(code);
        used.add(code);
        if (burns.length === 3) break;
      }
    }
    if (burns.length === 3) break;
  }

  // Burn + Flop, Burn + Turn, Burn + River
  seq.push(burns[0], board[0], board[1], board[2]);
  seq.push(burns[1], board[3]);
  seq.push(burns[2], board[4]);
  return new Deck(seq);
}

describe('Room Configuration Validation', () => {
  it('accepts every allowed combination and rejects disallowed values', () => {
    for (const tableSize of ALLOWED_TABLE_SIZES) {
      for (const humanCount of ALLOWED_HUMAN_COUNTS) {
        for (const stackDepth of ALLOWED_STACK_DEPTHS) {
          for (const bigBlind of ALLOWED_BIG_BLINDS) {
            const res = validateRoomConfig({
              tableSize,
              humanCount,
              stackDepth,
              bigBlind,
              turnTimerSeconds: 30,
            });
            expect(res.valid).toBe(true);
            // Solo mode forces turn timer off
            if (humanCount === 1) {
              expect(res.config?.turnTimerSeconds).toBe(0);
            }
          }
        }
      }
    }

    expect(validateRoomConfig({ tableSize: 8 as never, humanCount: 1, stackDepth: 100, bigBlind: 10, turnTimerSeconds: 0 }).valid).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 0 as never, stackDepth: 100, bigBlind: 10, turnTimerSeconds: 0 }).valid).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 7 as never, stackDepth: 100, bigBlind: 10, turnTimerSeconds: 0 }).valid).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 1, stackDepth: 150 as never, bigBlind: 10, turnTimerSeconds: 0 }).valid).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 25 as never, turnTimerSeconds: 0 }).valid).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 }).config?.allowTopUp).toBe(true);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0, allowTopUp: false }).config?.allowTopUp).toBe(false);
    expect(validateRoomConfig({ tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0, allowTopUp: 'no' as never }).valid).toBe(false);
  });
});

describe('Hand Evaluator (7-choose-5 & Fast Bitmask Equivalence)', () => {
  it('ranks all 10 hand categories strictly in descending order', () => {
    const hands: Array<{ cat: HandCategory; cards: CardCode[] }> = [
      { cat: HandCategory.ROYAL_FLUSH, cards: ['As', 'Ks', 'Qs', 'Js', 'Ts', '2d', '3c'] },
      { cat: HandCategory.STRAIGHT_FLUSH, cards: ['9h', '8h', '7h', '6h', '5h', 'Ad', 'Kc'] },
      { cat: HandCategory.FOUR_OF_A_KIND, cards: ['Qd', 'Qs', 'Qh', 'Qc', 'As', '2d', '7c'] },
      { cat: HandCategory.FULL_HOUSE, cards: ['Ks', 'Kh', 'Kd', '9c', '9s', '2h', '4d'] },
      { cat: HandCategory.FLUSH, cards: ['Ac', 'Jc', '8c', '5c', '2c', 'Kd', 'Qh'] },
      { cat: HandCategory.STRAIGHT, cards: ['Th', '9s', '8d', '7c', '6h', '2s', '2d'] },
      { cat: HandCategory.THREE_OF_A_KIND, cards: ['Js', 'Jh', 'Jd', 'Ac', '7s', '4h', '2d'] },
      { cat: HandCategory.TWO_PAIR, cards: ['As', 'Ah', 'Kd', 'Kc', 'Qs', '5h', '3d'] },
      { cat: HandCategory.ONE_PAIR, cards: ['Ts', 'Th', 'Ad', 'Kc', '8s', '3h', '2d'] },
      { cat: HandCategory.HIGH_CARD, cards: ['As', 'Kd', 'Jc', '8h', '5s', '3d', '2c'] },
    ];

    const evals = hands.map((h) => evaluateBestHand(h.cards));
    for (let i = 0; i < hands.length; i++) {
      expect(evals[i].category).toBe(hands[i].cat);
      if (i > 0) {
        expect(evals[i - 1].score).toBeGreaterThan(evals[i].score);
      }
      // Verify fastScoreCards matches evaluateBestHand exact integer score
      const indices = hands[i].cards.map(cardCodeToIndex);
      expect(fastScoreCards(indices, indices.length)).toBe(evals[i].score);
    }
  });

  it('correctly evaluates A-2-3-4-5 wheel straight and wheel straight flush below 6-high', () => {
    const wheel = evaluateBestHand(['As', '2d', '3c', '4h', '5s', 'Kd', 'Qc']);
    const sixHigh = evaluateBestHand(['6s', '2d', '3c', '4h', '5s', 'Kd', 'Qc']);
    expect(wheel.category).toBe(HandCategory.STRAIGHT);
    expect(wheel.tiebreakers).toEqual([5]);
    expect(sixHigh.score).toBeGreaterThan(wheel.score);

    const wheelSF = evaluateBestHand(['Ah', '2h', '3h', '4h', '5h', 'Ks', 'Kd']);
    const sixHighSF = evaluateBestHand(['6h', '2h', '3h', '4h', '5h', 'Ks', 'Kd']);
    expect(wheelSF.category).toBe(HandCategory.STRAIGHT_FLUSH);
    expect(wheelSF.tiebreakers).toEqual([5]);
    expect(sixHighSF.score).toBeGreaterThan(wheelSF.score);
  });

  it('resolves kicker tie-breakers accurately for pairs, two-pair, trips, and flushes', () => {
    const pairAK = evaluateBestHand(['As', 'Ad', 'Kh', '7c', '4s', '2d', '3c']);
    const pairAQ = evaluateBestHand(['Ac', 'Ah', 'Qh', '7c', '4s', '2d', '3c']);
    expect(pairAK.score).toBeGreaterThan(pairAQ.score);

    const twoPairKicker = evaluateBestHand(['Ks', 'Kd', '9h', '9c', 'As', '2d', '3h']);
    const twoPairLowerKicker = evaluateBestHand(['Kh', 'Kc', '9s', '9d', 'Qs', '2d', '3h']);
    expect(twoPairKicker.score).toBeGreaterThan(twoPairLowerKicker.score);

    const flushA9 = evaluateBestHand(['As', 'Js', '9s', '5s', '2s', 'Kd', 'Qc']);
    const flushA8 = evaluateBestHand(['Ah', 'Jh', '8h', '5h', '2h', 'Kd', 'Qc']);
    expect(flushA9.score).toBeGreaterThan(flushA8.score);
  });

  it('produces identical scores on play-the-board splits', () => {
    const board: CardCode[] = ['As', 'Ks', 'Qs', 'Js', 'Ts'];
    const p1 = evaluateBestHand(['2d', '3c', ...board]);
    const p2 = evaluateBestHand(['9h', '8d', ...board]);
    expect(p1.category).toBe(HandCategory.ROYAL_FLUSH);
    expect(p1.score).toBe(p2.score);
  });

  it('matches evaluateBestHand and fastScoreCards across 200 random 7-card hands', () => {
    for (let i = 0; i < 200; i++) {
      const deck = new Deck();
      const cards = Array.from({ length: 7 }, () => deck.dealOne());
      const exact = evaluateBestHand(cards);
      const fast = fastScoreCards(cards.map(cardCodeToIndex), 7);
      expect(fast).toBe(exact.score);
    }
  });
});

describe('PotManager & Multi-Level Side Pots', () => {
  it('splits 3-way unequal all-ins into Main Pot and Side Pot 1 accurately', () => {
    const pots = buildPots([
      { playerId: 'A', totalCommitted: 100, hasFolded: false },
      { playerId: 'B', totalCommitted: 300, hasFolded: false },
      { playerId: 'C', totalCommitted: 300, hasFolded: false },
    ]);
    expect(pots).toHaveLength(2);
    expect(pots[0]).toEqual({
      id: 0,
      amount: 300,
      eligiblePlayerIds: ['A', 'B', 'C'],
      isMain: true,
    });
    expect(pots[1]).toEqual({
      id: 1,
      amount: 400,
      eligiblePlayerIds: ['B', 'C'],
      isMain: false,
    });

    // A has strongest hand (wins Main 300), C beats B (wins Side 400)
    const hands = new Map([
      ['A', evaluateBestHand(['As', 'Ah', 'Ad', 'Kc', 'Qs', '2d', '3c'])],
      ['B', evaluateBestHand(['Ks', 'Kh', '2d', '3c', '7s', '9d', 'Jc'])],
      ['C', evaluateBestHand(['Qs', 'Qh', 'Qd', '4c', '5s', '2d', '8c'])],
    ]);
    const payouts = settlePots(pots, hands, ['A', 'B', 'C'], false);
    expect(payouts[0].perWinnerAmounts).toEqual({ A: 300 });
    expect(payouts[1].perWinnerAmounts).toEqual({ C: 400 });
  });

  it('splits 4-way unequal all-ins with dead folded money into 3 independent pots', () => {
    const pots = buildPots([
      { playerId: 'P1', totalCommitted: 50, hasFolded: false },
      { playerId: 'P2', totalCommitted: 150, hasFolded: false },
      { playerId: 'P3', totalCommitted: 400, hasFolded: false },
      { playerId: 'P4', totalCommitted: 400, hasFolded: false },
      { playerId: 'F1', totalCommitted: 100, hasFolded: true },
    ]);
    // Main (0..50): 5 * 50 = 250 -> P1,P2,P3,P4
    // Side 1 (50..100 + 100..150 coalesced because eligible=[P2,P3,P4]):
    //   50..100: 4 * 50 = 200; 100..150: 3 * 50 = 150 => total 350 -> P2,P3,P4
    // Side 2 (150..400): 2 * 250 = 500 -> P3,P4
    expect(pots).toHaveLength(3);
    expect(pots[0].amount).toBe(250);
    expect(pots[0].eligiblePlayerIds).toEqual(['P1', 'P2', 'P3', 'P4']);
    expect(pots[1].amount).toBe(350);
    expect(pots[1].eligiblePlayerIds).toEqual(['P2', 'P3', 'P4']);
    expect(pots[2].amount).toBe(500);
    expect(pots[2].eligiblePlayerIds).toEqual(['P3', 'P4']);
    expect(pots.reduce((s, p) => s + p.amount, 0)).toBe(50 + 150 + 400 + 400 + 100);
  });

  it('awards indivisible odd chips to the first winning player clockwise from the Button', () => {
    const pots = buildPots([
      { playerId: 'BTN', totalCommitted: 50, hasFolded: false },
      { playerId: 'SB', totalCommitted: 50, hasFolded: false },
      { playerId: 'FOLD', totalCommitted: 1, hasFolded: true },
    ]);
    const tieHand = evaluateBestHand(['As', 'Ks', 'Qs', 'Js', 'Ts', '2d', '3c']);
    const hands = new Map([
      ['BTN', tieHand],
      ['SB', tieHand],
    ]);
    // Clockwise from left of button: SB is first, BTN is second
    const payouts = settlePots(pots, hands, ['SB', 'FOLD', 'BTN'], false);
    expect(payouts[0].amount).toBe(101);
    expect(payouts[0].perWinnerAmounts).toEqual({ SB: 51, BTN: 50 });
    expect(payouts[0].oddChipRecipientId).toBe('SB');
  });
});

describe('PokerTableEngine Rules & Betting State Machine', () => {
  it('assigns exact positions and rotates Button/SB/BB across 6, 9, and 12-player tables', () => {
    for (const tableSize of [6, 9, 12] as const) {
      const engine = new PokerTableEngine(makeConfig({ tableSize }));
      for (let i = 0; i < tableSize; i++) {
        engine.addPlayer({ id: `p${i}`, seatIndex: i, name: `P${i}`, isBot: true, isHost: i === 0 });
      }
      engine.startNewHand();
      expect(engine.buttonSeat).toBe(0);
      expect(engine.sbSeat).toBe(1);
      expect(engine.bbSeat).toBe(2);
      expect(engine.getPlayerBySeat(0)!.position).toBe('BTN');
      expect(engine.getPlayerBySeat(1)!.position).toBe('SB');
      expect(engine.getPlayerBySeat(2)!.position).toBe('BB');
      expect(engine.getPlayerBySeat(3)!.position).toBe('UTG');
      expect(engine.getPlayerBySeat(tableSize - 1)!.position).toBe('CO');
      // UTG acts first preflop
      expect(engine.actingSeat).toBe(3);

      // Fold everyone around to BB to complete hand 1
      while (engine.handInProgress && engine.actingSeat !== null) {
        const actor = engine.getPlayerBySeat(engine.actingSeat)!;
        engine.applyAction(actor.id, { type: 'fold' });
      }
      expect(engine.verifyChipConservation().conserved).toBe(true);

      // Start hand 2 -> Button rotates to seat 1, SB to seat 2, BB to seat 3
      engine.startNewHand();
      expect(engine.buttonSeat).toBe(1);
      expect(engine.sbSeat).toBe(2);
      expect(engine.bbSeat).toBe(3);
      expect(engine.getPlayerBySeat(1)!.position).toBe('BTN');
      expect(engine.getPlayerBySeat(2)!.position).toBe('SB');
      expect(engine.getPlayerBySeat(3)!.position).toBe('BB');
    }
  });

  it('enforces minimum bet (1BB) and minimum raise increment math', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20, stackDepth: 100 }));
    for (let i = 0; i < 6; i++) {
      engine.addPlayer({ id: `p${i}`, seatIndex: i, name: `P${i}`, isBot: false, isHost: i === 0 });
    }
    engine.startNewHand();
    // Seat 3 (UTG) acts first preflop, currentBet=20, minRaiseIncrement=20 -> minRaiseTo=40
    const utg = engine.getPlayerBySeat(3)!;
    const legal1 = engine.getLegalActions(utg.id)!;
    expect(legal1.minRaiseTo).toBe(40);
    // Reject under-raise of 35
    expect(engine.applyAction(utg.id, { type: 'raise', amount: 35 }).ok).toBe(false);
    // Accept raise to 70 (increment = +50)
    expect(engine.applyAction(utg.id, { type: 'raise', amount: 70 }).ok).toBe(true);

    // Next seat 4 (HJ): minRaiseTo must be 70 + 50 = 120
    const hj = engine.getPlayerBySeat(4)!;
    const legal2 = engine.getLegalActions(hj.id)!;
    expect(legal2.minRaiseTo).toBe(120);
    expect(engine.applyAction(hj.id, { type: 'raise', amount: 110 }).ok).toBe(false);
    expect(engine.applyAction(hj.id, { type: 'raise', amount: 120 }).ok).toBe(true);
  });

  it('enforces TDA short all-in non-reopening rule for players who already acted', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20, stackDepth: 100 }));
    // Give seat 5 (CO) a short stack of 90 so they can only shove +20 over a 70 open (increment 20 < 50)
    for (let i = 0; i < 6; i++) {
      engine.addPlayer({
        id: `p${i}`,
        seatIndex: i,
        name: `P${i}`,
        isBot: false,
        isHost: i === 0,
        stack: i === 5 ? 90 : 2000,
      });
    }
    engine.startNewHand();
    // UTG (seat 3) raises to 70 (increment = 50)
    expect(engine.applyAction('p3', { type: 'raise', amount: 70 }).ok).toBe(true);
    // HJ (seat 4) calls 70
    expect(engine.applyAction('p4', { type: 'call' }).ok).toBe(true);
    // CO (seat 5) shoves all-in for 90 (+20 < minRaiseIncrement 50 -> SHORT ALL-IN!)
    expect(engine.applyAction('p5', { type: 'allin' }).ok).toBe(true);
    // BTN (seat 0) has NOT acted yet -> CAN still raise (to at least 90 + 50 = 140), but folds here
    expect(engine.getLegalActions('p0')!.canRaise).toBe(true);
    expect(engine.getLegalActions('p0')!.minRaiseTo).toBe(140);
    expect(engine.applyAction('p0', { type: 'fold' }).ok).toBe(true);
    // SB (seat 1) and BB (seat 2) fold
    expect(engine.applyAction('p1', { type: 'fold' }).ok).toBe(true);
    expect(engine.applyAction('p2', { type: 'fold' }).ok).toBe(true);

    // Back to UTG (seat 3) who ALREADY acted at 70 -> betting is NOT reopened!
    expect(engine.actingSeat).toBe(3);
    const utgLegal = engine.getLegalActions('p3')!;
    expect(utgLegal.canRaise).toBe(false);
    expect(utgLegal.callAmount).toBe(20);
    expect(engine.applyAction('p3', { type: 'raise', amount: 200 }).ok).toBe(false);
    expect(engine.applyAction('p3', { type: 'allin' }).ok).toBe(false);
    // Calling 20 is legal
    expect(engine.applyAction('p3', { type: 'call' }).ok).toBe(true);

    // Back to HJ (seat 4) who ALSO already acted -> cannot raise either
    expect(engine.actingSeat).toBe(4);
    expect(engine.getLegalActions('p4')!.canRaise).toBe(false);
    expect(engine.applyAction('p4', { type: 'call' }).ok).toBe(true);
    expect(engine.street).toBe('flop');
  });

  it('wins immediately without showing cards when all opponents fold', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20 }));
    for (let i = 0; i < 6; i++) {
      engine.addPlayer({ id: `p${i}`, seatIndex: i, name: `P${i}`, isBot: false, isHost: i === 0 });
    }
    engine.startNewHand();
    // UTG raises to 60, everyone else folds
    expect(engine.applyAction('p3', { type: 'raise', amount: 60 }).ok).toBe(true);
    for (const id of ['p4', 'p5', 'p0', 'p1', 'p2']) {
      expect(engine.applyAction(id, { type: 'fold' }).ok).toBe(true);
    }
    expect(engine.handInProgress).toBe(false);
    expect(engine.getPlayerById('p3')!.shownAtShowdown).toBe(false);
    // UTG wins SB (10) + BB (20) = +30 net profit
    expect(engine.getPlayerById('p3')!.stack).toBe(2030);
    expect(engine.verifyChipConservation().conserved).toBe(true);
  });

  it('orders showdown reveals starting with River last aggressor, or left of Button if checked down', () => {
    // Case 1: Checked down river -> SB/left of BTN reveals first
    const engine1 = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20 }));
    for (let i = 0; i < 6; i++) {
      engine1.addPlayer({ id: `p${i}`, seatIndex: i, name: `P${i}`, isBot: false, isHost: i === 0 });
    }
    const deck1 = buildDeterministicDeck(
      [
        ['As', 'Kd'], // seat 1 (SB)
        ['Qs', 'Jd'], // seat 2 (BB)
        ['2c', '7d'], // seat 3
        ['3c', '8d'], // seat 4
        ['4c', '9d'], // seat 5
        ['Ah', 'Kh'], // seat 0 (BTN)
      ],
      ['Ac', '5s', '9s', '2h', '6c'],
    );
    engine1.startNewHand(deck1);
    // UTG/HJ/CO fold, BTN calls, SB calls, BB checks
    engine1.applyAction('p3', { type: 'fold' });
    engine1.applyAction('p4', { type: 'fold' });
    engine1.applyAction('p5', { type: 'fold' });
    engine1.applyAction('p0', { type: 'call' });
    engine1.applyAction('p1', { type: 'call' });
    engine1.applyAction('p2', { type: 'check' });
    // Check down flop, turn, river
    for (let s = 0; s < 3; s++) {
      engine1.applyAction('p1', { type: 'check' });
      engine1.applyAction('p2', { type: 'check' });
      engine1.applyAction('p0', { type: 'check' });
    }
    const reveals1 = engine1.handHistory.filter((e) => e.kind === 'showdown_reveal');
    expect(reveals1.map((r) => (r.kind === 'showdown_reveal' ? r.playerId : ''))).toEqual([
      'p1', // SB (first left of BTN)
      'p2', // BB
      'p0', // BTN
    ]);

    // Case 2: River aggressor (BTN p0 bets, SB p1 calls, BB p2 folds) -> BTN reveals first
    const engine2 = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20 }));
    for (let i = 0; i < 6; i++) {
      engine2.addPlayer({ id: `p${i}`, seatIndex: i, name: `P${i}`, isBot: false, isHost: i === 0 });
    }
    const deck2 = buildDeterministicDeck(
      [
        ['As', 'Kd'], // SB
        ['Qs', 'Jd'], // BB
        ['2c', '7d'],
        ['3c', '8d'],
        ['4c', '9d'],
        ['Ah', 'Kh'], // BTN
      ],
      ['Ac', '5s', '9s', '2h', '6c'],
    );
    engine2.startNewHand(deck2);
    engine2.applyAction('p3', { type: 'fold' });
    engine2.applyAction('p4', { type: 'fold' });
    engine2.applyAction('p5', { type: 'fold' });
    engine2.applyAction('p0', { type: 'call' });
    engine2.applyAction('p1', { type: 'call' });
    engine2.applyAction('p2', { type: 'check' });
    // Check flop & turn
    for (let s = 0; s < 2; s++) {
      engine2.applyAction('p1', { type: 'check' });
      engine2.applyAction('p2', { type: 'check' });
      engine2.applyAction('p0', { type: 'check' });
    }
    // River: p1 checks, p2 checks, p0 bets 40, p1 calls, p2 folds
    engine2.applyAction('p1', { type: 'check' });
    engine2.applyAction('p2', { type: 'check' });
    engine2.applyAction('p0', { type: 'bet', amount: 40 });
    engine2.applyAction('p1', { type: 'call' });
    engine2.applyAction('p2', { type: 'fold' });

    const reveals2 = engine2.handHistory.filter((e) => e.kind === 'showdown_reveal');
    expect(reveals2.map((r) => (r.kind === 'showdown_reveal' ? r.playerId : ''))).toEqual([
      'p0', // River aggressor reveals first
      'p1',
    ]);
    expect(engine2.verifyChipConservation().conserved).toBe(true);
  });

  it('runs out full 4-way unequal all-in with burn cards and exact multi-pot settlement', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20 }));
    // Distinct stacks for 4 contenders
    const stacks = [1000, 100, 300, 600, 1000, 1000];
    for (let i = 0; i < 6; i++) {
      engine.addPlayer({
        id: `p${i}`,
        seatIndex: i,
        name: `P${i}`,
        isBot: false,
        isHost: i === 0,
        stack: stacks[i],
      });
    }
    // Deal order from SB (seat 1): p1(100), p2(300), p3(600), p4(1000), p5(1000), p0(1000)
    const deck = buildDeterministicDeck(
      [
        ['As', 'Ah'], // p1 (100): makes set of Aces -> wins Main Pot!
        ['Ks', 'Kh'], // p2 (300): makes set of Kings -> wins Side Pot 1!
        ['Qs', 'Qh'], // p3 (600): makes set of Queens -> wins Side Pot 2!
        ['Js', 'Jh'], // p4 (1000): folds
        ['Ts', 'Th'], // p5 (1000): folds
        ['2d', '3d'], // p0 (1000): loses all contested pots, gets uncalled 400 refunded!
      ],
      ['Ac', 'Kd', 'Qc', '7s', '8h'],
    );
    engine.startNewHand(deck);
    // UTG (p3, 600) shoves all-in
    expect(engine.applyAction('p3', { type: 'allin' }).ok).toBe(true);
    // HJ (p4) & CO (p5) fold
    expect(engine.applyAction('p4', { type: 'fold' }).ok).toBe(true);
    expect(engine.applyAction('p5', { type: 'fold' }).ok).toBe(true);
    // BTN (p0, 1000) shoves all-in
    expect(engine.applyAction('p0', { type: 'allin' }).ok).toBe(true);
    // SB (p1, 100) calls all-in
    expect(engine.applyAction('p1', { type: 'call' }).ok).toBe(true);
    // BB (p2, 300) calls all-in -> auto runout to showdown!
    expect(engine.applyAction('p2', { type: 'call' }).ok).toBe(true);

    expect(engine.handInProgress).toBe(false);
    expect(engine.communityCards).toHaveLength(5);
    expect(engine.burnCards).toHaveLength(3);
    // Main pot: 4 * 100 = 400 -> p1
    // Side pot 1: 3 * 200 = 600 -> p2
    // Side pot 2: 2 * 300 = 600 -> p3
    // Uncalled 400 refunded to p0
    expect(engine.getPlayerById('p1')!.stack).toBe(400);
    expect(engine.getPlayerById('p2')!.stack).toBe(600);
    expect(engine.getPlayerById('p3')!.stack).toBe(600);
    expect(engine.getPlayerById('p0')!.stack).toBe(400);
    expect(engine.verifyChipConservation().conserved).toBe(true);
  });

  it('handles top-up requests between hands and bot auto-rebuys while preserving chip conservation', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20, stackDepth: 100 }));
    engine.addPlayer({ id: 'h0', seatIndex: 0, name: 'Hero', isBot: false, isHost: true, stack: 1200 });
    engine.addPlayer({ id: 'b1', seatIndex: 1, name: 'Bot1', isBot: true, isHost: false, stack: 500 });
    for (let i = 2; i < 6; i++) {
      engine.addPlayer({ id: `b${i}`, seatIndex: i, name: `Bot${i}`, isBot: true, isHost: false });
    }

    const res = engine.requestTopUp('h0');
    expect(res.ok).toBe(true);
    expect(res.appliedImmediately).toBe(true);
    expect(engine.getPlayerById('h0')!.stack).toBe(2000);

    // Starting hand triggers bot auto-rebuy for b1 (500 < 1000 threshold -> topped up to 2000)
    engine.startNewHand();
    expect(engine.getPlayerById('b1')!.totalCommitted + engine.getPlayerById('b1')!.stack).toBe(2000);
    expect(engine.verifyChipConservation().conserved).toBe(true);
  });

  it('handles heads-up (2 active players) blind posting and turn order correctly', () => {
    const engine = new PokerTableEngine(makeConfig({ tableSize: 6, bigBlind: 20 }));
    engine.addPlayer({ id: 'p0', seatIndex: 0, name: 'P0', isBot: false, isHost: true });
    engine.addPlayer({ id: 'p1', seatIndex: 1, name: 'P1', isBot: true, isHost: false });
    engine.startNewHand();

    // In heads-up, BTN posts SB and acts FIRST preflop
    expect(engine.buttonSeat).toBe(0);
    expect(engine.sbSeat).toBe(0);
    expect(engine.bbSeat).toBe(1);
    expect(engine.actingSeat).toBe(0);
    // Live preflop blinds without all-in must display as 1 unified Main Pot (30), never artificial Side Pot 1
    expect(engine.pots).toHaveLength(1);
    expect(engine.pots[0].isMain).toBe(true);
    expect(engine.pots[0].amount).toBe(30);

    // BTN calls SB->BB, BB checks -> Flop: BB acts FIRST postflop!
    expect(engine.applyAction('p0', { type: 'call' }).ok).toBe(true);
    expect(engine.actingSeat).toBe(1);
    expect(engine.applyAction('p1', { type: 'check' }).ok).toBe(true);
    expect(engine.street).toBe('flop');
    expect(engine.actingSeat).toBe(1);
  });

  it('caps bets/raises per street at MAX_RAISES_PER_STREET and resets on the next street', () => {
    const engine = new PokerTableEngine(
      makeConfig({ tableSize: 6, bigBlind: 20, stackDepth: 200 }),
    );
    engine.addPlayer({ id: 'p0', seatIndex: 0, name: 'P0', isBot: false, isHost: true, stack: 10_000 });
    engine.addPlayer({ id: 'p1', seatIndex: 1, name: 'P1', isBot: false, isHost: false, stack: 10_000 });
    engine.startNewHand();

    // Preflop heads-up: p0 (BTN/SB) acts first
    // 4 raises allowed: 40 (open), 80 (3-bet), 120 (4-bet), 160 (5-bet / cap)
    expect(MAX_RAISES_PER_STREET).toBe(4);
    expect(engine.applyAction('p0', { type: 'raise', amount: 40 }).ok).toBe(true);
    expect(engine.applyAction('p1', { type: 'raise', amount: 80 }).ok).toBe(true);
    expect(engine.applyAction('p0', { type: 'raise', amount: 120 }).ok).toBe(true);
    expect(engine.applyAction('p1', { type: 'raise', amount: 160 }).ok).toBe(true);
    expect(engine.streetRaiseCount).toBe(4);

    // 5th raise preflop must be blocked with ERR_RAISE_CAP_REACHED
    const legalCapped = engine.getLegalActions('p0')!;
    expect(legalCapped.canRaise).toBe(false);
    expect(legalCapped.raiseCapReached).toBe(true);
    expect(legalCapped.canAllIn).toBe(false);
    const blockedRaise = engine.applyAction('p0', { type: 'raise', amount: 220 });
    expect(blockedRaise.ok).toBe(false);
    expect(blockedRaise.errorCode).toBe('ERR_RAISE_CAP_REACHED');
    const blockedAllIn = engine.applyAction('p0', { type: 'allin' });
    expect(blockedAllIn.ok).toBe(false);
    expect(blockedAllIn.errorCode).toBe('ERR_RAISE_CAP_REACHED');

    // Calling advances to Flop and resets streetRaiseCount to 0
    expect(engine.applyAction('p0', { type: 'call' }).ok).toBe(true);
    expect(engine.street).toBe('flop');
    expect(engine.streetRaiseCount).toBe(0);

    // Flop: 1 bet + 3 raises = 4 aggressive actions allowed, 5th blocked
    expect(engine.applyAction('p1', { type: 'bet', amount: 40 }).ok).toBe(true);
    expect(engine.applyAction('p0', { type: 'raise', amount: 80 }).ok).toBe(true);
    expect(engine.applyAction('p1', { type: 'raise', amount: 120 }).ok).toBe(true);
    expect(engine.applyAction('p0', { type: 'raise', amount: 160 }).ok).toBe(true);
    expect(engine.getLegalActions('p1')!.raiseCapReached).toBe(true);
    expect(engine.applyAction('p1', { type: 'raise', amount: 220 }).errorCode).toBe('ERR_RAISE_CAP_REACHED');
    expect(engine.applyAction('p1', { type: 'call' }).ok).toBe(true);
    expect(engine.street).toBe('turn');
    expect(engine.streetRaiseCount).toBe(0);
  });

  it('disables human top-ups and bot auto-rebuys when allowTopUp is false', () => {
    const engine = new PokerTableEngine(
      makeConfig({ tableSize: 6, bigBlind: 20, stackDepth: 100, allowTopUp: false }),
    );
    engine.addPlayer({ id: 'h0', seatIndex: 0, name: 'Hero', isBot: false, isHost: true, stack: 800 });
    engine.addPlayer({ id: 'b1', seatIndex: 1, name: 'Bot1', isBot: true, isHost: false, stack: 500 });

    const topUpRes = engine.requestTopUp('h0');
    expect(topUpRes.ok).toBe(false);
    expect(topUpRes.errorCode).toBe('ERR_TOPUP_DISABLED');
    expect(engine.getPlayerById('h0')!.stack).toBe(800);

    // Starting hand must NOT auto-rebuy b1 when allowTopUp is false
    engine.startNewHand();
    expect(engine.getPlayerById('b1')!.stack + engine.getPlayerById('b1')!.totalCommitted).toBe(500);
    expect(engine.verifyChipConservation().conserved).toBe(true);
  });
});
