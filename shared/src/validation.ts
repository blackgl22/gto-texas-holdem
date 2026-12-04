import {
  ALLOWED_BIG_BLINDS,
  ALLOWED_BOT_DIFFICULTIES,
  ALLOWED_HUMAN_COUNTS,
  ALLOWED_STACK_DEPTHS,
  ALLOWED_TABLE_SIZES,
  ALLOWED_TURN_TIMERS,
  DEFAULT_BOT_DIFFICULTY,
} from './constants.js';
import type {
  BigBlind,
  BotDifficulty,
  HumanCount,
  StackDepth,
  TableSize,
  TurnTimerSeconds,
} from './constants.js';
import type { Card, CardCode, Rank, RoomConfig, Suit } from './types.js';

export const SUITS: Suit[] = ['s', 'h', 'd', 'c'];
export const RANKS: Rank[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

const RANK_TO_CHAR: Record<Rank, string> = {
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: 'T',
  11: 'J',
  12: 'Q',
  13: 'K',
  14: 'A',
};

const CHAR_TO_RANK: Record<string, Rank> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  T: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

export function rankToChar(rank: Rank): string {
  return RANK_TO_CHAR[rank];
}

export function charToRank(ch: string): Rank {
  const rank = CHAR_TO_RANK[ch.toUpperCase()];
  if (!rank) {
    throw new Error(`Invalid card rank character: ${ch}`);
  }
  return rank;
}

export function makeCardCode(rank: Rank, suit: Suit): CardCode {
  return `${RANK_TO_CHAR[rank]}${suit}`;
}

export function parseCard(code: CardCode): Card {
  if (typeof code !== 'string' || code.length !== 2) {
    throw new Error(`Invalid card code: ${code}`);
  }
  const rank = charToRank(code[0]);
  const suit = code[1].toLowerCase() as Suit;
  if (!SUITS.includes(suit)) {
    throw new Error(`Invalid card suit: ${code}`);
  }
  return { rank, suit, code: makeCardCode(rank, suit) };
}

export function createStandardDeck(): CardCode[] {
  const deck: CardCode[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(makeCardCode(rank, suit));
    }
  }
  return deck;
}

export interface ConfigValidationResult {
  valid: boolean;
  errorCode?: string;
  config?: RoomConfig;
}

export function validateRoomConfig(raw: Partial<RoomConfig> | null | undefined): ConfigValidationResult {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errorCode: 'ERR_INVALID_CONFIG' };
  }
  if (!ALLOWED_TABLE_SIZES.includes(raw.tableSize as TableSize)) {
    return { valid: false, errorCode: 'ERR_INVALID_TABLE_SIZE' };
  }
  if (!ALLOWED_HUMAN_COUNTS.includes(raw.humanCount as HumanCount)) {
    return { valid: false, errorCode: 'ERR_INVALID_HUMAN_COUNT' };
  }
  if ((raw.humanCount as number) > (raw.tableSize as number)) {
    return { valid: false, errorCode: 'ERR_INVALID_HUMAN_COUNT' };
  }
  if (!ALLOWED_STACK_DEPTHS.includes(raw.stackDepth as StackDepth)) {
    return { valid: false, errorCode: 'ERR_INVALID_STACK_DEPTH' };
  }
  if (!ALLOWED_BIG_BLINDS.includes(raw.bigBlind as BigBlind)) {
    return { valid: false, errorCode: 'ERR_INVALID_BIG_BLIND' };
  }
  const turnTimer = (raw.turnTimerSeconds ?? 0) as TurnTimerSeconds;
  if (!ALLOWED_TURN_TIMERS.includes(turnTimer)) {
    return { valid: false, errorCode: 'ERR_INVALID_TURN_TIMER' };
  }
  const botDifficulty = (raw.botDifficulty ?? DEFAULT_BOT_DIFFICULTY) as BotDifficulty;
  if (!ALLOWED_BOT_DIFFICULTIES.includes(botDifficulty)) {
    return { valid: false, errorCode: 'ERR_INVALID_DIFFICULTY' };
  }
  if (raw.allowTopUp !== undefined && typeof raw.allowTopUp !== 'boolean') {
    return { valid: false, errorCode: 'ERR_INVALID_CONFIG' };
  }
  // Enforce: 1-human solo mode never enables turn timer
  const effectiveTimer: TurnTimerSeconds = raw.humanCount === 1 ? 0 : turnTimer;
  return {
    valid: true,
    config: {
      tableSize: raw.tableSize as TableSize,
      humanCount: raw.humanCount as HumanCount,
      stackDepth: raw.stackDepth as StackDepth,
      bigBlind: raw.bigBlind as BigBlind,
      turnTimerSeconds: effectiveTimer,
      botDifficulty,
      allowTopUp: raw.allowTopUp ?? true,
    },
  };
}

export function sanitizeNickname(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  return trimmed.slice(0, 18);
}

export function formatChipsOrBB(
  chips: number,
  bigBlind: number,
  displayMode: 'chips' | 'bb',
): string {
  if (displayMode === 'chips') {
    return chips.toLocaleString('en-US');
  }
  const bbVal = chips / bigBlind;
  if (Number.isInteger(bbVal)) {
    return `${bbVal} BB`;
  }
  const rounded = Math.round(bbVal * 10) / 10;
  return `${rounded} BB`;
}
