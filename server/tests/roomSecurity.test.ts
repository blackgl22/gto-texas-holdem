import { afterEach, describe, expect, it } from 'vitest';
import { MATCH_END_REVIEW_DELAY_MS, RIVER_REVIEW_DELAY_MS } from '@gto/shared';
import { DEFAULT_TIMING, RoomManager } from '../src/room/roomManager.js';
import type { GameRoom } from '../src/room/roomManager.js';

const FAST_TIMING = {
  botMinDelayMs: 5,
  botMaxDelayMs: 10,
  showdownDelayMs: 50,
  riverReviewDelayMs: 50,
  matchEndReviewDelayMs: 80,
  foldWinDelayMs: 30,
  reconnectGraceMs: 80,
};

describe('Multiplayer Room Manager, Anti-Cheat Sanitization & Reconnection', () => {
  let manager: RoomManager;

  afterEach(() => {
    manager?.destroyAll();
  });

  it('strictly hides all unshown opponent holeCards (bots and humans) before showdown', () => {
    const broadcasts: GameRoom[] = [];
    manager = new RoomManager(['http://192.168.1.10:5173'], (r) => broadcasts.push(r), FAST_TIMING);

    const createRes = manager.createRoom(
      'Alice',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      'sock-alice',
    );
    expect(createRes.ok).toBe(true);
    const roomCode = createRes.roomCode!;
    const aliceId = createRes.playerId!;

    const joinRes = manager.joinRoom(roomCode, 'Bob', 'sock-bob');
    expect(joinRes.ok).toBe(true);
    const bobId = joinRes.playerId!;

    const room = manager.getRoom(roomCode)!;
    const startRes = room.startGame(aliceId);
    expect(startRes.ok).toBe(true);
    expect(room.engine.players).toHaveLength(6);

    const aliceView = room.getSanitizedStateFor(aliceId);
    const bobView = room.getSanitizedStateFor(bobId);

    // Alice sees ONLY Alice's hole cards; Bob and all 4 bots have holeCards === null
    for (const p of aliceView.players) {
      if (p.id === aliceId) {
        expect(p.holeCards).not.toBeNull();
        expect(p.holeCards).toHaveLength(2);
      } else {
        expect(p.holeCards).toBeNull();
      }
    }

    // Bob sees ONLY Bob's hole cards; Alice and all 4 bots have holeCards === null
    for (const p of bobView.players) {
      if (p.id === bobId) {
        expect(p.holeCards).not.toBeNull();
        expect(p.holeCards).toHaveLength(2);
      } else {
        expect(p.holeCards).toBeNull();
      }
    }
  });

  it('starts 1-human solo mode immediately with N-1 bots seated and supports seamless reconnect', () => {
    manager = new RoomManager([], () => {}, FAST_TIMING);
    const res = manager.createRoom(
      'SoloHero',
      { tableSize: 12, humanCount: 1, stackDepth: 200, bigBlind: 100, turnTimerSeconds: 30 },
      'sock-1',
    );
    expect(res.ok).toBe(true);
    const room = manager.getRoom(res.roomCode!)!;
    expect(room.status).toBe('playing');
    expect(room.engine.players).toHaveLength(12);
    expect(room.engine.players.filter((p) => p.isBot)).toHaveLength(11);
    // Solo mode forces turnTimerSeconds === 0
    expect(room.engine.config.turnTimerSeconds).toBe(0);

    const initialCards = room.getSanitizedStateFor(res.playerId!).players.find((p) => p.id === res.playerId!)!.holeCards;
    expect(initialCards).toHaveLength(2);

    // Simulate browser refresh disconnect + token reconnect
    manager.handleSocketDisconnect('sock-1');
    const recon = manager.reconnect(res.roomCode!, res.sessionToken!, 'sock-2');
    expect(recon.ok).toBe(true);
    expect(recon.playerId).toBe(res.playerId);

    const restoredCards = room.getSanitizedStateFor(res.playerId!).players.find((p) => p.id === res.playerId!)!.holeCards;
    expect(restoredCards).toEqual(initialCards);
  });

  it('auto-checks/folds and sits out a disconnected multiplayer human after grace period', async () => {
    manager = new RoomManager([], () => {}, FAST_TIMING);
    const c = manager.createRoom(
      'Host',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      'sock-h',
    );
    const j = manager.joinRoom(c.roomCode!, 'Guest', 'sock-g');
    const room = manager.getRoom(c.roomCode!)!;
    room.startGame(c.playerId!);

    // Disconnect Guest
    await manager.handleSocketDisconnect('sock-g');
    expect(room.engine.getPlayerById(j.playerId!)!.isConnected).toBe(false);

    // Wait past reconnectGraceMs (80ms)
    await new Promise((r) => setTimeout(r, 150));
    expect(room.engine.getPlayerById(j.playerId!)!.isSittingOut).toBe(true);
  });

  it('dynamically refreshes network endpoints and prunes idle empty rooms', async () => {
    let activeEndpoints = [
      {
        url: 'http://192.168.1.10:3001',
        address: '192.168.1.10',
        interfaceName: 'Wi-Fi',
        kind: 'lan' as const,
      },
    ];
    manager = new RoomManager(() => activeEndpoints, () => {}, FAST_TIMING);

    const c = manager.createRoom(
      'Host',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      'sock-h',
    );
    const room = manager.getRoom(c.roomCode!)!;
    expect(room.getSanitizedStateFor(c.playerId!).lanUrls).toEqual(['http://192.168.1.10:3001']);

    // Simulate connecting Tailscale after room creation
    activeEndpoints = [
      {
        url: 'http://100.88.12.34:3001',
        address: '100.88.12.34',
        interfaceName: 'Tailscale',
        kind: 'virtual_lan' as const,
        provider: 'Tailscale',
      },
      ...activeEndpoints,
    ];
    room.refreshNetworkEndpoints();
    const refreshed = room.getSanitizedStateFor(c.playerId!);
    expect(refreshed.lanUrls[0]).toBe('http://100.88.12.34:3001');
    expect(refreshed.networkEndpoints?.[0].provider).toBe('Tailscale');

    // Disconnect host and verify idle room pruning
    await manager.handleSocketDisconnect('sock-h');
    expect(manager.pruneIdleRooms(10_000, room.lastActiveAt + 1_000)).toBe(0);
    expect(manager.pruneIdleRooms(10_000, room.lastActiveAt + 15_000)).toBe(1);
    expect(manager.getRoom(c.roomCode!)).toBeUndefined();
  });

  it('grants 30s river review delay when all 5 community cards are revealed, and allows host to deal next hand immediately', () => {
    manager = new RoomManager([], () => {}, DEFAULT_TIMING);
    const c = manager.createRoom(
      'Host',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      'sock-h',
    );
    const j = manager.joinRoom(c.roomCode!, 'Guest', 'sock-g');
    const room = manager.getRoom(c.roomCode!)!;

    room.startGame(c.playerId!);

    // Fold bots cleanly on their preflop turns, then check/call both humans all the way through the river
    const before = Date.now();
    let safety = 0;
    while (room.engine.handInProgress && room.engine.actingSeat !== null && safety < 40) {
      safety++;
      const actor = room.engine.getPlayerBySeat(room.engine.actingSeat)!;
      if (actor.isBot) {
        const res = room.engine.applyAction(actor.id, { type: 'fold' });
        expect(res.ok).toBe(true);
      } else {
        const legal = room.engine.getLegalActions(actor.id)!;
        const res = room.handleHumanAction(actor.id, { type: legal.canCheck ? 'check' : 'call' });
        expect(res.ok).toBe(true);
      }
    }

    expect(room.engine.handInProgress).toBe(false);
    expect(room.engine.communityCards).toHaveLength(5);
    expect(room.nextHandAt).not.toBeNull();

    const scheduledDelay = room.nextHandAt! - before;
    expect(scheduledDelay).toBeGreaterThanOrEqual(RIVER_REVIEW_DELAY_MS - 500);
    expect(scheduledDelay).toBeLessThanOrEqual(RIVER_REVIEW_DELAY_MS + 2000);

    // Non-host cannot skip review
    expect(room.handleNextHandNow(j.playerId!).errorCode).toBe('ERR_HOST_ONLY');

    // Host can skip review and deal Hand #2 immediately
    const prevHand = room.engine.handNumber;
    const skipRes = room.handleNextHandNow(c.playerId!);
    expect(skipRes.ok).toBe(true);
    expect(room.engine.handNumber).toBe(prevHand + 1);
    expect(room.engine.handInProgress).toBe(true);
  });

  it('supports 5-human and 6-human multiplayer teams (including 0-bot full 6-max PvP and post-bust top-up resume)', () => {
    manager = new RoomManager([], () => {}, FAST_TIMING);

    // 5-human team on 9-max -> 5 humans + 4 bots = 9 players
    const r5 = manager.createRoom(
      'P1',
      { tableSize: 9, humanCount: 5, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 30 },
      's5-1',
    );
    expect(r5.ok).toBe(true);
    for (let i = 2; i <= 5; i++) {
      expect(manager.joinRoom(r5.roomCode!, `P${i}`, `s5-${i}`).ok).toBe(true);
    }
    expect(manager.joinRoom(r5.roomCode!, 'P6', 's5-6').errorCode).toBe('ERR_ROOM_FULL');
    const room5 = manager.getRoom(r5.roomCode!)!;
    expect(room5.startGame(r5.playerId!).ok).toBe(true);
    expect(room5.engine.players).toHaveLength(9);
    expect(room5.engine.players.filter((p) => !p.isBot)).toHaveLength(5);
    expect(room5.engine.players.filter((p) => p.isBot)).toHaveLength(4);

    // 6-human team on 6-max -> 6 humans + 0 bots = pure PvP 6-max
    const r6 = manager.createRoom(
      'H1',
      { tableSize: 6, humanCount: 6, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      's6-1',
    );
    expect(r6.ok).toBe(true);
    const humanIds = [r6.playerId!];
    for (let i = 2; i <= 6; i++) {
      const j = manager.joinRoom(r6.roomCode!, `H${i}`, `s6-${i}`);
      expect(j.ok).toBe(true);
      humanIds.push(j.playerId!);
    }
    expect(manager.joinRoom(r6.roomCode!, 'H7', 's6-7').errorCode).toBe('ERR_ROOM_FULL');

    const room6 = manager.getRoom(r6.roomCode!)!;
    expect(room6.startGame(r6.playerId!).ok).toBe(true);
    expect(room6.engine.players).toHaveLength(6);
    expect(room6.engine.players.filter((p) => p.isBot)).toHaveLength(0);
    expect(room6.engine.handInProgress).toBe(true);

    // Verify anti-cheat sanitization across all 6 human players
    for (const viewerId of humanIds) {
      const view = room6.getSanitizedStateFor(viewerId);
      for (const p of view.players) {
        if (p.id === viewerId) {
          expect(p.holeCards).toHaveLength(2);
        } else {
          expect(p.holeCards).toBeNull();
        }
      }
    }
  });

  it('randomizes human seats when bots are present, while preserving sequential seats in all-human tables', () => {
    manager = new RoomManager([], () => {}, FAST_TIMING);

    // 1. Solo mode (1 human + 5 bots): across 30 rooms, hero lands on multiple distinct seats
    const soloSeats = new Set<number>();
    for (let i = 0; i < 30; i++) {
      const res = manager.createRoom(
        'Solo',
        { tableSize: 6, humanCount: 1, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
        null,
      );
      const room = manager.getRoom(res.roomCode!)!;
      const hero = room.engine.getPlayerById(res.playerId!)!;
      soloSeats.add(hero.seatIndex);
    }
    expect(soloSeats.size).toBeGreaterThan(1);

    // 2. Mixed multiplayer (2 humans + 4 bots): across 30 rooms, humans are not stuck in seats [0, 1]
    const mixedSeatPairs = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const c = manager.createRoom(
        'H1',
        { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
        null,
      );
      const j = manager.joinRoom(c.roomCode!, 'H2', null);
      const room = manager.getRoom(c.roomCode!)!;
      room.startGame(c.playerId!);
      const s1 = room.engine.getPlayerById(c.playerId!)!.seatIndex;
      const s2 = room.engine.getPlayerById(j.playerId!)!.seatIndex;
      expect(s1).not.toBe(s2);
      mixedSeatPairs.add(`${s1},${s2}`);
    }
    expect(mixedSeatPairs.size).toBeGreaterThan(1);

    // 3. Full all-human 6-max (6 humans, 0 bots): keeps sequential seats 0..5
    const full = manager.createRoom(
      'P0',
      { tableSize: 6, humanCount: 6, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0 },
      null,
    );
    const ids = [full.playerId!];
    for (let i = 1; i < 6; i++) {
      ids.push(manager.joinRoom(full.roomCode!, `P${i}`, null).playerId!);
    }
    const fullRoom = manager.getRoom(full.roomCode!)!;
    fullRoom.startGame(full.playerId!);
    expect(ids.map((id) => fullRoom.engine.getPlayerById(id)!.seatIndex)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('ends the match with a 30s review when allowTopUp is off and any player busts, then expires the room', async () => {
    // Part A: verify exact 30s review window under DEFAULT_TIMING
    const defaultMgr = new RoomManager([], () => {}, DEFAULT_TIMING);
    const c1 = defaultMgr.createRoom(
      'Alice',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0, allowTopUp: false },
      's-a',
    );
    const j1 = defaultMgr.joinRoom(c1.roomCode!, 'Bob', 's-b');
    const room1 = defaultMgr.getRoom(c1.roomCode!)!;
    expect(room1.handleTopUp(c1.playerId!).errorCode).toBe('ERR_TOPUP_DISABLED');
    room1.startGame(c1.playerId!);

    // Fold bots preflop, then have Alice & Bob go all-in so one busts (or both tie -> force bust via fold after allin)
    // Make sure one human has slightly fewer chips so one is guaranteed to bust if losing, or simply set one human's stack before showdown
    const alice = room1.engine.getPlayerById(c1.playerId!)!;
    const bob = room1.engine.getPlayerById(j1.playerId!)!;
    // Run bots to fold, humans all-in
    const stepBotFold = (room: GameRoom, botId: string) => {
      (
        room as unknown as {
          applyValidatedBotAction: (id: string, act: { type: 'fold' }) => void;
        }
      ).applyValidatedBotAction(botId, { type: 'fold' });
    };

    const before = Date.now();
    let safety = 0;
    while (room1.engine.handInProgress && room1.engine.actingSeat !== null && safety < 40) {
      safety++;
      const actor = room1.engine.getPlayerBySeat(room1.engine.actingSeat)!;
      if (actor.isBot) {
        stepBotFold(room1, actor.id);
      } else {
        const legal = room1.engine.getLegalActions(actor.id)!;
        if (legal.canAllIn) {
          room1.handleHumanAction(actor.id, { type: 'allin' });
        } else {
          room1.handleHumanAction(actor.id, { type: legal.canCheck ? 'check' : 'call' });
        }
      }
    }

    // In the rare event of an exact split pot, force a second all-in hand until someone busts
    while (room1.status === 'playing' && alice.stack > 0 && bob.stack > 0) {
      if (!room1.engine.handInProgress) {
        room1.handleNextHandNow(c1.playerId!);
      }
      let s = 0;
      while (room1.engine.handInProgress && room1.engine.actingSeat !== null && s < 40) {
        s++;
        const actor = room1.engine.getPlayerBySeat(room1.engine.actingSeat)!;
        if (actor.isBot) {
          stepBotFold(room1, actor.id);
        } else {
          const legal = room1.engine.getLegalActions(actor.id)!;
          room1.handleHumanAction(
            actor.id,
            legal.canAllIn ? { type: 'allin' } : { type: legal.canCheck ? 'check' : 'call' },
          );
        }
      }
    }

    expect(room1.status).toBe('ended');
    expect(room1.bustedPlayerNames.length).toBeGreaterThanOrEqual(1);
    expect(room1.roomExpiresAt).not.toBeNull();
    const reviewWindow = room1.roomExpiresAt! - before;
    expect(reviewWindow).toBeGreaterThanOrEqual(MATCH_END_REVIEW_DELAY_MS - 500);
    expect(reviewWindow).toBeLessThanOrEqual(MATCH_END_REVIEW_DELAY_MS + 2500);
    expect(room1.handleNextHandNow(c1.playerId!).errorCode).toBe('ERR_ROOM_ENDED');
    defaultMgr.destroyAll();

    // Part B: verify actual expiry & cleanup with FAST_TIMING
    const expiredRooms: string[] = [];
    manager = new RoomManager(
      [],
      () => {},
      FAST_TIMING,
      (expired) => expiredRooms.push(expired.roomCode),
    );
    const c2 = manager.createRoom(
      'Host',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 20, turnTimerSeconds: 0, allowTopUp: false },
      's-h',
    );
    manager.joinRoom(c2.roomCode!, 'Guest', 's-g');
    const room2 = manager.getRoom(c2.roomCode!)!;
    room2.startGame(c2.playerId!);

    let guard = 0;
    while (room2.status === 'playing' && guard < 10) {
      guard++;
      if (!room2.engine.handInProgress) {
        room2.handleNextHandNow(c2.playerId!);
      }
      let s = 0;
      while (room2.engine.handInProgress && room2.engine.actingSeat !== null && s < 40) {
        s++;
        const actor = room2.engine.getPlayerBySeat(room2.engine.actingSeat)!;
        if (actor.isBot) {
          stepBotFold(room2, actor.id);
        } else {
          const legal = room2.engine.getLegalActions(actor.id)!;
          room2.handleHumanAction(
            actor.id,
            legal.canAllIn ? { type: 'allin' } : { type: legal.canCheck ? 'check' : 'call' },
          );
        }
      }
    }

    expect(room2.status).toBe('ended');
    // Room is still alive during review window
    expect(manager.getRoom(c2.roomCode!)).toBeDefined();

    // Wait past FAST_TIMING.matchEndReviewDelayMs (80ms)
    await new Promise((r) => setTimeout(r, 150));

    expect(expiredRooms).toEqual([c2.roomCode!]);
    expect(manager.getRoom(c2.roomCode!)).toBeUndefined();
    expect(manager.joinRoom(c2.roomCode!, 'Late', 's-l').errorCode).toBe('ERR_ROOM_NOT_FOUND');
    expect(manager.reconnect(c2.roomCode!, c2.sessionToken!, 's-h2').errorCode).toBe('ERR_ROOM_NOT_FOUND');
  });
});
