import { HandCategory, formatChipsOrBB } from '@gto/shared';
import type {
  ActionType,
  BotDifficulty,
  CoachVerdict,
  HandHistoryEvent,
  Street,
} from '@gto/shared';

export type Locale = 'en-US';
export type DisplayMode = 'chips' | 'bb';

export interface TranslationDict {
  appTitle: string;
  appSubtitle: string;
  badgeCashGame: string;
  badgeGtoBots: string;
  badgeAntiCheat: string;
  // Lobby
  createTable: string;
  joinTable: string;
  yourNickname: string;
  nicknamePlaceholder: string;
  tableSize: string;
  playersSuffix: string;
  humanPlayers: string;
  humanSoloHint: string;
  humanMultiHint: string;
  startingStack: string;
  bigBlind: string;
  blindsSummary: string;
  turnTimer: string;
  timerOff: string;
  timerSeconds: string;
  timerSoloDisabled: string;
  botDifficulty: string;
  difficultyLabels: Record<BotDifficulty, string>;
  difficultyHints: Record<BotDifficulty, string>;
  allowTopUpLabel: string;
  allowTopUpOn: string;
  allowTopUpOff: string;
  allowTopUpOnHint: string;
  allowTopUpOffHint: string;
  launchSoloNow: string;
  createRoomLobby: string;
  roomCodeLabel: string;
  roomCodePlaceholder: string;
  joinRoomBtn: string;
  // Waiting lobby
  waitingLobbyTitle: string;
  roomCode: string;
  copyCode: string;
  copyLanLink: string;
  copied: string;
  lanShareHint: string;
  virtualLanTag: string;
  localLanTag: string;
  customUrlTag: string;
  refreshNetworkBtn: string;
  virtualLanTip: string;
  seatedHumans: string;
  autoBotFillHint: string;
  autoBotFillFullHint: string;
  hostTag: string;
  youTag: string;
  startTableBtn: string;
  startTableFullBtn: string;
  waitingForHost: string;
  leaveRoom: string;
  // Top HUD
  handLabel: string;
  blindsLabel: string;
  displayChips: string;
  displayBB: string;
  topUpBtn: string;
  topUpQueued: string;
  topUpFull: string;
  topUpDisabled: string;
  topUpOffTag: string;
  pauseBtn: string;
  resumeBtn: string;
  pausedBanner: string;
  soundOn: string;
  soundOff: string;
  historyToggle: string;
  exitTable: string;
  // Table / Seats
  botBadge: string;
  sittingOut: string;
  sitBackIn: string;
  disconnected: string;
  reconnecting: string;
  allInBadge: string;
  foldedBadge: string;
  mainPot: string;
  sidePot: string;
  totalPot: string;
  winnerBanner: string;
  nextHandIn: string;
  riverReviewIn: string;
  nextHandNowBtn: string;
  waitingNextHand: string;
  matchEndedBanner: string;
  matchReviewIn: string;
  recreateRoomBtn: string;
  streetCapBadge: string;
  // Actions
  actionFold: string;
  actionCheck: string;
  actionCall: string;
  actionBet: string;
  actionRaise: string;
  actionRaiseTo: string;
  actionAllIn: string;
  quickThirdPot: string;
  quickHalfPot: string;
  quickTwoThirdsPot: string;
  quickPot: string;
  quickAllIn: string;
  yourTurn: string;
  waitingForTurn: string;
  betNotReopenedHint: string;
  raiseCapReachedHint: string;
  // Hand History & GTO Coach
  handHistoryTitle: string;
  handHistoryEmpty: string;
  gtoDisclaimer: string;
  gtoCoachToggle: string;
  gtoCoachTitle: string;
  gtoAnalyzeHandBtn: string;
  gtoEmptyHands: string;
  gtoNoPostflopSpots: string;
  gtoSelectHandLabel: string;
  gtoSpotsCount: string;
  gtoSolvingSpinner: string;
  gtoHeroBadge: string;
  gtoYourPlay: string;
  gtoBestPlay: string;
  gtoEvLossLabel: string;
  gtoFreqLabel: string;
  gtoRangeFreqLabel: string;
  gtoPriorWeightLabel: string;
  gtoOutOfRange: string;
  gtoMatrixTitle: string;
  gtoMatrixHint: string;
  gtoPrivateCardsHint: string;
  gtoCachedTag: string;
  gtoVerdicts: Record<CoachVerdict, string>;
  // Streets
  streets: Record<Street, string>;
  // Hand ranks
  handRanks: Record<HandCategory, string>;
  // Actions short
  actionShort: Record<ActionType, string>;
  // Errors
  errors: Record<string, string>;
}

export const TRANSLATIONS: Record<Locale, TranslationDict> = {
  'en-US': {
    appTitle: "GTO Hold'em Arena",
    appSubtitle: 'Real-Time Multiplayer Cash Game & Rust-Wasm Subgame GTO Lab',
    badgeCashGame: 'Rake-Free Cash',
    badgeGtoBots: 'Wasm CFR+ AI',
    badgeAntiCheat: 'Server-Authoritative',
    createTable: 'Create Table',
    joinTable: 'Join by Room Code',
    yourNickname: 'Player Nickname',
    nicknamePlaceholder: 'Enter your display name...',
    tableSize: 'Table Size',
    playersSuffix: 'Players',
    humanPlayers: 'Human Seats',
    humanSoloHint: '1 Human: Instant start with N−1 GTO bots seated automatically.',
    humanMultiHint: '2–6 Humans: Share room code or LAN / Virtual LAN link (Tailscale, ZeroTier, WireGuard); remaining seats fill with GTO bots.',
    startingStack: 'Starting Stack',
    bigBlind: 'Big Blind (SB = BB/2)',
    blindsSummary: 'Blinds',
    turnTimer: 'Human Turn Timer',
    timerOff: 'Off',
    timerSeconds: '{n}s',
    timerSoloDisabled: 'Disabled in 1-Human solo practice mode',
    botDifficulty: 'AI Difficulty',
    difficultyLabels: {
      easy: 'Easy',
      medium: 'Medium',
      hard: 'Hard',
      pro: 'Pro',
    },
    difficultyHints: {
      easy: 'Loose-passive table: wide VPIP, frequent limps/calls, rare 3-bets & bluffs, no range tracking.',
      medium: 'Low-stakes regular: slightly loose preflop, L1 range tracking, moderate aggression & bluffs.',
      hard: 'Strong GTO regular: disciplined ranges, L1 tracking, plus real-time Wasm Turn & River CFR+.',
      pro: 'Full Wasm Solver Pro: real-time multi-street Flop/Turn/River PDCFR+ subgame solving with Nash range feedback.',
    },
    allowTopUpLabel: 'One-Click Top-Up',
    allowTopUpOn: 'On (Cash Game)',
    allowTopUpOff: 'Off (Bust Ends Match)',
    allowTopUpOnHint: 'Players can top up to starting stack anytime; bots auto-rebuy below 50%.',
    allowTopUpOffHint: 'No rebuys: when any player busts (0 chips), the match ends with a 30s review before the room closes.',
    launchSoloNow: 'Start Instant Solo Table',
    createRoomLobby: 'Create Multiplayer Lobby',
    roomCodeLabel: '6-Character Room Code',
    roomCodePlaceholder: 'e.g. K7M9QP',
    joinRoomBtn: 'Join Room',
    waitingLobbyTitle: 'Multiplayer Waiting Lobby',
    roomCode: 'Room Code',
    copyCode: 'Copy Code',
    copyLanLink: 'Copy Invite Link',
    copied: 'Copied!',
    lanShareHint: 'Share this URL with friends on the same Wi-Fi / LAN or Virtual LAN (Tailscale / ZeroTier / WireGuard):',
    virtualLanTag: 'Virtual LAN',
    localLanTag: 'LAN',
    customUrlTag: 'Custom',
    refreshNetworkBtn: 'Refresh IPs',
    virtualLanTip: 'Just connected Tailscale / ZeroTier / WireGuard? Click Refresh IPs to pick up the virtual adapter.',
    seatedHumans: 'Human Players Joined',
    autoBotFillHint: 'All remaining seats will be filled with layered approximate GTO bots when the host starts.',
    autoBotFillFullHint: 'All table seats are filled by human players — ready to deal!',
    hostTag: 'HOST',
    youTag: 'YOU',
    startTableBtn: 'Deal Cards & Start Table',
    startTableFullBtn: 'Deal Cards & Start Table',
    waitingForHost: 'Waiting for host to start the table...',
    leaveRoom: 'Leave',
    handLabel: 'Hand',
    blindsLabel: 'Blinds',
    displayChips: 'Chips',
    displayBB: 'BB',
    topUpBtn: 'Top Up',
    topUpQueued: 'Top-Up Queued',
    topUpFull: 'At Cap',
    topUpDisabled: 'Top-Up Off',
    topUpOffTag: 'No Top-Up',
    pauseBtn: 'Pause',
    resumeBtn: 'Resume',
    pausedBanner: 'Paused between hands — Host can resume anytime',
    soundOn: 'Sound On',
    soundOff: 'Muted',
    historyToggle: 'Hand History',
    exitTable: 'Leave',
    botBadge: 'GTO',
    sittingOut: 'Sitting Out',
    sitBackIn: 'Sit In',
    disconnected: 'Offline',
    reconnecting: 'Reconnecting...',
    allInBadge: 'ALL-IN',
    foldedBadge: 'FOLD',
    mainPot: 'Main Pot',
    sidePot: 'Side Pot',
    totalPot: 'Total Pot',
    winnerBanner: 'Won',
    nextHandIn: 'Next hand in {n}s',
    riverReviewIn: 'Review time · Next hand in {n}s',
    nextHandNowBtn: 'Deal Next Hand',
    waitingNextHand: 'Preparing next hand...',
    matchEndedBanner: 'Match Over · {names} busted (0 chips)',
    matchReviewIn: '30s Review · Room closes in {n}s',
    recreateRoomBtn: 'Return & Recreate Room',
    streetCapBadge: 'Raise Cap {c}/{m}',
    actionFold: 'Fold',
    actionCheck: 'Check',
    actionCall: 'Call',
    actionBet: 'Bet',
    actionRaise: 'Raise',
    actionRaiseTo: 'Raise to',
    actionAllIn: 'All-In',
    quickThirdPot: '1/3 Pot',
    quickHalfPot: '1/2 Pot',
    quickTwoThirdsPot: '2/3 Pot',
    quickPot: 'Pot',
    quickAllIn: 'All-In',
    yourTurn: 'Your Turn',
    waitingForTurn: 'Waiting for {name}...',
    betNotReopenedHint: 'Short all-in did not reopen raising — Call or Fold only',
    raiseCapReachedHint: 'Street bet/raise cap reached (max {n}) — Call or Fold only',
    handHistoryTitle: 'Hand History',
    handHistoryEmpty: 'Actions and pot settlements will appear here.',
    gtoDisclaimer: 'Heads-up postflop spots are solved via real-time Rust->Wasm SIMD PDCFR+ subgame solving.',
    gtoCoachToggle: 'GTO Coach',
    gtoCoachTitle: 'GTO Subgame Coach',
    gtoAnalyzeHandBtn: 'GTO Review',
    gtoEmptyHands: 'Complete a hand that reaches a 2-player Flop, Turn, or River to unlock real-time Wasm GTO strategy matrices & EV loss coaching.',
    gtoNoPostflopSpots: 'This hand ended preflop or stayed multiway (3+ players). Select another hand with a 2-player postflop spot.',
    gtoSelectHandLabel: 'Hand',
    gtoSpotsCount: '{n} spots',
    gtoSolvingSpinner: 'Solving subgame via Rust->Wasm SIMD PDCFR+...',
    gtoHeroBadge: 'YOU',
    gtoYourPlay: 'Actual Play',
    gtoBestPlay: 'GTO Optimal',
    gtoEvLossLabel: 'EV Loss',
    gtoFreqLabel: 'Hand GTO %',
    gtoRangeFreqLabel: 'Range %',
    gtoPriorWeightLabel: 'In Range',
    gtoOutOfRange: 'Folded earlier / Out of range',
    gtoMatrixTitle: '13×13 Range Strategy Matrix',
    gtoMatrixHint: 'Click or hover any cell to inspect exact mixed frequencies',
    gtoPrivateCardsHint: 'Opponent hole cards were not shown at showdown — displaying public range-wide GTO frequencies.',
    gtoCachedTag: 'Cached',
    gtoVerdicts: {
      optimal: 'Optimal Play',
      good: 'Solid Play',
      inaccuracy: 'Inaccuracy',
      mistake: 'Mistake',
      blunder: 'Blunder',
      range_only: 'Range View',
    },
    streets: {
      preflop: 'Preflop',
      flop: 'Flop',
      turn: 'Turn',
      river: 'River',
      showdown: 'Showdown',
    },
    handRanks: {
      [HandCategory.HIGH_CARD]: 'High Card',
      [HandCategory.ONE_PAIR]: 'One Pair',
      [HandCategory.TWO_PAIR]: 'Two Pair',
      [HandCategory.THREE_OF_A_KIND]: 'Three of a Kind',
      [HandCategory.STRAIGHT]: 'Straight',
      [HandCategory.FLUSH]: 'Flush',
      [HandCategory.FULL_HOUSE]: 'Full House',
      [HandCategory.FOUR_OF_A_KIND]: 'Four of a Kind',
      [HandCategory.STRAIGHT_FLUSH]: 'Straight Flush',
      [HandCategory.ROYAL_FLUSH]: 'Royal Flush',
    },
    actionShort: {
      fold: 'FOLD',
      check: 'CHECK',
      call: 'CALL',
      bet: 'BET',
      raise: 'RAISE',
      allin: 'ALL-IN',
    },
    errors: {
      ERR_INVALID_CONFIG: 'Invalid room configuration.',
      ERR_INVALID_TABLE_SIZE: 'Table size must be 6, 9, or 12 players.',
      ERR_INVALID_HUMAN_COUNT: 'Human players must be between 1 and 6.',
      ERR_INVALID_STACK_DEPTH: 'Starting stack must be 100bb or 200bb.',
      ERR_INVALID_BIG_BLIND: 'Big blind must be one of 10, 20, 50, 100, 200, 500, 1000.',
      ERR_INVALID_TURN_TIMER: 'Turn timer must be Off, 30s, or 60s.',
      ERR_INVALID_DIFFICULTY: 'Difficulty must be Easy, Medium, Hard, or Pro.',
      ERR_ROOM_NOT_FOUND: 'Room code not found. Please check and try again.',
      ERR_ROOM_FULL: 'This room has reached its human player limit.',
      ERR_GAME_ALREADY_STARTED: 'This table has already started dealing.',
      ERR_HOST_ONLY: 'Only the room host can perform this action.',
      ERR_NOT_YOUR_TURN: 'It is not your turn to act.',
      ERR_CANNOT_RAISE: 'Raising is not allowed (betting not reopened).',
      ERR_RAISE_CAP_REACHED: 'Street bet/raise cap has been reached.',
      ERR_TOPUP_DISABLED: 'One-click top-up is disabled in this room.',
      ERR_ROOM_ENDED: 'This match has ended and is in review.',
      ERR_ROOM_EXPIRED: 'Match ended and the 30s review period expired. The room has been closed — please create a new room.',
      ERR_INVALID_BET_AMOUNT: 'Bet amount is outside the legal range.',
      ERR_INVALID_RAISE_AMOUNT: 'Raise amount is outside the legal range.',
      ERR_STACK_AT_CAP: 'Your stack is already at or above the starting cap.',
      ERR_CONNECTION: 'Unable to reach game server. Please ensure the server is running.',
      ERR_NICKNAME_REQUIRED: 'Please enter a player nickname.',
      ERR_ROOM_CODE_REQUIRED: 'Please enter a 6-character room code.',
      ERR_HAND_NOT_COMPLETED: 'Only completed hands can be analyzed in GTO Coach.',
      ERR_SPOT_NOT_HEADSUP_POSTFLOP: 'GTO solver supports 2-player postflop spots only.',
      ERR_SOLVER_FAILED: 'GTO solver encountered an error on this spot.',
    },
  },
};

export function formatCardPretty(code: string): string {
  const rank = code[0] === 'T' ? '10' : code[0];
  const suitMap: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };
  return `${rank}${suitMap[code[1]] ?? code[1]}`;
}

/**
 * Formats a structured HandHistoryEvent in the active chip/BB display mode.
 */
export function formatHandHistoryEvent(
  ev: HandHistoryEvent,
  locale: Locale,
  displayMode: DisplayMode,
  bigBlind: number,
): string {
  const t = TRANSLATIONS[locale];
  const fmt = (chips: number) => formatChipsOrBB(chips, bigBlind, displayMode);

  switch (ev.kind) {
    case 'hand_start':
      return `── Hand #${ev.handNumber} | SB ${ev.sbName} (${fmt(ev.sbAmount)}), BB ${ev.bbName} (${fmt(ev.bbAmount)}) ──`;

    case 'deal_street': {
      const cardsText = ev.cards.map(formatCardPretty).join(' ');
      return `[${t.streets[ev.street]}] ${cardsText}`;
    }

    case 'player_action': {
      const pos = ev.position ? `[${ev.position}] ` : '';
      if (ev.actionType === 'fold') {
        return `${pos}${ev.playerName} folds`;
      }
      if (ev.actionType === 'check') {
        return `${pos}${ev.playerName} checks`;
      }
      if (ev.actionType === 'call') {
        return `${pos}${ev.playerName} calls ${fmt(ev.deltaAmount)}`;
      }
      if (ev.actionType === 'bet') {
        return `${pos}${ev.playerName} bets ${fmt(ev.totalStreetBet)}`;
      }
      if (ev.actionType === 'raise') {
        return `${pos}${ev.playerName} raises to ${fmt(ev.totalStreetBet)}`;
      }
      return `${pos}${ev.playerName} goes All-In to ${fmt(ev.totalStreetBet)}`;
    }

    case 'showdown_reveal': {
      const cards = ev.cards.map(formatCardPretty).join(' ');
      const rankName = t.handRanks[ev.handCategory];
      return `${ev.playerName} shows ${cards} (${rankName})`;
    }

    case 'pot_award': {
      const potName = ev.isMain
        ? t.mainPot
        : `${t.sidePot} ${ev.potId}`;
      const winners = ev.winnerNames.join(', ');
      if (ev.wonByFold) {
        return `★ ${winners} wins ${potName} ${fmt(ev.amount)} (opponents folded)`;
      }
      const rankSuffix =
        ev.handCategory !== undefined ? ` (${t.handRanks[ev.handCategory]})` : '';
      return `★ ${winners} wins ${potName} ${fmt(ev.amount)}${rankSuffix}`;
    }

    case 'rebuy':
      return `↻ ${ev.playerName} topped up +${fmt(ev.amount)} (now ${fmt(ev.newStack)})`;

    case 'player_status': {
      const statusMap: Record<typeof ev.status, string> = {
        disconnected: 'disconnected (30s grace)',
        reconnected: 'reconnected',
        sat_out: 'sat out after disconnect',
        timeout_fold: 'auto-folded (timeout)',
        timeout_check: 'auto-checked (timeout)',
      };
      return `• ${ev.playerName} ${statusMap[ev.status]}`;
    }

    case 'match_end': {
      const busted = ev.bustedNames.join(', ');
      return `■ Match Ended (${busted} busted) — ${ev.reviewSeconds}s review started`;
    }
  }
}
