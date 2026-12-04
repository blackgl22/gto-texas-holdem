export const ALLOWED_TABLE_SIZES = [6, 9, 12] as const;
export type TableSize = (typeof ALLOWED_TABLE_SIZES)[number];

export const ALLOWED_HUMAN_COUNTS = [1, 2, 3, 4, 5, 6] as const;
export type HumanCount = (typeof ALLOWED_HUMAN_COUNTS)[number];

export const ALLOWED_STACK_DEPTHS = [100, 200] as const;
export type StackDepth = (typeof ALLOWED_STACK_DEPTHS)[number];

export const ALLOWED_BIG_BLINDS = [10, 20, 50, 100, 200, 500, 1000] as const;
export type BigBlind = (typeof ALLOWED_BIG_BLINDS)[number];

export const ALLOWED_TURN_TIMERS = [0, 30, 60] as const;
export type TurnTimerSeconds = (typeof ALLOWED_TURN_TIMERS)[number];

export const ALLOWED_BOT_DIFFICULTIES = ['easy', 'medium', 'hard', 'pro'] as const;
export type BotDifficulty = (typeof ALLOWED_BOT_DIFFICULTIES)[number];
export const DEFAULT_BOT_DIFFICULTY: BotDifficulty = 'hard';

export const RECONNECT_GRACE_MS = 30_000;
export const SHOWDOWN_DELAY_MS = 3_500;
export const RIVER_REVIEW_DELAY_MS = 30_000;
export const MATCH_END_REVIEW_DELAY_MS = 30_000;
export const FOLD_WIN_DELAY_MS = 1_800;
export const MAX_RAISES_PER_STREET = 4;

export type PositionLabel =
  | 'BTN'
  | 'SB'
  | 'BB'
  | 'UTG'
  | 'UTG+1'
  | 'UTG+2'
  | 'UTG+3'
  | 'UTG+4'
  | 'UTG+5'
  | 'LJ'
  | 'HJ'
  | 'CO';

export const POSITION_SEQUENCES: Record<number, PositionLabel[]> = {
  2: ['BTN', 'BB'], // In heads-up, BTN posts SB and acts first preflop
  3: ['BTN', 'SB', 'BB'],
  4: ['BTN', 'SB', 'BB', 'CO'],
  5: ['BTN', 'SB', 'BB', 'UTG', 'CO'],
  6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
  7: ['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO'],
  8: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO'],
  9: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO'],
  10: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'UTG+3', 'LJ', 'HJ', 'CO'],
  11: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'UTG+3', 'UTG+4', 'LJ', 'HJ', 'CO'],
  12: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'UTG+3', 'UTG+4', 'UTG+5', 'LJ', 'HJ', 'CO'],
};

export function getPositionLabelsForCount(activeCount: number): PositionLabel[] {
  const clamped = Math.max(2, Math.min(12, activeCount));
  return POSITION_SEQUENCES[clamped];
}

export const BOT_DISPLAY_NAMES = [
  'Solver-Alpha',
  'Nash-V2',
  'MDF-Core',
  'Blocker-X',
  'Polar-Zero',
  'Range-77',
  'Node-Lock',
  'EV-Prime',
  'Merge-99',
  'CheckRaise-K',
  'Equity-Pro',
] as const;
