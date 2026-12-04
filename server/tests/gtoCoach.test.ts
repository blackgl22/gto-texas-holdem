import { describe, expect, it } from 'vitest';
import { Deck } from '../src/engine/deck.js';
import { RoomManager } from '../src/room/roomManager.js';

const FAST_TIMING = {
  botMinDelayMs: 5,
  botMaxDelayMs: 10,
  showdownDelayMs: 30,
  riverReviewDelayMs: 30,
  foldWinDelayMs: 20,
  reconnectGraceMs: 50,
};

describe('M4: Post-Hand GTO Subgame Coach, 13x13 Matrix & Anti-Cheat Privacy', () => {
  it('blocks RTA analysis of live in-progress hands and strictly hides unshown opponent hole cards in completed hands', async () => {
    const mgr = new RoomManager([], () => {}, FAST_TIMING);
    const c = mgr.createRoom(
      'Alice',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 100, turnTimerSeconds: 0 },
      's-alice',
    );
    const j = mgr.joinRoom(c.roomCode!, 'Bob', 's-bob');
    const room = mgr.getRoom(c.roomCode!)!;

    // 2-human room (4 bots + 2 humans -> let's test 2 players directly or fold bots preflop)
    room.startGame(c.playerId!);
    const liveHandNum = room.engine.handNumber;

    // 1. Live hand MUST be rejected (prevents real-time RTA cheating!)
    const liveAttempt = await room.analyzeCompletedSpot(c.playerId!, liveHandNum, 0);
    expect(liveAttempt.ok).toBe(false);
    expect(liveAttempt.errorCode).toBe('ERR_HAND_NOT_COMPLETED');

    // Fold the 4 bots preflop, keep Alice & Bob heads-up to the Flop, then Bob bets Flop and Alice folds (no showdown!)
    while (room.engine.handInProgress && room.engine.street === 'preflop') {
      const actor = room.engine.getPlayerBySeat(room.engine.actingSeat!)!;
      if (actor.isBot) {
        room.engine.applyAction(actor.id, { type: 'fold' });
      } else {
        const legal = room.engine.getLegalActions(actor.id)!;
        room.handleHumanAction(actor.id, { type: legal.canCheck ? 'check' : 'call' });
      }
    }

    expect(room.engine.street).toBe('flop');
    // Pause room so Hand #2 doesn't auto-deal immediately, though archivedHands persists regardless!
    room.handleTogglePause(c.playerId!);

    const firstFlopActor = room.engine.getPlayerBySeat(room.engine.actingSeat!)!;
    const secondFlopActor = room.engine.players.find(
      (p) => !p.hasFolded && p.id !== firstFlopActor.id,
    )!;

    // First actor bets 200 on Flop, second actor folds -> hand ends WITHOUT showdown!
    room.handleHumanAction(firstFlopActor.id, { type: 'bet', amount: 200 });
    room.handleHumanAction(secondFlopActor.id, { type: 'fold' });
    expect(room.engine.handInProgress).toBe(false);

    // Inspect `reviewableHands` for Alice (`c.playerId!`)
    const aliceState = room.getSanitizedStateFor(c.playerId!);
    expect(aliceState.reviewableHands).toBeDefined();
    expect(aliceState.reviewableHands!.length).toBe(1);

    const handSummary = aliceState.reviewableHands![0];
    expect(handSummary.handNumber).toBe(liveHandNum);
    expect(handSummary.viewerHoleCards).not.toBeNull();
    expect(handSummary.spots.length).toBe(2);

    // 2. When `secondFlopActor` inspects `firstFlopActor`'s bet spot (unshown cards!), hole cards MUST remain hidden!
    const firstSpotSeq = handSummary.spots[0].seq;
    const oppSpotRes = await room.analyzeCompletedSpot(
      secondFlopActor.id,
      liveHandNum,
      firstSpotSeq,
    );
    expect(oppSpotRes.ok).toBe(true);
    expect(oppSpotRes.analysis!.actorHoleCards).toBeNull();
    expect(oppSpotRes.analysis!.actorCanonicalHand).toBeNull();
    expect(oppSpotRes.analysis!.heroEvaluation).toBeNull();
    expect(oppSpotRes.analysis!.matrix169).toHaveLength(169);

    // 3. When `firstFlopActor` inspects THEIR OWN bet spot, their cards & exact EV Loss coaching ARE shown!
    const selfSpotRes = await room.analyzeCompletedSpot(
      firstFlopActor.id,
      liveHandNum,
      firstSpotSeq,
    );
    expect(selfSpotRes.ok).toBe(true);
    expect(selfSpotRes.analysis!.actorHoleCards).not.toBeNull();
    expect(selfSpotRes.analysis!.actorCanonicalHand).toBeTruthy();
    expect(selfSpotRes.analysis!.heroEvaluation).not.toBeNull();

    mgr.destroyAll();
    void j;
  });

  it('generates valid 13x13 strategy matrices in < 1s and accurately flags a Royal-Flush fold as a Blunder', async () => {
    const mgr = new RoomManager([], () => {}, FAST_TIMING);
    const c = mgr.createRoom(
      'Hero',
      { tableSize: 6, humanCount: 2, stackDepth: 100, bigBlind: 100, turnTimerSeconds: 0 },
      's-h1',
    );
    const j = mgr.joinRoom(c.roomCode!, 'Villain', 's-h2');
    const room = mgr.getRoom(c.roomCode!)!;

    // Seat 0 = Hero, Seat 1 = Villain; remove bots or keep just 2 players? Room fills 4 bots on startGame,
    // so let's deal a deterministic deck after folding bots or test directly via deterministic `startNewHand(deck)`.
    room.engine.players = room.engine.players.filter((p) => !p.isBot);
    room.status = 'playing';

    // Seat 0 (BTN/SB = Hero): As Ks
    // Seat 1 (BB = Villain):  9h 9d
    // Flop (burn 2c): Qs Js Ts -> Hero flops a ROYAL FLUSH!
    // Turn (burn 3c): 4d
    // River (burn 5c): 7h
    const customDeck = new Deck([
      'As', '9h', 'Ks', '9d',
      '2c', 'Qs', 'Js', 'Ts',
      '3c', '4d',
      '5c', '7h',
    ]);
    room.engine.startNewHand(customDeck);
    const handNum = room.engine.handNumber;

    // Preflop: Hero (BTN/SB) calls, Villain (BB) checks
    const heroId = room.engine.getPlayerBySeat(0)!.id;
    const villainId = room.engine.getPlayerBySeat(1)!.id;
    room.engine.applyAction(heroId, { type: 'call' });
    room.engine.applyAction(villainId, { type: 'check' });

    // Flop & Turn: check-check
    room.engine.applyAction(villainId, { type: 'check' });
    room.engine.applyAction(heroId, { type: 'check' });
    room.engine.applyAction(villainId, { type: 'check' });
    room.engine.applyAction(heroId, { type: 'check' });
    expect(room.engine.street).toBe('river');

    // River: Villain bets 200 into 200 pot; Hero (holding Royal Flush As Ks!) intentionally FOLDS!
    room.engine.applyAction(villainId, { type: 'bet', amount: 200 });
    const blunderSeq = room.engine.currentHandActionLog.length;
    room.engine.applyAction(heroId, { type: 'fold' });
    expect(room.engine.handInProgress).toBe(false);

    const startMs = performance.now();
    const res = await room.analyzeCompletedSpot(heroId, handNum, blunderSeq);
    const elapsed = performance.now() - startMs;

    expect(res.ok).toBe(true);
    expect(elapsed).toBeLessThan(1000);

    const analysis = res.analysis!;
    expect(analysis.actorCanonicalHand).toBe('AKs');
    expect(analysis.matrix169).toHaveLength(169);
    expect(analysis.matrix169[0].handKey).toBe('AA');
    expect(analysis.matrix169[1].handKey).toBe('AKs');
    expect(analysis.matrix169[13].handKey).toBe('AKo');
    expect(analysis.matrix169[168].handKey).toBe('22');

    // Folding a Royal Flush facing a 2 BB bet in a 2 BB pot forfeits >= 4 BB -> unmistakable BLUNDER!
    expect(analysis.heroEvaluation).not.toBeNull();
    expect(analysis.heroEvaluation!.evLossBB).toBeGreaterThan(3.5);
    expect(analysis.heroEvaluation!.verdict).toBe('blunder');

    // Best action must be Raise / All-In (never Fold!)
    const bestAct = analysis.actions[analysis.heroEvaluation!.bestActionIndex];
    expect(bestAct.kind === 'raise' || bestAct.kind === 'allin').toBe(true);

    mgr.destroyAll();
    void j;
  });
});
