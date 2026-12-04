import { DEFAULT_BOT_DIFFICULTY } from '@gto/shared';
import type { BotDifficulty } from '@gto/shared';

/**
 * Tunable behavioral & algorithmic profile per bot difficulty tier.
 * Differentiates looseness/tightness (VPIP/PFR/3-Bet), aggression/bluffing balance,
 * calling discipline, L1 Range-vs-Range depth, and L2/L3 Real-Time Wasm PCFR+ Subgame Solving
 * across River, Turn (exact 2-street), and Flop (depth-limited multi-street).
 */
export interface BotDifficultyProfile {
  difficulty: BotDifficulty;

  // --- Preflop Looseness / Tightness & Aggression ---
  /** Added to GTO RFI opening threshold (negative = looser/higher VPIP, positive = tighter). */
  rfiThresholdDelta: number;
  /** Added to GTO preflop call threshold vs open/3-bet/4-bet (negative = looser caller). */
  preflopCallThresholdDelta: number;
  /** Probability of open-limping playable hands in unopened pots (non-SB/BB). */
  preflopOpenLimpProb: number;
  /** Multiplier on preflop 3-bet/4-bet/5-bet raising frequency. */
  preflopRaiseScale: number;
  /** Multiplier on preflop blocker 3-bet/4-bet/5-bet bluff frequency. */
  preflopBluffScale: number;

  // --- Postflop Range Reading, Aggression & Defense (Multiway & Fallback) ---
  /** Whether to use L1 1326-combo Range vs. Range equity instead of uniform random MC. */
  useRangeTracker: boolean;
  /** Weight applied to tracked Range/Nut Advantage (0..1). */
  rangeContextWeight: number;
  /** Multiplier on postflop value-bet / thin-value / semi-bluff frequency. */
  postflopAggressionScale: number;
  /** Multiplier on postflop pure / blocker bluffing frequency. */
  postflopBluffScale: number;
  /** Multiplier on postflop value-raise & check-raise frequency. */
  postflopRaiseScale: number;
  /** Extra equity credit when deciding whether to call a bet (positive = calling station). */
  postflopCallLooseBonus: number;
  /** Multiplier on blocker score influence (0..1). */
  blockerWeight: number;
  /** Symmetric random equity estimation error half-width (0 = exact). */
  equityNoiseAmplitude: number;
  /** Monte Carlo rollout budget. */
  mcMaxRollouts: number;

  // --- L2 Heads-Up River Real-Time Wasm PCFR+ Solver ---
  useRiverDcfr: boolean;
  dcfrIterations: number;
  dcfrTimeBudgetMs: number;
  dcfrMaxActiveCombos: number;
  /** Mixing fraction toward uniform over legal actions (0 = pure converged Nash). */
  dcfrExecutionNoise: number;

  // --- L3 Heads-Up Turn (Exact 2-Street) & Flop (Depth-Limited) Real-Time Wasm PCFR+ Solver ---
  useRealtimeTurnSolver: boolean;
  turnMaxIterations: number;
  turnBaseTimeBudgetMs: number;
  turnMaxTimeBudgetMs: number;
  turnMaxActiveCombos: number;

  useRealtimeFlopSolver: boolean;
  flopMaxIterations: number;
  flopBaseTimeBudgetMs: number;
  flopMaxTimeBudgetMs: number;
  flopMaxActiveCombos: number;
}

export const BOT_DIFFICULTY_PROFILES: Record<BotDifficulty, BotDifficultyProfile> = {
  /**
   * Easy: Loose-passive recreational table.
   */
  easy: {
    difficulty: 'easy',
    rfiThresholdDelta: -9.5,
    preflopCallThresholdDelta: -10.5,
    preflopOpenLimpProb: 0.3,
    preflopRaiseScale: 0.58,
    preflopBluffScale: 0.12,
    useRangeTracker: false,
    rangeContextWeight: 0,
    postflopAggressionScale: 0.65,
    postflopBluffScale: 0.18,
    postflopRaiseScale: 0.35,
    postflopCallLooseBonus: 0.075,
    blockerWeight: 0.15,
    equityNoiseAmplitude: 0.085,
    mcMaxRollouts: 180,
    useRiverDcfr: false,
    dcfrIterations: 0,
    dcfrTimeBudgetMs: 0,
    dcfrMaxActiveCombos: 0,
    dcfrExecutionNoise: 0,
    useRealtimeTurnSolver: false,
    turnMaxIterations: 0,
    turnBaseTimeBudgetMs: 0,
    turnMaxTimeBudgetMs: 0,
    turnMaxActiveCombos: 0,
    useRealtimeFlopSolver: false,
    flopMaxIterations: 0,
    flopBaseTimeBudgetMs: 0,
    flopMaxTimeBudgetMs: 0,
    flopMaxActiveCombos: 0,
  },

  /**
   * Medium: Solid micro/low-stakes regular (ABC + basic range reading).
   */
  medium: {
    difficulty: 'medium',
    rfiThresholdDelta: -4.5,
    preflopCallThresholdDelta: -5.0,
    preflopOpenLimpProb: 0.14,
    preflopRaiseScale: 0.78,
    preflopBluffScale: 0.48,
    useRangeTracker: true,
    rangeContextWeight: 0.5,
    postflopAggressionScale: 0.82,
    postflopBluffScale: 0.52,
    postflopRaiseScale: 0.68,
    postflopCallLooseBonus: 0.045,
    blockerWeight: 0.55,
    equityNoiseAmplitude: 0.05,
    mcMaxRollouts: 280,
    useRiverDcfr: false,
    dcfrIterations: 0,
    dcfrTimeBudgetMs: 0,
    dcfrMaxActiveCombos: 0,
    dcfrExecutionNoise: 0,
    useRealtimeTurnSolver: false,
    turnMaxIterations: 0,
    turnBaseTimeBudgetMs: 0,
    turnMaxTimeBudgetMs: 0,
    turnMaxActiveCombos: 0,
    useRealtimeFlopSolver: false,
    flopMaxIterations: 0,
    flopBaseTimeBudgetMs: 0,
    flopMaxTimeBudgetMs: 0,
    flopMaxActiveCombos: 0,
  },

  /**
   * Hard: Strong GTO-aware regular.
   * Uses L1 Range Tracker + real-time Wasm PCFR+ on Heads-Up Turn & River with mild human imperfection.
   */
  hard: {
    difficulty: 'hard',
    rfiThresholdDelta: 0,
    preflopCallThresholdDelta: 0,
    preflopOpenLimpProb: 0,
    preflopRaiseScale: 1.0,
    preflopBluffScale: 0.92,
    useRangeTracker: true,
    rangeContextWeight: 0.9,
    postflopAggressionScale: 1.0,
    postflopBluffScale: 0.92,
    postflopRaiseScale: 0.95,
    postflopCallLooseBonus: 0,
    blockerWeight: 0.95,
    equityNoiseAmplitude: 0,
    mcMaxRollouts: 420,
    useRiverDcfr: true,
    dcfrIterations: 96,
    dcfrTimeBudgetMs: 65,
    dcfrMaxActiveCombos: 380,
    dcfrExecutionNoise: 0.06,
    useRealtimeTurnSolver: true,
    turnMaxIterations: 72,
    turnBaseTimeBudgetMs: 850,
    turnMaxTimeBudgetMs: 1800,
    turnMaxActiveCombos: 360,
    useRealtimeFlopSolver: false,
    flopMaxIterations: 0,
    flopBaseTimeBudgetMs: 0,
    flopMaxTimeBudgetMs: 0,
    flopMaxActiveCombos: 0,
  },

  /**
   * Pro: Full 3-Street Real-Time Wasm SIMD PCFR+ Subgame Solver Engine.
   * Solves Heads-Up Flop (depth-limited 49-turn + 48-river exact rollout), Turn (exact 2-street),
   * and River (exact) in background Worker threads with human-like tanking budgets (800ms ~ 9s)
   * and zero execution noise, feeding converged Nash ranges back into the Bayesian Range Tracker.
   */
  pro: {
    difficulty: 'pro',
    rfiThresholdDelta: 0,
    preflopCallThresholdDelta: 0,
    preflopOpenLimpProb: 0,
    preflopRaiseScale: 1.04,
    preflopBluffScale: 1.0,
    useRangeTracker: true,
    rangeContextWeight: 1.0,
    postflopAggressionScale: 1.04,
    postflopBluffScale: 1.0,
    postflopRaiseScale: 1.05,
    postflopCallLooseBonus: 0,
    blockerWeight: 1.0,
    equityNoiseAmplitude: 0,
    mcMaxRollouts: 500,
    useRiverDcfr: true,
    dcfrIterations: 200,
    dcfrTimeBudgetMs: 140,
    dcfrMaxActiveCombos: 760,
    dcfrExecutionNoise: 0,
    useRealtimeTurnSolver: true,
    turnMaxIterations: 160,
    turnBaseTimeBudgetMs: 1600,
    turnMaxTimeBudgetMs: 6000,
    turnMaxActiveCombos: 560,
    useRealtimeFlopSolver: true,
    flopMaxIterations: 192, // 16 exact 48-river cycles
    flopBaseTimeBudgetMs: 2400,
    flopMaxTimeBudgetMs: 9000,
    flopMaxActiveCombos: 460,
  },
};

export function getBotDifficultyProfile(difficulty?: BotDifficulty): BotDifficultyProfile {
  return BOT_DIFFICULTY_PROFILES[difficulty ?? DEFAULT_BOT_DIFFICULTY];
}
