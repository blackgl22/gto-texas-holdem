import type {
  BigBlind,
  BotDifficulty,
  HumanCount,
  PositionLabel,
  StackDepth,
  TableSize,
  TurnTimerSeconds,
} from './constants.js';

export type Suit = 's' | 'h' | 'd' | 'c';
export type Rank = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14;
export type CardCode = string; // e.g., 'As', 'Td', '2c'

export interface Card {
  rank: Rank;
  suit: Suit;
  code: CardCode;
}

export enum HandCategory {
  HIGH_CARD = 0,
  ONE_PAIR = 1,
  TWO_PAIR = 2,
  THREE_OF_A_KIND = 3,
  STRAIGHT = 4,
  FLUSH = 5,
  FULL_HOUSE = 6,
  FOUR_OF_A_KIND = 7,
  STRAIGHT_FLUSH = 8,
  ROYAL_FLUSH = 9,
}

export interface EvaluatedHand {
  category: HandCategory;
  /** Comparable integer score; strictly greater means strictly stronger hand. */
  score: number;
  /** Ranks used for tie-breaking in descending significance order. */
  tiebreakers: number[];
  /** Exact 5 cards forming the best hand. */
  bestFive: CardCode[];
}

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';
export type RoomStatus = 'lobby' | 'playing' | 'ended';
export type ActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export interface RoomConfig {
  tableSize: TableSize;
  humanCount: HumanCount;
  stackDepth: StackDepth;
  bigBlind: BigBlind;
  turnTimerSeconds: TurnTimerSeconds;
  botDifficulty?: BotDifficulty;
  allowTopUp?: boolean;
}

export interface PlayerActionRequest {
  type: ActionType;
  /**
   * For 'bet' and 'raise', represents the player's target TOTAL commitment on the current street.
   * For 'allin', ignored (uses full remaining stack).
   */
  amount?: number;
}

export interface LegalActions {
  canFold: boolean;
  canCheck: boolean;
  /** Additional chips needed to call (capped at player's remaining stack). */
  callAmount: number;
  /** Whether calling will put the player all-in. */
  callIsAllIn: boolean;
  canBet: boolean;
  canRaise: boolean;
  /** Minimum TOTAL street commitment for a legal bet or raise. */
  minRaiseTo: number;
  /** Maximum TOTAL street commitment (player's streetBet + stack). */
  maxRaiseTo: number;
  /** True if the player can shove all-in as a bet/raise/call. */
  canAllIn: boolean;
  /** True when the per-street bet/raise cap has blocked further raising. */
  raiseCapReached?: boolean;
}

export interface PotSlice {
  id: number;
  amount: number;
  eligiblePlayerIds: string[];
  isMain: boolean;
}

export interface PotPayout {
  potId: number;
  isMain: boolean;
  amount: number;
  winnerIds: string[];
  perWinnerAmounts: Record<string, number>;
  oddChipRecipientId?: string;
  handCategory?: HandCategory;
  winningCards?: CardCode[];
  wonByFold: boolean;
}

export type HandHistoryEvent =
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'hand_start';
      buttonSeat: number;
      sbName: string;
      bbName: string;
      sbAmount: number;
      bbAmount: number;
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'deal_street';
      street: 'flop' | 'turn' | 'river';
      cards: CardCode[];
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'player_action';
      street: Street;
      playerId: string;
      playerName: string;
      position: PositionLabel | null;
      actionType: ActionType;
      /** Additional chips put in during this action. */
      deltaAmount: number;
      /** Player's total street commitment after this action. */
      totalStreetBet: number;
      isAllIn: boolean;
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'showdown_reveal';
      playerId: string;
      playerName: string;
      cards: [CardCode, CardCode];
      handCategory: HandCategory;
      bestFive: CardCode[];
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'pot_award';
      potId: number;
      isMain: boolean;
      winnerIds: string[];
      winnerNames: string[];
      amount: number;
      handCategory?: HandCategory;
      wonByFold: boolean;
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'rebuy';
      playerId: string;
      playerName: string;
      amount: number;
      newStack: number;
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'player_status';
      playerId: string;
      playerName: string;
      status: 'disconnected' | 'reconnected' | 'sat_out' | 'timeout_fold' | 'timeout_check';
    }
  | {
      id: string;
      handNumber: number;
      timestamp: number;
      kind: 'match_end';
      bustedNames: string[];
      reviewSeconds: number;
    };

export interface SanitizedPlayerState {
  id: string;
  seatIndex: number;
  name: string;
  isBot: boolean;
  isHost: boolean;
  stack: number;
  streetBet: number;
  totalCommitted: number;
  position: PositionLabel | null;
  hasFolded: boolean;
  isAllIn: boolean;
  isSittingOut: boolean;
  isConnected: boolean;
  disconnectDeadline: number | null;
  pendingTopUp: boolean;
  hasCards: boolean;
  /**
   * STRICT ANTI-CHEAT:
   * Only populated for the viewing player themselves, or for players who showed cards at showdown.
   * Always null for unshown opponents.
   */
  holeCards: [CardCode, CardCode] | null;
  lastAction: {
    type: ActionType;
    amount: number;
    street: Street;
  } | null;
  showdownHandCategory: HandCategory | null;
}

export type NetworkEndpointKind = 'virtual_lan' | 'lan' | 'custom';

export interface NetworkEndpoint {
  url: string;
  address: string;
  interfaceName: string;
  kind: NetworkEndpointKind;
  provider?: string;
}

export interface ReviewableSpotSummary {
  seq: number;
  street: 'flop' | 'turn' | 'river';
  actorId: string;
  actorName: string;
  actorPosition: PositionLabel;
  isViewer: boolean;
  boardCards: CardCode[];
  pot: number;
  toCall: number;
  chosenAction: ActionType;
  chosenTotalStreetBet: number;
  deltaAmount: number;
}

export interface ReviewableHandSummary {
  handNumber: number;
  timestamp: number;
  finalBoard: CardCode[];
  /** Viewer's own hole cards in that completed hand (strictly private to viewer). */
  viewerHoleCards: [CardCode, CardCode] | null;
  viewerPosition: PositionLabel | null;
  /** Heads-up postflop decision spots eligible for real-time Wasm GTO solver analysis. */
  spots: ReviewableSpotSummary[];
}

export type CoachVerdict =
  | 'optimal'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder'
  | 'range_only';

export interface GtoCoachActionBreakdown {
  kind: ActionType;
  /** Sizing code such as 'check', 'fold', 'call', '33%', '75%', '125%', 'raise_75%', 'allin'. */
  label: string;
  /** Total street commitment in chips corresponding to this solver branch. */
  targetTotalBet: number;
  /** Nash strategy frequency for actor's specific hand (if visible to viewer), else range-wide frequency. */
  frequency: number;
  /** Prior-weighted overall frequency across the actor's entire unblocked range at this node. */
  rangeFrequency: number;
  /** Net chip EV from this decision point for actor's specific hand (`null` when opponent cards are private). */
  evChips: number | null;
}

export interface GtoMatrixCell {
  /** Canonical 169 hand key (e.g. 'AA', 'AKs', 'AKo') in 13x13 row-major order. */
  handKey: string;
  /** Mean Bayesian prior reach weight in [0, 1] entering this decision spot (0 if blocked/folded). */
  priorWeight: number;
  /** Action probability distribution `[p_0 .. p_{A-1}]` across `actions`. */
  frequencies: number[];
  /** Range-weighted best-action net chip EV for this hand class. */
  bestEvChips: number;
}

export interface GtoHeroCoachEvaluation {
  bestActionIndex: number;
  bestEvChips: number;
  chosenActionFrequency: number;
  chosenEvChips: number;
  /** Non-negative EV loss in chips (`max(0, bestEvChips - chosenEvChips)`). */
  evLossChips: number;
  /** Non-negative EV loss in Big Blinds (`evLossChips / bigBlind`). */
  evLossBB: number;
  verdict: CoachVerdict;
}

export interface GtoSpotAnalysis {
  handNumber: number;
  seq: number;
  street: 'flop' | 'turn' | 'river';
  boardCards: CardCode[];
  pot: number;
  toCall: number;
  effectiveStack: number;
  actorId: string;
  actorName: string;
  actorPosition: PositionLabel;
  isInPosition: boolean;
  opponentName: string;
  opponentPosition: PositionLabel;
  /** Populated ONLY when `actorId === viewerPlayerId` or actor revealed cards at showdown. */
  actorHoleCards: [CardCode, CardCode] | null;
  actorCanonicalHand: string | null;
  chosenAction: ActionType;
  chosenTotalStreetBet: number;
  deltaAmount: number;
  actions: GtoCoachActionBreakdown[];
  /** 169 cells in standard 13x13 order (A..2 rows x A..2 cols; upper=suited, diag=pair, lower=offsuit). */
  matrix169: GtoMatrixCell[];
  heroEvaluation: GtoHeroCoachEvaluation | null;
  solverMeta: {
    iterations: number;
    decisionNodes: number;
    activeCombos: number;
    exploitabilityPct: number;
    elapsedMs: number;
    fromCache: boolean;
  };
}

export interface AnalyzeSpotPayload {
  handNumber: number;
  seq: number;
}

export interface AnalyzeSpotResult {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  analysis?: GtoSpotAnalysis;
}

export interface SanitizedRoomState {
  roomCode: string;
  status: RoomStatus;
  config: RoomConfig;
  smallBlind: number;
  startingStack: number;
  hostPlayerId: string;
  handNumber: number;
  street: Street;
  communityCards: CardCode[];
  pots: PotSlice[];
  totalPot: number;
  currentBet: number;
  minRaiseIncrement: number;
  streetRaiseCount: number;
  maxRaisesPerStreet: number;
  buttonSeat: number;
  sbSeat: number | null;
  bbSeat: number | null;
  actingSeat: number | null;
  turnDeadline: number | null;
  isPaused: boolean;
  nextHandAt: number | null;
  roomExpiresAt: number | null;
  bustedPlayerNames: string[];
  lastPayouts: PotPayout[];
  players: SanitizedPlayerState[];
  handHistory: HandHistoryEvent[];
  viewerPlayerId: string;
  viewerLegalActions: LegalActions | null;
  lanUrls: string[];
  networkEndpoints?: NetworkEndpoint[];
  /** Completed hands in this room eligible for post-hand GTO review (newest first). */
  reviewableHands?: ReviewableHandSummary[];
}

export interface CreateRoomPayload {
  nickname: string;
  config: RoomConfig;
}

export interface JoinRoomPayload {
  roomCode: string;
  nickname: string;
  sessionToken?: string;
}

export interface ReconnectPayload {
  roomCode: string;
  sessionToken: string;
}

export interface RoomActionResult {
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  roomCode?: string;
  playerId?: string;
  sessionToken?: string;
}

export interface ClientToServerEvents {
  'room:create': (payload: CreateRoomPayload, cb: (res: RoomActionResult) => void) => void;
  'room:join': (payload: JoinRoomPayload, cb: (res: RoomActionResult) => void) => void;
  'room:reconnect': (payload: ReconnectPayload, cb: (res: RoomActionResult) => void) => void;
  'room:start': (cb: (res: RoomActionResult) => void) => void;
  'room:leave': (cb: (res: RoomActionResult) => void) => void;
  'room:refresh_network': (cb: (res: RoomActionResult) => void) => void;
  'game:action': (payload: PlayerActionRequest, cb: (res: RoomActionResult) => void) => void;
  'game:topup': (cb: (res: RoomActionResult) => void) => void;
  'game:toggle_pause': (cb: (res: RoomActionResult) => void) => void;
  'game:next_hand': (cb: (res: RoomActionResult) => void) => void;
  'game:sit_in': (cb: (res: RoomActionResult) => void) => void;
  'gto:analyze_spot': (payload: AnalyzeSpotPayload, cb: (res: AnalyzeSpotResult) => void) => void;
}

export interface ServerToClientEvents {
  'room:state': (state: SanitizedRoomState) => void;
  'room:error': (payload: { errorCode: string; errorMessage: string }) => void;
  'room:expired': (payload: { roomCode: string; reason: 'busted' }) => void;
}
