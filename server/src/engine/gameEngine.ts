import { randomUUID } from 'node:crypto';
import {
  DEFAULT_BOT_DIFFICULTY,
  MAX_RAISES_PER_STREET,
  getPositionLabelsForCount,
} from '@gto/shared';
import type {
  ActionType,
  CardCode,
  EvaluatedHand,
  HandCategory,
  HandHistoryEvent,
  LegalActions,
  PlayerActionRequest,
  PositionLabel,
  PotPayout,
  PotSlice,
  RoomConfig,
  Street,
} from '@gto/shared';
import { Deck } from './deck.js';
import { evaluateBestHand } from './evaluator.js';
import { buildPots, settlePots } from './potManager.js';

export interface EnginePlayer {
  id: string;
  seatIndex: number;
  name: string;
  isBot: boolean;
  isHost: boolean;
  stack: number;
  streetBet: number;
  totalCommitted: number;
  position: PositionLabel | null;
  holeCards: [CardCode, CardCode] | null;
  hasFolded: boolean;
  isAllIn: boolean;
  isSittingOut: boolean;
  isConnected: boolean;
  disconnectDeadline: number | null;
  pendingTopUp: boolean;
  actedThisStreet: boolean;
  lastActedVersion: number;
  shownAtShowdown: boolean;
  showdownHandCategory: HandCategory | null;
  lastAction: {
    type: ActionType;
    amount: number;
    street: Street;
  } | null;
}

export interface ActionExecutionResult {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  handCompleted: boolean;
  streetAdvanced: boolean;
}

/**
 * Lossless public-information snapshot of a single player action in the current hand.
 * Used by AI range trackers without ever exposing hidden opponent hole cards.
 */
export interface HandActionSnapshot {
  seq: number;
  handNumber: number;
  street: Street;
  playerId: string;
  playerName?: string;
  position: PositionLabel;
  actionType: ActionType;
  deltaAmount: number;
  totalStreetBet: number;
  streetBetBefore?: number;
  isAllIn: boolean;
  potBefore: number;
  toCallBefore: number;
  currentBetBefore: number;
  minRaiseIncrementBefore?: number;
  canRaiseBefore?: boolean;
  isClosingCheckBefore?: boolean;
  preflopRaiseCountBefore: number;
  limperCountBefore: number;
  stackBefore: number;
  effectiveStackBB: number;
  dealtPlayersCount?: number;
  activeOpponentsBefore: number;
  headsUpOpponentIdBefore?: string | null;
  headsUpOpponentNameBefore?: string | null;
  headsUpOpponentPositionBefore?: PositionLabel | null;
  headsUpOpponentStackBefore?: number;
  isInPosition: boolean;
  wasPreflopAggressor: boolean;
  boardCards: CardCode[];
}

export interface ArchivedHandPlayer {
  id: string;
  name: string;
  position: PositionLabel | null;
  isBot: boolean;
  holeCards: [CardCode, CardCode] | null;
  shownAtShowdown: boolean;
}

export interface ArchivedHandRecord {
  handNumber: number;
  timestamp: number;
  bigBlind: number;
  config: RoomConfig;
  communityCards: CardCode[];
  actionLog: HandActionSnapshot[];
  players: ArchivedHandPlayer[];
}

export class PokerTableEngine {
  readonly config: RoomConfig;
  readonly smallBlind: number;
  readonly bigBlind: number;
  readonly startingStack: number;

  players: EnginePlayer[] = [];
  handNumber = 0;
  street: Street = 'preflop';
  communityCards: CardCode[] = [];
  burnCards: CardCode[] = [];
  pots: PotSlice[] = [];
  lastPayouts: PotPayout[] = [];
  handHistory: HandHistoryEvent[] = [];

  buttonSeat = -1;
  sbSeat: number | null = null;
  bbSeat: number | null = null;
  actingSeat: number | null = null;

  currentBet = 0;
  minRaiseIncrement: number;
  /** The highest full-bet/full-raise level on the current street, for cumulative short-all-in reopen checks. */
  lastFullBetLevel = 0;
  reopenActionVersion = 1;
  streetRaiseCount = 0;
  riverAggressorSeat: number | null = null;
  preflopRaiseCount = 0;
  preflopAggressorId: string | null = null;
  currentHandActionLog: HandActionSnapshot[] = [];
  archivedHands: ArchivedHandRecord[] = [];
  handInProgress = false;

  /** Total chips ever injected into this table (initial stacks + top-ups + bot auto-rebuys). */
  totalChipsInjected = 0;

  private deck: Deck | null = null;
  private maxHistoryEvents = 250;
  private maxArchivedHands = 15;

  constructor(config: RoomConfig) {
    this.config = {
      ...config,
      botDifficulty: config.botDifficulty ?? DEFAULT_BOT_DIFFICULTY,
      allowTopUp: config.allowTopUp ?? true,
    };
    this.bigBlind = config.bigBlind;
    this.smallBlind = config.bigBlind / 2;
    this.startingStack = config.stackDepth * config.bigBlind;
    this.minRaiseIncrement = this.bigBlind;
  }

  addPlayer(params: {
    id: string;
    seatIndex: number;
    name: string;
    isBot: boolean;
    isHost: boolean;
    stack?: number;
  }): EnginePlayer {
    const initialStack = params.stack ?? this.startingStack;
    const player: EnginePlayer = {
      id: params.id,
      seatIndex: params.seatIndex,
      name: params.name,
      isBot: params.isBot,
      isHost: params.isHost,
      stack: initialStack,
      streetBet: 0,
      totalCommitted: 0,
      position: null,
      holeCards: null,
      hasFolded: false,
      isAllIn: false,
      isSittingOut: false,
      isConnected: true,
      disconnectDeadline: null,
      pendingTopUp: false,
      actedThisStreet: false,
      lastActedVersion: 0,
      shownAtShowdown: false,
      showdownHandCategory: null,
      lastAction: null,
    };
    this.players.push(player);
    this.players.sort((a, b) => a.seatIndex - b.seatIndex);
    this.totalChipsInjected += initialStack;
    return player;
  }

  getPlayerById(id: string): EnginePlayer | undefined {
    return this.players.find((p) => p.id === id);
  }

  getPlayerBySeat(seatIndex: number): EnginePlayer | undefined {
    return this.players.find((p) => p.seatIndex === seatIndex);
  }

  /**
   * Applies pending human top-ups and automatic bot rebuys between hands.
   * Bots auto-rebuy whenever below 50% of starting stack (or busted).
   */
  processBetweenHandRebuys(): void {
    if (this.handInProgress || this.config.allowTopUp === false) return;
    const botRebuyThreshold = Math.floor(this.startingStack * 0.5);

    for (const p of this.players) {
      if (!p.isBot && p.pendingTopUp) {
        if (p.stack < this.startingStack) {
          const added = this.startingStack - p.stack;
          p.stack = this.startingStack;
          this.totalChipsInjected += added;
          this.pushHistory({
            id: randomUUID(),
            handNumber: this.handNumber,
            timestamp: Date.now(),
            kind: 'rebuy',
            playerId: p.id,
            playerName: p.name,
            amount: added,
            newStack: p.stack,
          });
        }
        p.pendingTopUp = false;
      } else if (p.isBot && p.stack < botRebuyThreshold) {
        const added = this.startingStack - p.stack;
        p.stack = this.startingStack;
        this.totalChipsInjected += added;
        this.pushHistory({
          id: randomUUID(),
          handNumber: this.handNumber,
          timestamp: Date.now(),
          kind: 'rebuy',
          playerId: p.id,
          playerName: p.name,
          amount: added,
          newStack: p.stack,
        });
      }
    }
  }

  requestTopUp(playerId: string): { ok: boolean; errorCode?: string; appliedImmediately?: boolean } {
    if (this.config.allowTopUp === false) {
      return { ok: false, errorCode: 'ERR_TOPUP_DISABLED' };
    }
    const p = this.getPlayerById(playerId);
    if (!p) return { ok: false, errorCode: 'ERR_PLAYER_NOT_FOUND' };
    if (p.stack >= this.startingStack) {
      return { ok: false, errorCode: 'ERR_STACK_AT_CAP' };
    }
    if (!this.handInProgress) {
      const added = this.startingStack - p.stack;
      p.stack = this.startingStack;
      p.pendingTopUp = false;
      this.totalChipsInjected += added;
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'rebuy',
        playerId: p.id,
        playerName: p.name,
        amount: added,
        newStack: p.stack,
      });
      return { ok: true, appliedImmediately: true };
    }
    p.pendingTopUp = true;
    return { ok: true, appliedImmediately: false };
  }

  /**
   * Starts a new hand. Optionally accepts a custom Deck for deterministic testing.
   */
  startNewHand(customDeck?: Deck): { ok: boolean; errorCode?: string } {
    if (this.handInProgress) {
      return { ok: false, errorCode: 'ERR_HAND_IN_PROGRESS' };
    }

    this.processBetweenHandRebuys();

    // Players eligible to be dealt in: not sitting out and stack > 0
    const eligible = this.players.filter((p) => !p.isSittingOut && p.stack > 0);
    if (eligible.length < 2) {
      return { ok: false, errorCode: 'ERR_NOT_ENOUGH_PLAYERS' };
    }

    this.handNumber += 1;
    this.handInProgress = true;
    this.street = 'preflop';
    this.communityCards = [];
    this.burnCards = [];
    this.pots = [];
    this.lastPayouts = [];
    this.riverAggressorSeat = null;
    this.preflopRaiseCount = 0;
    this.preflopAggressorId = null;
    this.currentHandActionLog = [];

    // Reset per-hand player fields
    for (const p of this.players) {
      p.streetBet = 0;
      p.totalCommitted = 0;
      p.position = null;
      p.holeCards = null;
      p.hasFolded = p.isSittingOut || p.stack <= 0;
      p.isAllIn = false;
      p.actedThisStreet = false;
      p.lastActedVersion = 0;
      p.shownAtShowdown = false;
      p.showdownHandCategory = null;
      p.lastAction = null;
    }

    // Advance dealer button clockwise to next eligible seat
    const eligibleSeats = eligible.map((p) => p.seatIndex);
    if (this.buttonSeat === -1) {
      this.buttonSeat = eligibleSeats[0];
    } else {
      this.buttonSeat = this.findNextSeatInList(this.buttonSeat, eligibleSeats);
    }

    // Build clockwise seat order starting at buttonSeat
    const orderedSeats = this.getClockwiseSeatsStartingAt(this.buttonSeat, eligibleSeats);
    const posLabels = getPositionLabelsForCount(orderedSeats.length);
    for (let i = 0; i < orderedSeats.length; i++) {
      const p = this.getPlayerBySeat(orderedSeats[i])!;
      p.position = posLabels[i];
    }

    // Determine SB and BB seats (heads-up vs 3+ players)
    if (orderedSeats.length === 2) {
      this.sbSeat = orderedSeats[0]; // BTN posts SB
      this.bbSeat = orderedSeats[1];
    } else {
      this.sbSeat = orderedSeats[1];
      this.bbSeat = orderedSeats[2];
    }

    // Prepare deck & deal 2 hole cards clockwise from SB (standard casino dealing order)
    this.deck = customDeck ?? new Deck();
    const dealOrder = this.getClockwiseSeatsStartingAt(this.sbSeat, orderedSeats);
    const dealtHands = new Map<number, CardCode[]>();
    for (const s of dealOrder) dealtHands.set(s, []);
    for (let round = 0; round < 2; round++) {
      for (const s of dealOrder) {
        dealtHands.get(s)!.push(this.deck.dealOne());
      }
    }
    for (const s of dealOrder) {
      const cards = dealtHands.get(s)!;
      this.getPlayerBySeat(s)!.holeCards = [cards[0], cards[1]];
    }

    // Post SB and BB
    const sbPlayer = this.getPlayerBySeat(this.sbSeat)!;
    const bbPlayer = this.getPlayerBySeat(this.bbSeat)!;
    const sbPosted = this.postChips(sbPlayer, this.smallBlind);
    const bbPosted = this.postChips(bbPlayer, this.bigBlind);

    this.currentBet = Math.max(this.bigBlind, sbPosted, bbPosted);
    this.lastFullBetLevel = this.currentBet;
    this.minRaiseIncrement = this.bigBlind;
    this.reopenActionVersion = 1;
    this.streetRaiseCount = 0;

    this.pushHistory({
      id: randomUUID(),
      handNumber: this.handNumber,
      timestamp: Date.now(),
      kind: 'hand_start',
      buttonSeat: this.buttonSeat,
      sbName: sbPlayer.name,
      bbName: bbPlayer.name,
      sbAmount: sbPosted,
      bbAmount: bbPosted,
    });

    this.recalculatePots();

    // Determine first to act preflop: clockwise from BB (which is BTN/SB in heads-up, UTG in 3+)
    const firstPreflopSeat = this.findNextActionableSeat(this.bbSeat);
    if (firstPreflopSeat === null || this.shouldAutoRunout()) {
      this.actingSeat = null;
      this.runoutToShowdown();
    } else {
      this.actingSeat = firstPreflopSeat;
    }

    return { ok: true };
  }

  getLegalActions(playerId: string): LegalActions | null {
    if (!this.handInProgress || this.actingSeat === null) return null;
    const p = this.getPlayerBySeat(this.actingSeat);
    if (!p || p.id !== playerId || p.hasFolded || p.isAllIn) return null;

    const toCall = Math.max(0, this.currentBet - p.streetBet);
    const callAmount = Math.min(toCall, p.stack);
    const callIsAllIn = toCall > 0 && p.stack <= toCall;
    const canCheck = toCall === 0;
    const canFold = true; // Standard poker allows folding anytime, though UI emphasizes Check when free

    const maxRaiseTo = p.streetBet + p.stack;

    if (this.currentBet === 0) {
      const canBet = p.stack > 0;
      const minBetTo = Math.min(this.bigBlind, p.stack);
      return {
        canFold,
        canCheck,
        callAmount: 0,
        callIsAllIn: false,
        canBet,
        canRaise: false,
        minRaiseTo: minBetTo,
        maxRaiseTo,
        canAllIn: p.stack > 0,
        raiseCapReached: false,
      };
    }

    // Facing a bet (currentBet > 0)
    const hasChipsAboveCall = p.stack > toCall;
    // TDA short all-in non-reopening rule:
    // Player may raise ONLY if they have not already acted at the current reopenActionVersion
    const canReopen = p.lastActedVersion < this.reopenActionVersion;
    const raiseCapReached = this.streetRaiseCount >= MAX_RAISES_PER_STREET;
    const canRaise = hasChipsAboveCall && canReopen && !raiseCapReached;

    const fullMinRaiseTo = this.currentBet + this.minRaiseIncrement;
    const minRaiseTo = canRaise ? Math.min(fullMinRaiseTo, maxRaiseTo) : maxRaiseTo;

    return {
      canFold,
      canCheck,
      callAmount,
      callIsAllIn,
      canBet: false,
      canRaise,
      minRaiseTo,
      maxRaiseTo,
      canAllIn: p.stack > 0 && (canRaise || callIsAllIn),
      raiseCapReached,
    };
  }

  /**
   * Executes and strictly validates a player action.
   */
  applyAction(playerId: string, req: PlayerActionRequest): ActionExecutionResult {
    if (!this.handInProgress || this.actingSeat === null) {
      return {
        ok: false,
        errorCode: 'ERR_NO_ACTIVE_HAND',
        errorMessage: 'No active hand or turn',
        handCompleted: false,
        streetAdvanced: false,
      };
    }

    const p = this.getPlayerBySeat(this.actingSeat);
    if (!p || p.id !== playerId) {
      return {
        ok: false,
        errorCode: 'ERR_NOT_YOUR_TURN',
        errorMessage: 'It is not your turn to act',
        handCompleted: false,
        streetAdvanced: false,
      };
    }

    const legal = this.getLegalActions(playerId);
    if (!legal) {
      return {
        ok: false,
        errorCode: 'ERR_NO_LEGAL_ACTIONS',
        errorMessage: 'No legal actions available',
        handCompleted: false,
        streetAdvanced: false,
      };
    }

    // Capture public pre-action context for range tracking before mutating engine state
    const streetBefore = this.street;
    const potBefore = Math.max(this.bigBlind, this.getTotalPot());
    const toCallBefore = legal.callAmount;
    const currentBetBefore = this.currentBet;
    const preflopRaiseCountBefore = this.preflopRaiseCount;
    const stackBefore = p.stack;
    const streetBetBefore = p.streetBet;
    const minRaiseIncrementBefore = this.minRaiseIncrement;
    const canRaiseBefore = legal.canRaise;
    const activeOppsBefore = this.players.filter((pl) => !pl.hasFolded && pl.id !== p.id);
    const huOppBefore = activeOppsBefore.length === 1 ? activeOppsBefore[0] : null;
    const limperCountBefore =
      streetBefore === 'preflop' && preflopRaiseCountBefore === 0 && currentBetBefore <= this.bigBlind
        ? activeOppsBefore.filter((pl) => pl.seatIndex !== this.bbSeat && pl.streetBet >= this.bigBlind).length
        : 0;
    const maxOppEffective = activeOppsBefore.reduce(
      (m, pl) => Math.max(m, pl.stack + pl.streetBet),
      0,
    );
    const effectiveStackBB = Math.min(p.stack + p.streetBet, maxOppEffective) / this.bigBlind;
    const isInPositionBefore = this.computeIsInPositionPostflop(p.seatIndex, activeOppsBefore);
    const isClosingCheckBefore =
      toCallBefore === 0 &&
      (isInPositionBefore || Boolean(huOppBefore && (huOppBefore.actedThisStreet || huOppBefore.isAllIn)));
    const wasPreflopAggressorBefore = this.preflopAggressorId === p.id;
    const boardBefore = [...this.communityCards];

    let actionType: ActionType = req.type;
    let deltaChips = 0;

    if (actionType === 'fold') {
      p.hasFolded = true;
      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      p.lastAction = { type: 'fold', amount: 0, street: this.street };
    } else if (actionType === 'check') {
      if (!legal.canCheck) {
        return {
          ok: false,
          errorCode: 'ERR_CANNOT_CHECK',
          errorMessage: 'Cannot check when facing a bet',
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      p.lastAction = { type: 'check', amount: 0, street: this.street };
    } else if (actionType === 'call') {
      if (legal.canCheck) {
        return {
          ok: false,
          errorCode: 'ERR_NOTHING_TO_CALL',
          errorMessage: 'Nothing to call; use check instead',
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      deltaChips = this.postChips(p, legal.callAmount);
      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      p.lastAction = {
        type: p.isAllIn ? 'allin' : 'call',
        amount: deltaChips,
        street: this.street,
      };
    } else if (actionType === 'bet') {
      if (!legal.canBet) {
        return {
          ok: false,
          errorCode: 'ERR_CANNOT_BET',
          errorMessage: 'Cannot open bet when facing an existing bet',
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      const target = Math.floor(req.amount ?? 0);
      if (!Number.isFinite(target) || target < legal.minRaiseTo || target > legal.maxRaiseTo) {
        return {
          ok: false,
          errorCode: 'ERR_INVALID_BET_AMOUNT',
          errorMessage: `Bet must be between ${legal.minRaiseTo} and ${legal.maxRaiseTo}`,
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      deltaChips = this.postChips(p, target - p.streetBet);
      const isFullBet = p.streetBet >= this.bigBlind;
      this.currentBet = p.streetBet;
      if (isFullBet) {
        this.minRaiseIncrement = p.streetBet;
        this.lastFullBetLevel = p.streetBet;
        this.reopenActionVersion += 1;
      }
      if (this.street === 'river') {
        this.riverAggressorSeat = p.seatIndex;
      }
      this.streetRaiseCount += 1;
      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      actionType = p.isAllIn ? 'allin' : 'bet';
      p.lastAction = { type: actionType, amount: p.streetBet, street: this.street };
    } else if (actionType === 'raise') {
      if (!legal.canRaise) {
        return {
          ok: false,
          errorCode: legal.raiseCapReached ? 'ERR_RAISE_CAP_REACHED' : 'ERR_CANNOT_RAISE',
          errorMessage: legal.raiseCapReached
            ? `Street raise cap (${MAX_RAISES_PER_STREET}) reached; you may only call or fold`
            : 'Raising is not allowed (betting not reopened or insufficient stack)',
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      const target = Math.floor(req.amount ?? 0);
      if (!Number.isFinite(target) || target < legal.minRaiseTo || target > legal.maxRaiseTo) {
        return {
          ok: false,
          errorCode: 'ERR_INVALID_RAISE_AMOUNT',
          errorMessage: `Raise target must be between ${legal.minRaiseTo} and ${legal.maxRaiseTo}`,
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      deltaChips = this.postChips(p, target - p.streetBet);
      this.handleRaiseLevelUpdate(p);
      this.streetRaiseCount += 1;
      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      actionType = p.isAllIn ? 'allin' : 'raise';
      p.lastAction = { type: actionType, amount: p.streetBet, street: this.street };
    } else if (actionType === 'allin') {
      if (p.stack <= 0) {
        return {
          ok: false,
          errorCode: 'ERR_NO_CHIPS',
          errorMessage: 'Player has no chips left',
          handCompleted: false,
          streetAdvanced: false,
        };
      }
      // If facing a bet where raising is NOT allowed AND player has more than callAmount, they cannot shove!
      if (this.currentBet > 0 && !legal.canRaise && !legal.callIsAllIn) {
        return {
          ok: false,
          errorCode: legal.raiseCapReached ? 'ERR_RAISE_CAP_REACHED' : 'ERR_CANNOT_RAISE',
          errorMessage: legal.raiseCapReached
            ? `Street raise cap (${MAX_RAISES_PER_STREET}) reached; you may only call or fold`
            : 'Betting is not reopened; you may only call or fold',
          handCompleted: false,
          streetAdvanced: false,
        };
      }

      const prevBet = this.currentBet;
      deltaChips = this.postChips(p, p.stack);

      if (prevBet === 0) {
        this.currentBet = p.streetBet;
        if (p.streetBet >= this.bigBlind) {
          this.minRaiseIncrement = p.streetBet;
          this.lastFullBetLevel = p.streetBet;
          this.reopenActionVersion += 1;
        }
        if (this.street === 'river') {
          this.riverAggressorSeat = p.seatIndex;
        }
        this.streetRaiseCount += 1;
      } else if (p.streetBet > prevBet) {
        this.handleRaiseLevelUpdate(p);
        this.streetRaiseCount += 1;
      }

      p.actedThisStreet = true;
      p.lastActedVersion = this.reopenActionVersion;
      p.lastAction = { type: 'allin', amount: p.streetBet, street: this.street };
    } else {
      return {
        ok: false,
        errorCode: 'ERR_UNKNOWN_ACTION',
        errorMessage: `Unknown action type: ${String(actionType)}`,
        handCompleted: false,
        streetAdvanced: false,
      };
    }

    this.pushHistory({
      id: randomUUID(),
      handNumber: this.handNumber,
      timestamp: Date.now(),
      kind: 'player_action',
      street: this.street,
      playerId: p.id,
      playerName: p.name,
      position: p.position,
      actionType: p.lastAction.type,
      deltaAmount: deltaChips,
      totalStreetBet: p.streetBet,
      isAllIn: p.isAllIn,
    });

    if (
      streetBefore === 'preflop' &&
      (p.lastAction.type === 'raise' ||
        p.lastAction.type === 'bet' ||
        (p.lastAction.type === 'allin' && p.streetBet > currentBetBefore))
    ) {
      this.preflopAggressorId = p.id;
    }

    this.currentHandActionLog.push({
      seq: this.currentHandActionLog.length,
      handNumber: this.handNumber,
      street: streetBefore,
      playerId: p.id,
      playerName: p.name,
      position: p.position ?? 'CO',
      actionType: p.lastAction.type,
      deltaAmount: deltaChips,
      totalStreetBet: p.streetBet,
      streetBetBefore,
      isAllIn: p.isAllIn,
      potBefore,
      toCallBefore,
      currentBetBefore,
      minRaiseIncrementBefore,
      canRaiseBefore,
      isClosingCheckBefore,
      preflopRaiseCountBefore,
      limperCountBefore,
      stackBefore,
      effectiveStackBB,
      dealtPlayersCount: this.players.filter((pl) => pl.position !== null).length,
      activeOpponentsBefore: activeOppsBefore.length,
      headsUpOpponentIdBefore: huOppBefore?.id ?? null,
      headsUpOpponentNameBefore: huOppBefore?.name ?? null,
      headsUpOpponentPositionBefore: huOppBefore?.position ?? null,
      headsUpOpponentStackBefore: huOppBefore?.stack ?? 0,
      isInPosition: isInPositionBefore,
      wasPreflopAggressor: wasPreflopAggressorBefore,
      boardCards: boardBefore,
    });

    this.recalculatePots();

    // Check if only 1 non-folded player remains -> immediate win without showdown
    const remainingActive = this.players.filter((pl) => !pl.hasFolded);
    if (remainingActive.length <= 1) {
      this.actingSeat = null;
      this.finishHandByFold();
      return { ok: true, handCompleted: true, streetAdvanced: false };
    }

    // Check if current betting round is complete
    if (this.isBettingRoundComplete()) {
      const handCompleted = this.advanceStreetOrShowdown();
      return { ok: true, handCompleted, streetAdvanced: true };
    }

    // Advance to next actionable seat clockwise
    const nextSeat = this.findNextActionableSeat(p.seatIndex);
    if (nextSeat === null) {
      const handCompleted = this.advanceStreetOrShowdown();
      return { ok: true, handCompleted, streetAdvanced: true };
    }

    this.actingSeat = nextSeat;
    return { ok: true, handCompleted: false, streetAdvanced: false };
  }

  private handleRaiseLevelUpdate(p: EnginePlayer): void {
    const raiseDeltaFromCurrent = p.streetBet - this.currentBet;
    const raiseDeltaFromLastFull = p.streetBet - this.lastFullBetLevel;
    this.currentBet = p.streetBet;

    // A full raise occurs when the increment is >= minRaiseIncrement
    // (also handles cumulative short all-ins reaching a full raise increment above lastFullBetLevel)
    if (raiseDeltaFromCurrent >= this.minRaiseIncrement) {
      this.minRaiseIncrement = raiseDeltaFromCurrent;
      this.lastFullBetLevel = p.streetBet;
      this.reopenActionVersion += 1;
      if (this.street === 'preflop') {
        this.preflopRaiseCount += 1;
      }
      if (this.street === 'river') {
        this.riverAggressorSeat = p.seatIndex;
      }
    } else if (raiseDeltaFromLastFull >= this.minRaiseIncrement) {
      this.minRaiseIncrement = raiseDeltaFromLastFull;
      this.lastFullBetLevel = p.streetBet;
      this.reopenActionVersion += 1;
      if (this.street === 'preflop') {
        this.preflopRaiseCount += 1;
      }
      if (this.street === 'river') {
        this.riverAggressorSeat = p.seatIndex;
      }
    }
    // Otherwise: short all-in raise -> currentBet increases, but minRaiseIncrement & reopenActionVersion stay unchanged!
  }

  private postChips(p: EnginePlayer, requested: number): number {
    const actual = Math.max(0, Math.min(requested, p.stack));
    p.stack -= actual;
    p.streetBet += actual;
    p.totalCommitted += actual;
    if (p.stack === 0) {
      p.isAllIn = true;
    }
    return actual;
  }

  private isBettingRoundComplete(): boolean {
    const active = this.players.filter((p) => !p.hasFolded);
    if (active.length <= 1) return true;

    const canStillAct = active.filter((p) => !p.isAllIn);
    if (canStillAct.length === 0) return true;

    // If only 1 player has chips left and they already matched or exceeded currentBet, no more betting possible
    if (canStillAct.length === 1 && canStillAct[0].streetBet >= this.currentBet) {
      return true;
    }

    // Every non-all-in active player must have acted on this street AND matched currentBet
    return canStillAct.every((p) => p.actedThisStreet && p.streetBet === this.currentBet);
  }

  private shouldAutoRunout(): boolean {
    const active = this.players.filter((p) => !p.hasFolded);
    const canStillAct = active.filter((p) => !p.isAllIn);
    if (canStillAct.length <= 1) {
      if (canStillAct.length === 0) return true;
      return canStillAct[0].streetBet >= this.currentBet;
    }
    return false;
  }

  private advanceStreetOrShowdown(): boolean {
    if (this.street === 'river') {
      this.actingSeat = null;
      this.refundUncalledExcess();
      this.resolveShowdown();
      return true;
    }

    // If everyone (or all but one already matched) is all-in, run out remaining streets immediately
    if (this.shouldAutoRunout()) {
      this.actingSeat = null;
      this.refundUncalledExcess();
      this.runoutToShowdown();
      return true;
    }

    this.dealNextStreet();
    return false;
  }

  /**
   * Refunds any strictly uncalled chips above the second-highest commitment at the table.
   * Preserves exact chip conservation (reduces totalCommitted and increases stack by the same delta).
   */
  private refundUncalledExcess(): void {
    const sorted = [...this.players]
      .filter((p) => p.totalCommitted > 0)
      .sort((a, b) => b.totalCommitted - a.totalCommitted);
    if (sorted.length < 2) return;
    const highest = sorted[0];
    const second = sorted[1];
    if (highest.totalCommitted > second.totalCommitted && !highest.hasFolded) {
      const excess = highest.totalCommitted - second.totalCommitted;
      highest.totalCommitted -= excess;
      highest.streetBet = Math.max(0, highest.streetBet - excess);
      highest.stack += excess;
      if (highest.stack > 0) {
        highest.isAllIn = false;
      }
    }
  }

  private dealNextStreet(): void {
    if (!this.deck) throw new Error('Deck missing during street transition');

    for (const p of this.players) {
      p.streetBet = 0;
      p.actedThisStreet = false;
      p.lastActedVersion = 0;
      if (p.lastAction && p.lastAction.type !== 'fold' && p.lastAction.type !== 'allin') {
        p.lastAction = null;
      }
    }

    this.currentBet = 0;
    this.lastFullBetLevel = 0;
    this.minRaiseIncrement = this.bigBlind;
    this.reopenActionVersion = 1;
    this.streetRaiseCount = 0;

    if (this.street === 'preflop') {
      this.street = 'flop';
      this.burnCards.push(this.deck.burn());
      const flop = [this.deck.dealOne(), this.deck.dealOne(), this.deck.dealOne()];
      this.communityCards.push(...flop);
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'deal_street',
        street: 'flop',
        cards: flop,
      });
    } else if (this.street === 'flop') {
      this.street = 'turn';
      this.burnCards.push(this.deck.burn());
      const turn = this.deck.dealOne();
      this.communityCards.push(turn);
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'deal_street',
        street: 'turn',
        cards: [turn],
      });
    } else if (this.street === 'turn') {
      this.street = 'river';
      this.burnCards.push(this.deck.burn());
      const river = this.deck.dealOne();
      this.communityCards.push(river);
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'deal_street',
        street: 'river',
        cards: [river],
      });
    }

    // Postflop first to act: first actionable player clockwise from buttonSeat
    const firstPostflop = this.findNextActionableSeat(this.buttonSeat);
    this.actingSeat = firstPostflop;
  }

  private runoutToShowdown(): void {
    while (this.street !== 'river') {
      this.dealNextStreet();
    }
    this.actingSeat = null;
    this.resolveShowdown();
  }

  private finishHandByFold(): void {
    this.street = 'showdown';
    this.refundUncalledExcess();
    this.recalculatePots();
    const clockwiseIds = this.getClockwisePlayerIdsFromLeftOfButton();
    const payouts = settlePots(this.pots, new Map(), clockwiseIds, true);
    this.applyPayouts(payouts);
    this.handInProgress = false;
    this.archiveCompletedHand();
  }

  private resolveShowdown(): void {
    this.street = 'showdown';
    this.recalculatePots();

    const contenders = this.players.filter((p) => !p.hasFolded && p.holeCards !== null);
    const evaluatedMap = new Map<string, EvaluatedHand>();

    for (const p of contenders) {
      const evaluated = evaluateBestHand([...p.holeCards!, ...this.communityCards]);
      evaluatedMap.set(p.id, evaluated);
    }

    // Showdown reveal order: last river aggressor first (if active), else clockwise from left of BTN
    const contenderSeats = contenders.map((p) => p.seatIndex);
    let startSeat: number;
    if (
      this.riverAggressorSeat !== null &&
      contenderSeats.includes(this.riverAggressorSeat)
    ) {
      startSeat = this.riverAggressorSeat;
    } else {
      startSeat = this.findNextSeatInList(this.buttonSeat, contenderSeats);
    }

    const revealOrder = this.getClockwiseSeatsStartingAt(startSeat, contenderSeats);
    for (const seat of revealOrder) {
      const p = this.getPlayerBySeat(seat)!;
      const ev = evaluatedMap.get(p.id)!;
      p.shownAtShowdown = true;
      p.showdownHandCategory = ev.category;
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'showdown_reveal',
        playerId: p.id,
        playerName: p.name,
        cards: p.holeCards!,
        handCategory: ev.category,
        bestFive: ev.bestFive,
      });
    }

    const clockwiseIds = this.getClockwisePlayerIdsFromLeftOfButton();
    const payouts = settlePots(this.pots, evaluatedMap, clockwiseIds, false);
    this.applyPayouts(payouts);
    this.handInProgress = false;
    this.archiveCompletedHand();
  }

  private archiveCompletedHand(): void {
    const record: ArchivedHandRecord = {
      handNumber: this.handNumber,
      timestamp: Date.now(),
      bigBlind: this.bigBlind,
      config: { ...this.config },
      communityCards: [...this.communityCards],
      actionLog: this.currentHandActionLog.map((snap) => ({
        ...snap,
        boardCards: [...snap.boardCards],
      })),
      players: this.players.map((pl) => ({
        id: pl.id,
        name: pl.name,
        position: pl.position,
        isBot: pl.isBot,
        holeCards: pl.holeCards ? [pl.holeCards[0], pl.holeCards[1]] : null,
        shownAtShowdown: pl.shownAtShowdown,
      })),
    };
    this.archivedHands.push(record);
    if (this.archivedHands.length > this.maxArchivedHands) {
      this.archivedHands.splice(0, this.archivedHands.length - this.maxArchivedHands);
    }
  }

  private applyPayouts(payouts: PotPayout[]): void {
    this.lastPayouts = payouts;
    for (const payout of payouts) {
      const winnerNames: string[] = [];
      for (const [pid, amount] of Object.entries(payout.perWinnerAmounts)) {
        const player = this.getPlayerById(pid);
        if (player) {
          player.stack += amount;
          winnerNames.push(player.name);
        }
      }
      this.pushHistory({
        id: randomUUID(),
        handNumber: this.handNumber,
        timestamp: Date.now(),
        kind: 'pot_award',
        potId: payout.potId,
        isMain: payout.isMain,
        winnerIds: payout.winnerIds,
        winnerNames,
        amount: payout.amount,
        handCategory: payout.handCategory,
        wonByFold: payout.wonByFold,
      });
    }

    // Clear street bets after settlement
    for (const p of this.players) {
      p.streetBet = 0;
    }
  }

  recalculatePots(forceFinalSplit = false): void {
    this.pots = buildPots(
      this.players.map((p) => ({
        playerId: p.id,
        totalCommitted: p.totalCommitted,
        hasFolded: p.hasFolded,
        isAllIn: p.isAllIn,
      })),
      { splitOnlyAtAllIn: !forceFinalSplit && this.street !== 'showdown' },
    );
  }

  getTotalPot(): number {
    return this.pots.reduce((acc, pot) => acc + pot.amount, 0);
  }

  /**
   * Verifies strict chip conservation at any point (mid-hand or between hands).
   */
  verifyChipConservation(): { conserved: boolean; expected: number; actual: number } {
    const stackSum = this.players.reduce((sum, p) => sum + p.stack, 0);
    const potSum = this.handInProgress
      ? this.players.reduce((sum, p) => sum + p.totalCommitted, 0)
      : 0;
    const actual = stackSum + potSum;
    return {
      conserved: actual === this.totalChipsInjected,
      expected: this.totalChipsInjected,
      actual,
    };
  }

  pushHistory(event: HandHistoryEvent): void {
    this.handHistory.push(event);
    if (this.handHistory.length > this.maxHistoryEvents) {
      this.handHistory.splice(0, this.handHistory.length - this.maxHistoryEvents);
    }
  }

  private findNextSeatInList(fromSeat: number, sortedSeats: number[]): number {
    for (const s of sortedSeats) {
      if (s > fromSeat) return s;
    }
    return sortedSeats[0];
  }

  private getClockwiseSeatsStartingAt(startSeat: number, sortedSeats: number[]): number[] {
    const startIdx = sortedSeats.indexOf(startSeat);
    if (startIdx === -1) return [...sortedSeats];
    return [...sortedSeats.slice(startIdx), ...sortedSeats.slice(0, startIdx)];
  }

  private findNextActionableSeat(fromSeat: number): number | null {
    const actionableSeats = this.players
      .filter((p) => !p.hasFolded && !p.isAllIn && !p.isSittingOut)
      .map((p) => p.seatIndex)
      .sort((a, b) => a - b);

    if (actionableSeats.length === 0) return null;

    // Walk clockwise from fromSeat and pick the first seat that actually needs to act or hasn't acted
    const startSeat = this.findNextSeatInList(fromSeat, actionableSeats);
    const ordered = this.getClockwiseSeatsStartingAt(startSeat, actionableSeats);
    for (const seat of ordered) {
      const p = this.getPlayerBySeat(seat)!;
      if (!p.actedThisStreet || p.streetBet < this.currentBet) {
        return seat;
      }
    }
    return null;
  }

  private getClockwisePlayerIdsFromLeftOfButton(): string[] {
    const allSeats = this.players.map((p) => p.seatIndex).sort((a, b) => a - b);
    if (allSeats.length === 0) return [];
    const firstLeft = this.findNextSeatInList(this.buttonSeat, allSeats);
    const ordered = this.getClockwiseSeatsStartingAt(firstLeft, allSeats);
    return ordered.map((s) => this.getPlayerBySeat(s)!.id);
  }

  private computeIsInPositionPostflop(seatIndex: number, opponents: EnginePlayer[]): boolean {
    if (opponents.length === 0) return true;
    const activeSeats = [seatIndex, ...opponents.map((o) => o.seatIndex)].sort((a, b) => a - b);
    let startIdx = activeSeats.findIndex((s) => s > this.buttonSeat);
    if (startIdx === -1) startIdx = 0;
    const order = [...activeSeats.slice(startIdx), ...activeSeats.slice(0, startIdx)];
    const myIdx = order.indexOf(seatIndex);
    return myIdx >= 0 && opponents.every((opp) => order.indexOf(opp.seatIndex) < myIdx);
  }
}
