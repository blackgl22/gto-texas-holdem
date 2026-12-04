import { describe, expect, it } from 'vitest';
import {
  ALLOWED_BOT_DIFFICULTIES,
  DEFAULT_BOT_DIFFICULTY,
  validateRoomConfig,
} from '@gto/shared';
import type { BotDifficulty, CardCode, RoomConfig } from '@gto/shared';
import { PokerTableEngine } from '../src/engine/gameEngine.js';
import { Deck } from '../src/engine/deck.js';
import { chooseBotAction } from '../src/ai/gtoBot.js';
import { getPreflopActionFrequencies } from '../src/ai/preflopRanges.js';
import { getBotDifficultyProfile } from '../src/ai/difficultyProfiles.js';
import { computePostflopDecision } from '../src/ai/postflopEngine.js';

describe('4-Tier Bot Difficulty System (easy / medium / hard / pro)', () => {
  it('validates all four difficulties, defaults to hard, and rejects invalid values', () => {
    const base = {
      tableSize: 6 as const,
      humanCount: 1 as const,
      stackDepth: 100 as const,
      bigBlind: 20 as const,
      turnTimerSeconds: 0 as const,
    };

    const defaultRes = validateRoomConfig(base);
    expect(defaultRes.valid).toBe(true);
    expect(defaultRes.config?.botDifficulty).toBe(DEFAULT_BOT_DIFFICULTY);

    for (const diff of ALLOWED_BOT_DIFFICULTIES) {
      const res = validateRoomConfig({ ...base, botDifficulty: diff });
      expect(res.valid).toBe(true);
      expect(res.config?.botDifficulty).toBe(diff);
    }

    const badRes = validateRoomConfig({
      ...base,
      botDifficulty: 'godmode' as unknown as BotDifficulty,
    });
    expect(badRes.valid).toBe(false);
    expect(badRes.errorCode).toBe('ERR_INVALID_DIFFICULTY');
  });

  it('produces distinctly looser/more passive preflop play on Easy vs tighter/more aggressive on Hard & Pro', () => {
    // Borderline UTG hands in 9-max: Easy plays much looser (higher VPIP) and open-limps, while Hard/Pro stay tight & never open-limp
    const sampleHands: Array<[CardCode, CardCode]> = [
      ['Ks', '9s'],
      ['Qs', 'Ts'],
      ['Js', '9s'],
      ['Ah', '9d'],
      ['Kd', 'Tc'],
      ['8s', '7s'],
      ['6s', '6h'],
      ['5s', '5h'],
    ];

    const measure = (difficulty: BotDifficulty) => {
      let vpip = 0;
      let limp = 0;
      for (const cards of sampleHands) {
        const f = getPreflopActionFrequencies({
          cards,
          tableSize: 9,
          stackDepth: 100,
          effectiveStackBB: 100,
          position: 'UTG',
          actionState: 'unopened',
          currentBetBB: 1,
          limperCount: 0,
          difficulty,
        });
        vpip += f.call + f.raise;
        limp += f.call;
      }
      return { vpip: vpip / sampleHands.length, limp: limp / sampleHands.length };
    };

    const easy = measure('easy');
    const medium = measure('medium');
    const hard = measure('hard');
    const pro = measure('pro');

    expect(easy.vpip).toBeGreaterThan(medium.vpip);
    expect(medium.vpip).toBeGreaterThan(hard.vpip);
    expect(easy.limp).toBeGreaterThan(0.1);
    expect(hard.limp).toBe(0);
    expect(pro.limp).toBe(0);

    // 3-bet blocker bluffing (A5s vs open): Pro > Medium > Easy
    const bluff3Bet = (difficulty: BotDifficulty) =>
      getPreflopActionFrequencies({
        cards: ['As', '5s'],
        tableSize: 6,
        stackDepth: 100,
        effectiveStackBB: 100,
        position: 'BTN',
        actionState: 'vs_open',
        currentBetBB: 2.5,
        limperCount: 0,
        difficulty,
      }).raise;

    expect(bluff3Bet('pro')).toBeGreaterThan(bluff3Bet('medium'));
    expect(bluff3Bet('medium')).toBeGreaterThan(bluff3Bet('easy'));
  });

  it('toggles L1 Range Tracker and L2 River DCFR strictly according to difficulty tier', () => {
    const runHeadsUpRiverDecision = (difficulty: BotDifficulty) => {
      const config: RoomConfig = {
        tableSize: 6,
        humanCount: 1,
        stackDepth: 100,
        bigBlind: 100,
        turnTimerSeconds: 0,
        botDifficulty: difficulty,
      };
      const engine = new PokerTableEngine(config);
      engine.addPlayer({ id: 'p0', seatIndex: 0, name: 'B0', isBot: true, isHost: true });
      engine.addPlayer({ id: 'p1', seatIndex: 1, name: 'B1', isBot: true, isHost: false });

      const deck = new Deck([
        'As', 'Kd', 'Ah', 'Qc',
        '2c', 'Kh', '9d', '4c',
        '3c', '7s',
        '5c', '2d',
      ]);
      engine.startNewHand(deck);

      // Reach river via call/check
      let actor = engine.getPlayerBySeat(engine.actingSeat!)!;
      engine.applyAction(actor.id, { type: 'call' });
      actor = engine.getPlayerBySeat(engine.actingSeat!)!;
      engine.applyAction(actor.id, { type: 'check' });
      for (let i = 0; i < 4; i++) {
        actor = engine.getPlayerBySeat(engine.actingSeat!)!;
        engine.applyAction(actor.id, { type: 'check' });
      }
      expect(engine.street).toBe('river');

      actor = engine.getPlayerBySeat(engine.actingSeat!)!;
      return chooseBotAction(engine, actor.id);
    };

    const easyReport = runHeadsUpRiverDecision('easy');
    const mediumReport = runHeadsUpRiverDecision('medium');
    const hardReport = runHeadsUpRiverDecision('hard');
    const proReport = runHeadsUpRiverDecision('pro');

    expect(easyReport.reason.startsWith('postflop_river_dcfr_')).toBe(false);
    expect(mediumReport.reason.startsWith('postflop_river_dcfr_')).toBe(false);
    expect(hardReport.reason.startsWith('postflop_river_dcfr_')).toBe(true);
    expect(proReport.reason.startsWith('postflop_river_dcfr_')).toBe(true);

    // Easy disables L1 Range Tracker; Medium+ enables it
    const dummyRange = new Float32Array(1326).fill(1);
    const easyPost = computePostflopDecision({
      street: 'flop',
      holeCards: ['As', 'Kd'],
      boardCards: ['Kh', '8d', '3c'],
      pot: 600,
      toCall: 0,
      stack: 9000,
      activeOpponents: 1,
      isInPosition: true,
      wasPreflopAggressor: true,
      canRaise: true,
      opponentRanges: [dummyRange],
      difficultyProfile: getBotDifficultyProfile('easy'),
    });
    const medPost = computePostflopDecision({
      street: 'flop',
      holeCards: ['As', 'Kd'],
      boardCards: ['Kh', '8d', '3c'],
      pot: 600,
      toCall: 0,
      stack: 9000,
      activeOpponents: 1,
      isInPosition: true,
      wasPreflopAggressor: true,
      canRaise: true,
      opponentRanges: [dummyRange],
      difficultyProfile: getBotDifficultyProfile('medium'),
    });

    expect(easyPost.usedRangeEquity).toBe(false);
    expect(medPost.usedRangeEquity).toBe(true);
  });

  it('completes full multi-hand simulations across all 4 difficulties with 0 fallbacks and 100% chip conservation', () => {
    for (const diff of ALLOWED_BOT_DIFFICULTIES) {
      const config: RoomConfig = {
        tableSize: 6,
        humanCount: 1,
        stackDepth: 100,
        bigBlind: 100,
        turnTimerSeconds: 0,
        botDifficulty: diff,
      };
      const engine = new PokerTableEngine(config);
      for (let i = 0; i < 6; i++) {
        engine.addPlayer({
          id: `bot-${diff}-${i}`,
          seatIndex: i,
          name: `Bot${i}`,
          isBot: true,
          isHost: i === 0,
        });
      }

      for (let h = 0; h < 6; h++) {
        expect(engine.startNewHand().ok).toBe(true);
        let guard = 0;
        while (engine.handInProgress && engine.actingSeat !== null) {
          guard++;
          expect(guard).toBeLessThan(200);
          const actor = engine.getPlayerBySeat(engine.actingSeat)!;
          const report = chooseBotAction(engine, actor.id);
          expect(report.usedFallback).toBe(false);
          expect(engine.applyAction(actor.id, report.action).ok).toBe(true);
        }
        expect(engine.verifyChipConservation().conserved).toBe(true);
      }
    }
  });
});
