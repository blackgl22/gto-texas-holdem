import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { Server } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from '@gto/shared';
import { discoverNetworkEndpoints } from './network.js';
import { DEFAULT_TIMING, RoomManager } from './room/roomManager.js';
import type { GameRoom } from './room/roomManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3001);
const CLIENT_PORT = Number(process.env.CLIENT_PORT || 5173);
const HOST = '0.0.0.0';
const PUBLIC_URL = process.env.PUBLIC_URL;

function resolveClientDistDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../client/dist'),
    path.resolve(__dirname, '../../../../client/dist'),
    path.resolve(process.cwd(), 'client/dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0];
}

const clientDistDir = resolveClientDistDir();
const hasBuiltClient = fs.existsSync(path.join(clientDistDir, 'index.html'));
const singlePortRequested =
  process.env.NODE_ENV === 'production' ||
  process.env.SINGLE_PORT === '1' ||
  process.argv.includes('--single-port');
const isSinglePortMode = hasBuiltClient && singlePortRequested;
const advertisedPort = isSinglePortMode ? PORT : CLIENT_PORT;

const getLiveNetworkEndpoints = () =>
  discoverNetworkEndpoints(advertisedPort, undefined, PUBLIC_URL);

const app = express();
app.use(cors());
app.use(express.json());

const httpServer = http.createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
  // Tuned for cross-ISP virtual LAN links (Tailscale / ZeroTier / WireGuard)
  pingInterval: 15_000,
  pingTimeout: 25_000,
});

function broadcastRoomState(room: GameRoom): void {
  for (const session of room.sessions.values()) {
    if (!session.socketId) continue;
    const sock = io.sockets.sockets.get(session.socketId);
    if (!sock) continue;
    // STRICT ANTI-CHEAT: compute individually sanitized state per recipient playerId
    const sanitized = room.getSanitizedStateFor(session.playerId);
    sock.emit('room:state', sanitized);
  }
}

function notifyRoomExpired(room: GameRoom): void {
  for (const session of room.sessions.values()) {
    if (!session.socketId) continue;
    const sock = io.sockets.sockets.get(session.socketId);
    if (!sock) continue;
    sock.emit('room:expired', {
      roomCode: room.roomCode,
      reason: 'busted',
    });
  }
}

const roomManager = new RoomManager(
  getLiveNetworkEndpoints,
  broadcastRoomState,
  DEFAULT_TIMING,
  notifyRoomExpired,
);

// Periodically prune empty rooms left idle for 30+ minutes
const pruneInterval = setInterval(() => {
  roomManager.pruneIdleRooms(30 * 60 * 1000);
}, 5 * 60 * 1000);
pruneInterval.unref();

app.get('/api/health', (_req, res) => {
  const networkEndpoints = getLiveNetworkEndpoints();
  res.json({
    ok: true,
    service: 'gto-texas-holdem-server',
    port: PORT,
    singlePortMode: isSinglePortMode,
    lanUrls: networkEndpoints.map((ep) => ep.url),
    networkEndpoints,
  });
});

if (hasBuiltClient) {
  app.use(express.static(clientDistDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
      return next();
    }
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
}

io.on('connection', (socket) => {
  socket.on('room:create', (payload, cb) => {
    try {
      const res = roomManager.createRoom(payload.nickname, payload.config, socket.id);
      cb({
        ok: res.ok,
        errorCode: res.errorCode,
        roomCode: res.roomCode,
        playerId: res.playerId,
        sessionToken: res.sessionToken,
      });
    } catch (err) {
      cb({
        ok: false,
        errorCode: 'ERR_INTERNAL',
        errorMessage: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  });

  socket.on('room:join', (payload, cb) => {
    const res = roomManager.joinRoom(
      payload.roomCode,
      payload.nickname,
      socket.id,
      payload.sessionToken,
    );
    cb({
      ok: res.ok,
      errorCode: res.errorCode,
      roomCode: res.roomCode,
      playerId: res.playerId,
      sessionToken: res.sessionToken,
    });
  });

  socket.on('room:reconnect', (payload, cb) => {
    const res = roomManager.reconnect(payload.roomCode, payload.sessionToken, socket.id);
    cb({
      ok: res.ok,
      errorCode: res.errorCode,
      roomCode: res.roomCode,
      playerId: res.playerId,
      sessionToken: res.sessionToken,
    });
  });

  socket.on('room:start', async (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.startGame(m.playerId));
    cb(res);
  });

  socket.on('room:leave', (cb) => {
    roomManager.handleLeave(socket.id);
    cb({ ok: true });
  });

  socket.on('room:refresh_network', (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    m.room.refreshNetworkEndpoints();
    cb({ ok: true });
  });

  socket.on('game:action', async (payload, cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.handleHumanAction(m.playerId, payload));
    cb(res);
  });

  socket.on('game:topup', async (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.handleTopUp(m.playerId));
    cb(res);
  });

  socket.on('game:toggle_pause', async (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.handleTogglePause(m.playerId));
    cb(res);
  });

  socket.on('game:next_hand', async (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.handleNextHandNow(m.playerId));
    cb(res);
  });

  socket.on('game:sit_in', async (cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    const res = await m.room.withLock(() => m.room.handleSitIn(m.playerId));
    cb(res);
  });

  socket.on('gto:analyze_spot', async (payload, cb) => {
    const m = roomManager.getMembership(socket.id);
    if (!m) return cb({ ok: false, errorCode: 'ERR_NOT_IN_ROOM' });
    try {
      const res = await m.room.analyzeCompletedSpot(
        m.playerId,
        Number(payload?.handNumber ?? -1),
        Number(payload?.seq ?? -1),
      );
      cb(res);
    } catch (err) {
      cb({
        ok: false,
        errorCode: 'ERR_SOLVER_FAILED',
        errorMessage: err instanceof Error ? err.message : 'Solver error',
      });
    }
  });

  socket.on('disconnect', () => {
    roomManager.handleSocketDisconnect(socket.id);
  });
});

httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `[Server] Port ${PORT} is already in use. Restart with a free port, e.g.: PORT=3002 npm run host`,
    );
    process.exit(1);
  }
  throw err;
});

httpServer.listen(PORT, HOST, () => {
  const endpoints = getLiveNetworkEndpoints();
  const virtualEndpoints = endpoints.filter((e) => e.kind === 'virtual_lan' || e.kind === 'custom');
  const lanEndpoints = endpoints.filter((e) => e.kind === 'lan');

  console.log(`\n==================================================`);
  console.log(
    `  GTO Texas Hold'em Server listening on ${HOST}:${PORT} (${isSinglePortMode ? 'Single-Port Host Mode' : 'Dev Mode'})`,
  );
  console.log(`  Local API:     http://localhost:${PORT}/api/health`);
  console.log(`  Local Client:  http://localhost:${advertisedPort}`);
  if (virtualEndpoints.length > 0) {
    console.log(
      `  Virtual LAN:   ${virtualEndpoints.map((e) => `${e.url} [${e.provider || e.interfaceName}]`).join('  |  ')}`,
    );
  }
  if (lanEndpoints.length > 0) {
    console.log(
      `  Local LAN:     ${lanEndpoints.map((e) => `${e.url} [${e.interfaceName}]`).join('  |  ')}`,
    );
  }
  console.log(`==================================================\n`);
});
