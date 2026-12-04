import type { EvaluatedHand, PotPayout, PotSlice } from '@gto/shared';

export interface PlayerContribution {
  playerId: string;
  totalCommitted: number;
  hasFolded: boolean;
  isAllIn?: boolean;
}

export interface BuildPotsOptions {
  /**
   * When true (during an active betting street), side pots are only split at levels where
   * at least one non-folded player is actually all-in, preventing blinds/open raises from
   * displaying as artificial side pots before the street closes.
   */
  splitOnlyAtAllIn?: boolean;
}

/**
 * Computes Main Pot and multi-level Side Pots from total per-player commitments.
 * Adjacent levels with identical sets of eligible (non-folded) players are merged
 * so folded dead-money levels never create redundant side pots.
 */
export function buildPots(
  contributions: PlayerContribution[],
  options: BuildPotsOptions = {},
): PotSlice[] {
  const positive = contributions.filter((c) => c.totalCommitted > 0);
  if (positive.length === 0) return [];

  if (options.splitOnlyAtAllIn) {
    const allInCaps = Array.from(
      new Set(
        positive
          .filter((c) => !c.hasFolded && c.isAllIn)
          .map((c) => c.totalCommitted),
      ),
    ).sort((a, b) => a - b);

    const maxLevel = Math.max(...positive.map((c) => c.totalCommitted));

    if (allInCaps.length === 0) {
      const total = positive.reduce((sum, c) => sum + c.totalCommitted, 0);
      const eligible = contributions
        .filter((c) => !c.hasFolded)
        .map((c) => c.playerId)
        .sort();
      return [
        {
          id: 0,
          amount: total,
          eligiblePlayerIds: eligible,
          isMain: true,
        },
      ];
    }

    const levels = Array.from(new Set([...allInCaps, maxLevel])).sort((a, b) => a - b);
    const rawSlices: Array<{ amount: number; eligiblePlayerIds: string[] }> = [];
    let prevLevel = 0;

    for (const level of levels) {
      let sliceAmount = 0;
      const eligible: string[] = [];
      for (const c of positive) {
        const contribInSlice = Math.max(0, Math.min(c.totalCommitted, level) - prevLevel);
        sliceAmount += contribInSlice;
        if (!c.hasFolded && c.totalCommitted >= level) {
          eligible.push(c.playerId);
        }
      }
      eligible.sort();
      if (sliceAmount > 0) {
        const last = rawSlices[rawSlices.length - 1];
        if (
          last &&
          (eligible.length === 0 ||
            (last.eligiblePlayerIds.length === eligible.length &&
              last.eligiblePlayerIds.every((id, idx) => id === eligible[idx])))
        ) {
          last.amount += sliceAmount;
        } else if (eligible.length > 0) {
          rawSlices.push({ amount: sliceAmount, eligiblePlayerIds: eligible });
        }
      }
      prevLevel = level;
    }

    return rawSlices.map((slice, idx) => ({
      id: idx,
      amount: slice.amount,
      eligiblePlayerIds: slice.eligiblePlayerIds,
      isMain: idx === 0,
    }));
  }

  const uniqueLevels = Array.from(new Set(positive.map((c) => c.totalCommitted))).sort(
    (a, b) => a - b,
  );

  const rawSlices: Array<{ amount: number; eligiblePlayerIds: string[] }> = [];
  let prevLevel = 0;

  for (const level of uniqueLevels) {
    const delta = level - prevLevel;
    const contributors = positive.filter((c) => c.totalCommitted >= level);
    const sliceAmount = delta * contributors.length;
    const eligible = contributors
      .filter((c) => !c.hasFolded)
      .map((c) => c.playerId)
      .sort();

    if (sliceAmount > 0) {
      if (eligible.length === 0) {
        // Edge case: highest contributor folded (e.g., disconnect timeout); fold into previous pot
        if (rawSlices.length > 0) {
          rawSlices[rawSlices.length - 1].amount += sliceAmount;
        }
      } else {
        const last = rawSlices[rawSlices.length - 1];
        if (
          last &&
          last.eligiblePlayerIds.length === eligible.length &&
          last.eligiblePlayerIds.every((id, idx) => id === eligible[idx])
        ) {
          last.amount += sliceAmount;
        } else {
          rawSlices.push({ amount: sliceAmount, eligiblePlayerIds: eligible });
        }
      }
    }
    prevLevel = level;
  }

  return rawSlices.map((slice, idx) => ({
    id: idx,
    amount: slice.amount,
    eligiblePlayerIds: slice.eligiblePlayerIds,
    isMain: idx === 0,
  }));
}

/**
 * Settles every pot independently.
 * Indivisible odd chips are awarded clockwise starting from the first seat left of the Button.
 */
export function settlePots(
  pots: PotSlice[],
  evaluatedHands: Map<string, EvaluatedHand>,
  clockwiseOrderFromLeftOfButton: string[],
  handWonByFold: boolean,
): PotPayout[] {
  const orderRank = new Map<string, number>();
  clockwiseOrderFromLeftOfButton.forEach((id, idx) => orderRank.set(id, idx));

  const payouts: PotPayout[] = [];

  for (const pot of pots) {
    if (pot.amount <= 0) continue;

    if (pot.eligiblePlayerIds.length === 1) {
      const winnerId = pot.eligiblePlayerIds[0];
      const evalHand = evaluatedHands.get(winnerId);
      payouts.push({
        potId: pot.id,
        isMain: pot.isMain,
        amount: pot.amount,
        winnerIds: [winnerId],
        perWinnerAmounts: { [winnerId]: pot.amount },
        handCategory: handWonByFold ? undefined : evalHand?.category,
        winningCards: handWonByFold ? undefined : evalHand?.bestFive,
        wonByFold: handWonByFold || !evalHand,
      });
      continue;
    }

    let bestScore = -1;
    for (const pid of pot.eligiblePlayerIds) {
      const h = evaluatedHands.get(pid);
      if (!h) {
        throw new Error(`Missing evaluated hand for eligible showdown player ${pid}`);
      }
      if (h.score > bestScore) {
        bestScore = h.score;
      }
    }

    const winners = pot.eligiblePlayerIds
      .filter((pid) => evaluatedHands.get(pid)!.score === bestScore)
      .sort((a, b) => (orderRank.get(a) ?? 999) - (orderRank.get(b) ?? 999));

    const baseShare = Math.floor(pot.amount / winners.length);
    const remainder = pot.amount % winners.length;

    const perWinnerAmounts: Record<string, number> = {};
    let oddChipRecipientId: string | undefined;

    for (let i = 0; i < winners.length; i++) {
      const pid = winners[i];
      const bonus = i < remainder ? 1 : 0;
      if (bonus > 0 && !oddChipRecipientId) {
        oddChipRecipientId = pid;
      }
      perWinnerAmounts[pid] = baseShare + bonus;
    }

    const sampleHand = evaluatedHands.get(winners[0])!;
    payouts.push({
      potId: pot.id,
      isMain: pot.isMain,
      amount: pot.amount,
      winnerIds: winners,
      perWinnerAmounts,
      oddChipRecipientId,
      handCategory: sampleHand.category,
      winningCards: sampleHand.bestFive,
      wonByFold: false,
    });
  }

  return payouts;
}
