import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  BOT_DISPLAY_NAMES,
  FOLD_WIN_DELAY_MS,
  MATCH_END_REVIEW_DELAY_MS,
  MAX_RAISES_PER_STREET,
  RECONNECT_GRACE_MS,
  RIVER_REVIEW_DELAY_MS,
  SHOWDOWN_DELAY_MS,
  sanitizeNickname,
  validateRoomConfig,
} from '@gto/shared';
import type {
  AnalyzeSpotResult,
  NetworkEndpoint,
  PlayerActionRequest,
  RoomActionResult,
  RoomConfig,
  RoomStatus,
  SanitizedPlayerState,
  SanitizedRoomState,
} from '@gto/shared';
import {
  chooseBotAction,
  finalizePreparedSubgameTurn,
  prepareBotTurn,
} from '../ai/gtoBot.js';
import {
  analyzeArchivedSpotAsync,
  buildReviewableHandsForViewer,
} from '../ai/gtoCoachService.js';
import { solveSubgameAsync } from '../ai/realtimeGtoSolver.js';
import { PokerTableEngine } from '../engine/gameEngine.js';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface HumanSession {
  playerId: string;
  sessionToken: string;
  socketId: string | null;
  disconnectTimer: NodeJS.Timeout | null;
}

export interface RoomTimingOptions {
  botMinDelayMs: number;
  botMaxDelayMs: number;
  showdownDelayMs: number;
  riverReviewDelayMs?: number;
  matchEndReviewDelayMs?: number;
  foldWinDelayMs: number;
  reconnectGraceMs: number;
}

export const DEFAULT_TIMING: RoomTimingOptions = {
  botMinDelayMs: 450,
  botMaxDelayMs: 820,
  showdownDelayMs: SHOWDOWN_DELAY_MS,
  riverReviewDelayMs: RIVER_REVIEW_DELAY_MS,
  matchEndReviewDelayMs: MATCH_END_REVIEW_DELAY_MS,
  foldWinDelayMs: FOLD_WIN_DELAY_MS,
  reconnectGraceMs: RECONNECT_GRACE_MS,
};

export type RoomStateBroadcaster = (room: GameRoom) => void;
export type NetworkEndpointsProvider = () => NetworkEndpoint[];

function normalizeEndpointsProvider(
  source: string[] | NetworkEndpointsProvider,
): NetworkEndpointsProvider {
  if (typeof source === 'function') return source;
  const staticEndpoints: NetworkEndpoint[] = source.map((url) => ({
    url,
    address: url,
    interfaceName: 'LAN',
    kind: 'lan',
  }));
  return () => staticEndpoints;
}

export class GameRoom {
  readonly roomCode: string;
  readonly engine: PokerTableEngine;
  readonly createdAt = Date.now();
  lastActiveAt = Date.now();
  status: RoomStatus = 'lobby';
  hostPlayerId = '';
  isPaused = false;
  nextHandAt: number | null = null;
  roomExpiresAt: number | null = null;
  bustedPlayerNames: string[] = [];
  turnDeadline: number | null = null;

  readonly sessions = new Map<string, HumanSession>(); // playerId -> session
  readonly tokenToPlayerId = new Map<string, string>(); // sessionToken -> playerId

  private actionLock: Promise<void> = Promise.resolve();
  private botTimer: NodeJS.Timeout | null = null;
  private turnTimer: NodeJS.Timeout | null = null;
  private nextHandTimer: NodeJS.Timeout | null = null;
  private matchEndTimer: NodeJS.Timeout | null = null;
  private timing: RoomTimingOptions;
  private onStateChanged: RoomStateBroadcaster;
  private onRoomExpired?: (room: GameRoom) => void;
  private getNetworkEndpoints: NetworkEndpointsProvider;
  private destroyed = false;

  constructor(
    roomCode: string,
    config: RoomConfig,
    lanUrlsOrProvider: string[] | NetworkEndpointsProvider,
    onStateChanged: RoomStateBroadcaster,
    timing: RoomTimingOptions = DEFAULT_TIMING,
    onRoomExpired?: (room: GameRoom) => void,
  ) {
    this.roomCode = roomCode;
    this.engine = new PokerTableEngine(config);
    this.getNetworkEndpoints = normalizeEndpointsProvider(lanUrlsOrProvider);
    this.onStateChanged = onStateChanged;
    this.timing = timing;
    this.onRoomExpired = onRoomExpired;
  }

  /** Serializes all state mutations for this room to eliminate race conditions / double submits. */
  withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.actionLock.then(() => fn());
    this.actionLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  addHumanPlayer(nicknameRaw: string, socketId: string | null, isHost: boolean): {
    playerId: string;
    sessionToken: string;
  } {
    const humanCount = this.engine.players.filter((p) => !p.isBot).length;
    if (humanCount >= this.engine.config.humanCount) {
      throw new Error('ERR_ROOM_FULL');
    }
    if (this.status !== 'lobby') {
      throw new Error('ERR_GAME_ALREADY_STARTED');
    }

    const nickname = sanitizeNickname(nicknameRaw) || `Player ${humanCount + 1}`;
    const playerId = randomUUID();
    const sessionToken = randomBytes(24).toString('hex');
    const seatIndex = this.findFirstOpenSeat();
    if (seatIndex === -1) {
      throw new Error('ERR_ROOM_FULL');
    }

    this.engine.addPlayer({
      id: playerId,
      seatIndex,
      name: nickname,
      isBot: false,
      isHost,
    });
    if (isHost) {
      this.hostPlayerId = playerId;
    }

    this.sessions.set(playerId, {
      playerId,
      sessionToken,
      socketId,
      disconnectTimer: null,
    });
    this.tokenToPlayerId.set(sessionToken, playerId);

    return { playerId, sessionToken };
  }

  /** Fills all remaining seats with layered GTO bots and starts Hand 1. */
  startGame(requesterPlayerId: string): RoomActionResult {
    if (this.status === 'playing') {
      return { ok: false, errorCode: 'ERR_GAME_ALREADY_STARTED' };
    }
    if (this.status === 'ended') {
      return { ok: false, errorCode: 'ERR_ROOM_ENDED' };
    }
    if (requesterPlayerId !== this.hostPlayerId) {
      return { ok: false, errorCode: 'ERR_HOST_ONLY' };
    }

    this.seatPlayersForStart();
    this.status = 'playing';
    this.startHandInternal();
    this.broadcast();
    return { ok: true, roomCode: this.roomCode };
  }

  /** Instant-start helper for 1-human solo mode. */
  startSoloImmediately(): void {
    this.seatPlayersForStart();
    this.status = 'playing';
    this.startHandInternal();
    this.broadcast();
  }

  handleHumanAction(playerId: string, req: PlayerActionRequest): RoomActionResult {
    if (this.status !== 'playing' || !this.engine.handInProgress) {
      return { ok: false, errorCode: 'ERR_NO_ACTIVE_HAND' };
    }
    const res = this.engine.applyAction(playerId, req);
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.errorCode ?? 'ERR_ILLEGAL_ACTION',
        errorMessage: res.errorMessage,
      };
    }

    this.clearTurnTimer();
    if (res.handCompleted) {
      this.onHandCompleted();
    } else {
      this.scheduleNextActor();
    }
    this.broadcast();
    return { ok: true };
  }

  handleTopUp(playerId: string): RoomActionResult {
    if (this.status === 'ended') {
      return { ok: false, errorCode: 'ERR_ROOM_ENDED' };
    }
    if (this.engine.config.allowTopUp === false) {
      return { ok: false, errorCode: 'ERR_TOPUP_DISABLED' };
    }
    const res = this.engine.requestTopUp(playerId);
    if (!res.ok) {
      return { ok: false, errorCode: res.errorCode };
    }
    if (
      res.appliedImmediately &&
      this.status === 'playing' &&
      !this.engine.handInProgress &&
      !this.isPaused &&
      this.nextHandAt === null
    ) {
      this.startHandInternal();
    }
    this.broadcast();
    return { ok: true };
  }

  handleTogglePause(playerId: string): RoomActionResult {
    if (this.status === 'ended') {
      return { ok: false, errorCode: 'ERR_ROOM_ENDED' };
    }
    if (playerId !== this.hostPlayerId) {
      return { ok: false, errorCode: 'ERR_HOST_ONLY' };
    }
    this.isPaused = !this.isPaused;
    if (this.isPaused) {
      this.clearNextHandTimer();
      this.nextHandAt = null;
    } else if (this.status === 'playing' && !this.engine.handInProgress) {
      // Resume immediately if we were waiting between hands
      this.startHandInternal();
    }
    this.broadcast();
    return { ok: true };
  }

  handleNextHandNow(playerId: string): RoomActionResult {
    if (this.status === 'ended') {
      return { ok: false, errorCode: 'ERR_ROOM_ENDED' };
    }
    if (playerId !== this.hostPlayerId) {
      return { ok: false, errorCode: 'ERR_HOST_ONLY' };
    }
    if (this.status !== 'playing' || this.engine.handInProgress || this.isPaused) {
      return { ok: false, errorCode: 'ERR_NO_ACTIVE_HAND' };
    }
    this.startHandInternal();
    this.broadcast();
    return { ok: true };
  }

  handleSitIn(playerId: string): RoomActionResult {
    if (this.status === 'ended') {
      return { ok: false, errorCode: 'ERR_ROOM_ENDED' };
    }
    const p = this.engine.getPlayerById(playerId);
    if (!p) return { ok: false, errorCode: 'ERR_PLAYER_NOT_FOUND' };
    p.isSittingOut = false;
    if (p.stack === 0 && this.engine.config.allowTopUp !== false) {
      // Allow busted human to top up immediately when sitting back in
      this.engine.requestTopUp(playerId);
    }
    if (
      this.status === 'playing' &&
      !this.engine.handInProgress &&
      !this.isPaused &&
      this.nextHandAt === null
    ) {
      this.startHandInternal();
    }
    this.broadcast();
    return { ok: true };
  }

  handleDisconnect(socketId: string): void {
    const session = Array.from(this.sessions.values()).find((s) => s.socketId === socketId);
    if (!session) return;

    session.socketId = null;
    const player = this.engine.getPlayerById(session.playerId);
    if (!player) return;

    player.isConnected = false;
    const isMultiplayer = this.engine.config.humanCount > 1;
    if (!isMultiplayer) {
      // Solo mode: keep seat intact silently for refresh reconnect
      this.broadcast();
      return;
    }

    player.disconnectDeadline = Date.now() + this.timing.reconnectGraceMs;
    this.engine.pushHistory({
      id: randomUUID(),
      handNumber: this.engine.handNumber,
      timestamp: Date.now(),
      kind: 'player_status',
      playerId: player.id,
      playerName: player.name,
      status: 'disconnected',
    });

    if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
    session.disconnectTimer = setTimeout(() => {
      void this.withLock(() => {
        if (this.destroyed) return;
        const p = this.engine.getPlayerById(session.playerId);
        if (!p || p.isConnected) return;

        p.isSittingOut = true;
        p.disconnectDeadline = null;
        this.engine.pushHistory({
          id: randomUUID(),
          handNumber: this.engine.handNumber,
          timestamp: Date.now(),
          kind: 'player_status',
          playerId: p.id,
          playerName: p.name,
          status: 'sat_out',
        });

        // If it is currently this disconnected player's turn, auto-check or auto-fold immediately
        if (this.engine.handInProgress && this.engine.actingSeat === p.seatIndex) {
          this.forceTimeoutAction(p.id);
        } else {
          this.broadcast();
        }
      });
    }, this.timing.reconnectGraceMs);

    this.broadcast();
  }

  handleReconnect(sessionToken: string, socketId: string | null): {
    ok: boolean;
    playerId?: string;
    errorCode?: string;
  } {
    const playerId = this.tokenToPlayerId.get(sessionToken);
    if (!playerId) return { ok: false, errorCode: 'ERR_INVALID_SESSION' };

    const session = this.sessions.get(playerId);
    const player = this.engine.getPlayerById(playerId);
    if (!session || !player) return { ok: false, errorCode: 'ERR_PLAYER_NOT_FOUND' };

    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }

    session.socketId = socketId;
    const wasDisconnected = !player.isConnected;
    player.isConnected = true;
    player.disconnectDeadline = null;

    if (wasDisconnected && this.engine.config.humanCount > 1) {
      this.engine.pushHistory({
        id: randomUUID(),
        handNumber: this.engine.handNumber,
        timestamp: Date.now(),
        kind: 'player_status',
        playerId: player.id,
        playerName: player.name,
        status: 'reconnected',
      });
    }

    this.broadcast();
    return { ok: true, playerId };
  }

  /**
   * STRICT ANTI-CHEAT PER-RECIPIENT VIEW SANITIZATION.
   * Before showdown, unshown opponent holeCards are guaranteed to be `null` on the wire.
   */
  getSanitizedStateFor(viewerPlayerId: string): SanitizedRoomState {
    const players: SanitizedPlayerState[] = this.engine.players.map((p) => {
      const canRevealCards = p.id === viewerPlayerId || p.shownAtShowdown;
      return {
        id: p.id,
        seatIndex: p.seatIndex,
        name: p.name,
        isBot: p.isBot,
        isHost: p.isHost,
        stack: p.stack,
        streetBet: p.streetBet,
        totalCommitted: p.totalCommitted,
        position: p.position,
        hasFolded: p.hasFolded,
        isAllIn: p.isAllIn,
        isSittingOut: p.isSittingOut,
        isConnected: p.isConnected,
        disconnectDeadline: p.disconnectDeadline,
        pendingTopUp: p.pendingTopUp,
        hasCards: p.holeCards !== null && !p.hasFolded,
        holeCards: canRevealCards ? p.holeCards : null,
        lastAction: p.lastAction,
        showdownHandCategory: p.shownAtShowdown ? p.showdownHandCategory : null,
      };
    });

    const viewerLegalActions = this.engine.getLegalActions(viewerPlayerId);
    const networkEndpoints = this.getNetworkEndpoints();

    return {
      roomCode: this.roomCode,
      status: this.status,
      config: this.engine.config,
      smallBlind: this.engine.smallBlind,
      startingStack: this.engine.startingStack,
      hostPlayerId: this.hostPlayerId,
      handNumber: this.engine.handNumber,
      street: this.engine.street,
      communityCards: [...this.engine.communityCards],
      pots: this.engine.pots.map((pot) => ({
        ...pot,
        eligiblePlayerIds: [...pot.eligiblePlayerIds],
      })),
      totalPot: this.engine.getTotalPot(),
      currentBet: this.engine.currentBet,
      minRaiseIncrement: this.engine.minRaiseIncrement,
      streetRaiseCount: this.engine.streetRaiseCount,
      maxRaisesPerStreet: MAX_RAISES_PER_STREET,
      buttonSeat: this.engine.buttonSeat,
      sbSeat: this.engine.sbSeat,
      bbSeat: this.engine.bbSeat,
      actingSeat: this.engine.actingSeat,
      turnDeadline: this.turnDeadline,
      isPaused: this.isPaused,
      nextHandAt: this.nextHandAt,
      roomExpiresAt: this.roomExpiresAt,
      bustedPlayerNames: [...this.bustedPlayerNames],
      lastPayouts: this.engine.lastPayouts,
      players,
      handHistory: this.engine.handHistory,
      viewerPlayerId,
      viewerLegalActions,
      lanUrls: networkEndpoints.map((ep) => ep.url),
      networkEndpoints,
      reviewableHands: buildReviewableHandsForViewer(this.engine.archivedHands, viewerPlayerId),
    };
  }

  /**
   * Analyzes a completed hand's postflop heads-up decision spot off-lock via the Wasm Worker Pool.
   * Strictly rejects live in-progress hands and never reveals unshown opponent hole cards.
   */
  async analyzeCompletedSpot(
    viewerPlayerId: string,
    handNumber: number,
    seq: number,
  ): Promise<AnalyzeSpotResult> {
    if (this.destroyed) {
      return { ok: false, errorCode: 'ERR_ROOM_NOT_FOUND' };
    }
    const archived = this.engine.archivedHands.find((h) => h.handNumber === handNumber);
    if (!archived) {
      return {
        ok: false,
        errorCode: 'ERR_HAND_NOT_COMPLETED',
        errorMessage: 'Only completed hands can be analyzed in GTO Coach.',
      };
    }

    const res = await analyzeArchivedSpotAsync(archived, seq, viewerPlayerId);
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage,
      };
    }
    return {
      ok: true,
      analysis: res.analysis,
    };
  }

  refreshNetworkEndpoints(): void {
    this.lastActiveAt = Date.now();
    this.broadcast();
  }

  hasConnectedHumans(): boolean {
    return Array.from(this.sessions.values()).some((s) => s.socketId !== null);
  }

  destroy(): void {
    this.destroyed = true;
    this.clearBotTimer();
    this.clearTurnTimer();
    this.clearNextHandTimer();
    this.clearMatchEndTimer();
    for (const s of this.sessions.values()) {
      if (s.disconnectTimer) clearTimeout(s.disconnectTimer);
    }
  }

  private seatPlayersForStart(): void {
    const humans = this.engine.players.filter((p) => !p.isBot);
    // Randomize human seat distribution unless it is a full all-human game
    if (humans.length < this.engine.config.tableSize) {
      this.randomizeHumanSeats();
    }
    this.fillRemainingSeatsWithBots();
  }

  private randomizeHumanSeats(): void {
    const humans = this.engine.players.filter((p) => !p.isBot);
    const seats = Array.from({ length: this.engine.config.tableSize }, (_, i) => i);
    for (let i = seats.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [seats[i], seats[j]] = [seats[j], seats[i]];
    }
    humans.forEach((h, idx) => {
      h.seatIndex = seats[idx];
    });
    this.engine.players.sort((a, b) => a.seatIndex - b.seatIndex);
  }

  private fillRemainingSeatsWithBots(): void {
    const occupied = new Set(this.engine.players.map((p) => p.seatIndex));
    let botIdx = 0;
    for (let seat = 0; seat < this.engine.config.tableSize; seat++) {
      if (occupied.has(seat)) continue;
      const botName = BOT_DISPLAY_NAMES[botIdx % BOT_DISPLAY_NAMES.length];
      botIdx++;
      this.engine.addPlayer({
        id: `bot-${this.roomCode}-${seat}`,
        seatIndex: seat,
        name: botName,
        isBot: true,
        isHost: false,
      });
    }
  }

  private findFirstOpenSeat(): number {
    const occupied = new Set(this.engine.players.map((p) => p.seatIndex));
    for (let seat = 0; seat < this.engine.config.tableSize; seat++) {
      if (!occupied.has(seat)) return seat;
    }
    return -1;
  }

  private startHandInternal(): void {
    this.clearNextHandTimer();
    this.nextHandAt = null;
    this.clearTurnTimer();
    this.clearBotTimer();

    const startRes = this.engine.startNewHand();
    if (!startRes.ok) {
      // Not enough eligible players (e.g., human busted and hasn't topped up yet while bots wait)
      return;
    }

    if (!this.engine.handInProgress) {
      this.onHandCompleted();
    } else {
      this.scheduleNextActor();
    }
  }

  private scheduleNextActor(): void {
    this.clearBotTimer();
    this.clearTurnTimer();

    if (!this.engine.handInProgress || this.engine.actingSeat === null) return;
    const actor = this.engine.getPlayerBySeat(this.engine.actingSeat);
    if (!actor) return;

    if (actor.isBot) {
      const span = Math.max(0, this.timing.botMaxDelayMs - this.timing.botMinDelayMs);
      const delay = this.timing.botMinDelayMs + (span > 0 ? randomInt(0, span + 1) : 0);
      const expectedHand = this.engine.handNumber;
      const expectedSeat = actor.seatIndex;
      const actorId = actor.id;

      this.botTimer = setTimeout(() => {
        void this.executeBotTurnAsync(actorId, expectedHand, expectedSeat);
      }, delay);
      return;
    }

    // Human turn
    // If human is already marked sitting out (grace expired), immediately auto-check/fold
    if (actor.isSittingOut) {
      this.forceTimeoutAction(actor.id);
      return;
    }

    const timerSec = this.engine.config.turnTimerSeconds;
    if (timerSec > 0) {
      const expectedHand = this.engine.handNumber;
      const expectedSeat = actor.seatIndex;
      this.turnDeadline = Date.now() + timerSec * 1000;
      this.turnTimer = setTimeout(() => {
        void this.withLock(() => {
          if (this.destroyed) return;
          if (
            !this.engine.handInProgress ||
            this.engine.handNumber !== expectedHand ||
            this.engine.actingSeat !== expectedSeat
          ) {
            return;
          }
          this.forceTimeoutAction(actor.id);
        });
      }, timerSec * 1000);
    }
  }

  private async executeBotTurnAsync(
    actorId: string,
    expectedHand: number,
    expectedSeat: number,
  ): Promise<void> {
    // Phase 1 (lock-held, < 1ms): fast-path preflop/multiway OR extract immutable async subgame job
    const pendingAsync = await this.withLock(() => {
      if (this.destroyed || this.status !== 'playing') return null;
      if (
        !this.engine.handInProgress ||
        this.engine.handNumber !== expectedHand ||
        this.engine.actingSeat !== expectedSeat
      ) {
        return null;
      }

      const prepared = prepareBotTurn(this.engine, actorId);
      if (prepared.kind === 'immediate') {
        this.applyValidatedBotAction(actorId, prepared.report.action);
        return null;
      }
      return prepared;
    });

    if (!pendingAsync) return;

    // Phase 2 (lock RELEASED): run deep Wasm SIMD PCFR+ in Worker Pool without blocking WebSocket / room actions
    let solvedResult: Awaited<ReturnType<typeof solveSubgameAsync>> | null = null;
    try {
      solvedResult = await solveSubgameAsync(pendingAsync.job.solverParams);
    } catch {
      solvedResult = null;
    }

    // Phase 3 (lock-held, < 1ms): re-verify turn identity, record Nash range feedback, and commit action
    await this.withLock(() => {
      if (this.destroyed || this.status !== 'playing') return;
      if (
        !this.engine.handInProgress ||
        this.engine.handNumber !== expectedHand ||
        this.engine.actingSeat !== expectedSeat
      ) {
        return;
      }

      const report = solvedResult
        ? finalizePreparedSubgameTurn(
            this.engine,
            pendingAsync.job,
            solvedResult,
            pendingAsync.startMs,
          )
        : chooseBotAction(this.engine, actorId);

      this.applyValidatedBotAction(actorId, report.action);
    });
  }

  private applyValidatedBotAction(actorId: string, action: PlayerActionRequest): void {
    const res = this.engine.applyAction(actorId, action);
    if (!res.ok) {
      const legal = this.engine.getLegalActions(actorId);
      this.engine.applyAction(actorId, {
        type: legal?.canCheck ? 'check' : 'fold',
      });
    }
    if (!this.engine.handInProgress) {
      this.onHandCompleted();
    } else {
      this.scheduleNextActor();
    }
    this.broadcast();
  }

  private forceTimeoutAction(playerId: string): void {
    const p = this.engine.getPlayerById(playerId);
    const legal = this.engine.getLegalActions(playerId);
    if (!p || !legal) return;

    const autoType = legal.canCheck ? 'check' : 'fold';
    this.engine.pushHistory({
      id: randomUUID(),
      handNumber: this.engine.handNumber,
      timestamp: Date.now(),
      kind: 'player_status',
      playerId: p.id,
      playerName: p.name,
      status: autoType === 'check' ? 'timeout_check' : 'timeout_fold',
    });

    const res = this.engine.applyAction(playerId, { type: autoType });
    this.clearTurnTimer();
    if (res.handCompleted || !this.engine.handInProgress) {
      this.onHandCompleted();
    } else {
      this.scheduleNextActor();
    }
    this.broadcast();
  }

  private onHandCompleted(): void {
    if (
      this.engine.config.allowTopUp === false &&
      this.engine.players.some((p) => p.stack <= 0)
    ) {
      this.startMatchEndReview();
      return;
    }
    this.scheduleNextHand();
  }

  private startMatchEndReview(): void {
    this.clearNextHandTimer();
    this.clearTurnTimer();
    this.clearBotTimer();
    this.clearMatchEndTimer();

    this.status = 'ended';
    this.isPaused = false;
    this.nextHandAt = null;
    this.bustedPlayerNames = this.engine.players
      .filter((p) => p.stack <= 0)
      .map((p) => p.name);

    const delay = this.timing.matchEndReviewDelayMs ?? MATCH_END_REVIEW_DELAY_MS;
    this.roomExpiresAt = Date.now() + delay;

    this.engine.pushHistory({
      id: randomUUID(),
      handNumber: this.engine.handNumber,
      timestamp: Date.now(),
      kind: 'match_end',
      bustedNames: [...this.bustedPlayerNames],
      reviewSeconds: Math.max(1, Math.round(delay / 1000)),
    });

    this.matchEndTimer = setTimeout(() => {
      void this.withLock(() => {
        if (this.destroyed) return;
        this.onRoomExpired?.(this);
      });
    }, delay);
  }

  private scheduleNextHand(): void {
    this.clearNextHandTimer();
    this.clearTurnTimer();
    this.clearBotTimer();

    if (this.isPaused) {
      this.nextHandAt = null;
      return;
    }

    const allFiveRevealed = this.engine.communityCards.length >= 5;
    const anyShown = this.engine.players.some((p) => p.shownAtShowdown);
    const delay = allFiveRevealed
      ? (this.timing.riverReviewDelayMs ?? RIVER_REVIEW_DELAY_MS)
      : anyShown
        ? this.timing.showdownDelayMs
        : this.timing.foldWinDelayMs;
    this.nextHandAt = Date.now() + delay;

    this.nextHandTimer = setTimeout(() => {
      void this.withLock(() => {
        if (this.destroyed || this.isPaused || this.status !== 'playing') return;
        this.startHandInternal();
        this.broadcast();
      });
    }, delay);
  }

  private broadcast(): void {
    if (!this.destroyed) {
      this.lastActiveAt = Date.now();
      this.onStateChanged(this);
    }
  }

  private clearBotTimer(): void {
    if (this.botTimer) {
      clearTimeout(this.botTimer);
      this.botTimer = null;
    }
  }

  private clearTurnTimer(): void {
    this.turnDeadline = null;
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
  }

  private clearNextHandTimer(): void {
    if (this.nextHandTimer) {
      clearTimeout(this.nextHandTimer);
      this.nextHandTimer = null;
    }
  }

  private clearMatchEndTimer(): void {
    if (this.matchEndTimer) {
      clearTimeout(this.matchEndTimer);
      this.matchEndTimer = null;
    }
  }
}

export class RoomManager {
  private rooms = new Map<string, GameRoom>();
  private socketMembership = new Map<string, { roomCode: string; playerId: string }>();
  private getNetworkEndpoints: NetworkEndpointsProvider;
  private onStateChanged: RoomStateBroadcaster;
  private onRoomExpired?: (room: GameRoom) => void;
  private timing: RoomTimingOptions;

  constructor(
    lanUrlsOrProvider: string[] | NetworkEndpointsProvider,
    onStateChanged: RoomStateBroadcaster,
    timing: RoomTimingOptions = DEFAULT_TIMING,
    onRoomExpired?: (room: GameRoom) => void,
  ) {
    this.getNetworkEndpoints = normalizeEndpointsProvider(lanUrlsOrProvider);
    this.onStateChanged = onStateChanged;
    this.timing = timing;
    this.onRoomExpired = onRoomExpired;
  }

  createRoom(
    nickname: string,
    rawConfig: Partial<RoomConfig>,
    socketId: string | null,
  ): RoomActionResult & { room?: GameRoom } {
    const validation = validateRoomConfig(rawConfig);
    if (!validation.valid || !validation.config) {
      return { ok: false, errorCode: validation.errorCode ?? 'ERR_INVALID_CONFIG' };
    }

    const roomCode = this.generateUniqueRoomCode();
    const room = new GameRoom(
      roomCode,
      validation.config,
      this.getNetworkEndpoints,
      this.onStateChanged,
      this.timing,
      (expiredRoom) => this.expireRoom(expiredRoom),
    );

    const { playerId, sessionToken } = room.addHumanPlayer(nickname, socketId, true);
    this.rooms.set(roomCode, room);
    if (socketId) {
      this.socketMembership.set(socketId, { roomCode, playerId });
    }

    // 1-human solo mode starts immediately upon room creation
    if (validation.config.humanCount === 1) {
      room.startSoloImmediately();
    } else {
      this.onStateChanged(room);
    }

    return {
      ok: true,
      roomCode,
      playerId,
      sessionToken,
      room,
    };
  }

  joinRoom(
    roomCodeRaw: string,
    nickname: string,
    socketId: string | null,
    sessionToken?: string,
  ): RoomActionResult & { room?: GameRoom } {
    const roomCode = (roomCodeRaw || '').trim().toUpperCase();
    const room = this.rooms.get(roomCode);
    if (!room) {
      return { ok: false, errorCode: 'ERR_ROOM_NOT_FOUND' };
    }

    if (sessionToken) {
      const recon = room.handleReconnect(sessionToken, socketId);
      if (recon.ok && recon.playerId) {
        if (socketId) {
          this.socketMembership.set(socketId, { roomCode, playerId: recon.playerId });
        }
        return {
          ok: true,
          roomCode,
          playerId: recon.playerId,
          sessionToken,
          room,
        };
      }
    }

    try {
      const { playerId, sessionToken: newToken } = room.addHumanPlayer(nickname, socketId, false);
      if (socketId) {
        this.socketMembership.set(socketId, { roomCode, playerId });
      }
      this.onStateChanged(room);
      return {
        ok: true,
        roomCode,
        playerId,
        sessionToken: newToken,
        room,
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: err instanceof Error ? err.message : 'ERR_JOIN_FAILED',
      };
    }
  }

  reconnect(
    roomCodeRaw: string,
    sessionToken: string,
    socketId: string | null,
  ): RoomActionResult & { room?: GameRoom } {
    const roomCode = (roomCodeRaw || '').trim().toUpperCase();
    const room = this.rooms.get(roomCode);
    if (!room) {
      return { ok: false, errorCode: 'ERR_ROOM_NOT_FOUND' };
    }
    const res = room.handleReconnect(sessionToken, socketId);
    if (!res.ok || !res.playerId) {
      return { ok: false, errorCode: res.errorCode ?? 'ERR_INVALID_SESSION' };
    }
    if (socketId) {
      this.socketMembership.set(socketId, { roomCode, playerId: res.playerId });
    }
    return {
      ok: true,
      roomCode,
      playerId: res.playerId,
      sessionToken,
      room,
    };
  }

  getMembership(socketId: string): { room: GameRoom; playerId: string } | null {
    const m = this.socketMembership.get(socketId);
    if (!m) return null;
    const room = this.rooms.get(m.roomCode);
    if (!room) return null;
    return { room, playerId: m.playerId };
  }

  getRoom(roomCode: string): GameRoom | undefined {
    return this.rooms.get(roomCode.trim().toUpperCase());
  }

  handleSocketDisconnect(socketId: string): Promise<void> {
    const membership = this.getMembership(socketId);
    if (!membership) return Promise.resolve();
    this.socketMembership.delete(socketId);
    return membership.room.withLock(() => {
      membership.room.handleDisconnect(socketId);
    });
  }

  handleLeave(socketId: string): void {
    const membership = this.getMembership(socketId);
    if (!membership) return;
    this.socketMembership.delete(socketId);
    void membership.room.withLock(() => {
      membership.room.handleDisconnect(socketId);
      // Clean up solo rooms when the lone human explicitly leaves
      if (membership.room.engine.config.humanCount === 1) {
        membership.room.destroy();
        this.rooms.delete(membership.room.roomCode);
      }
    });
  }

  pruneIdleRooms(maxIdleMs = 30 * 60 * 1000, now = Date.now()): number {
    let removed = 0;
    for (const [code, room] of this.rooms.entries()) {
      if (!room.hasConnectedHumans() && now - room.lastActiveAt >= maxIdleMs) {
        room.destroy();
        this.rooms.delete(code);
        removed++;
      }
    }
    return removed;
  }

  destroyAll(): void {
    for (const r of this.rooms.values()) {
      r.destroy();
    }
    this.rooms.clear();
    this.socketMembership.clear();
  }

  private expireRoom(room: GameRoom): void {
    if (!this.rooms.has(room.roomCode)) return;
    try {
      this.onRoomExpired?.(room);
    } finally {
      for (const [sockId, membership] of this.socketMembership.entries()) {
        if (membership.roomCode === room.roomCode) {
          this.socketMembership.delete(sockId);
        }
      }
      room.destroy();
      this.rooms.delete(room.roomCode);
    }
  }

  private generateUniqueRoomCode(): string {
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += ROOM_CODE_ALPHABET[randomInt(0, ROOM_CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return randomBytes(3).toString('hex').toUpperCase();
  }
}
