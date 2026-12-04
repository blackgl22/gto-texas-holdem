import React, { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type {
  AnalyzeSpotPayload,
  AnalyzeSpotResult,
  ClientToServerEvents,
  PlayerActionRequest,
  RoomConfig,
  SanitizedRoomState,
  ServerToClientEvents,
} from '@gto/shared';
import { LobbyView } from './components/LobbyView';
import { TableView } from './components/TableView';
import { WaitingLobby } from './components/WaitingLobby';
import { I18nProvider, useI18n } from './i18n/I18nContext';
import type { DisplayMode } from './i18n/translations';
import { pokerAudio } from './utils/sound';

const SESSION_KEY = 'gto_holdem_session';
const DISPLAY_MODE_KEY = 'gto_holdem_display_mode';

interface StoredSession {
  roomCode: string;
  sessionToken: string;
}

const PokerAppInner: React.FC = () => {
  const { t } = useI18n();
  const socketRef = useRef<Socket<ServerToClientEvents, ClientToServerEvents> | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [roomState, setRoomState] = useState<SanitizedRoomState | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => pokerAudio.isEnabled());
  const [displayMode, setDisplayMode] = useState<DisplayMode>(() => {
    try {
      const saved = localStorage.getItem(DISPLAY_MODE_KEY);
      if (saved === 'chips' || saved === 'bb') return saved;
    } catch {
      // ignore
    }
    return 'chips';
  });

  const prevTurnRef = useRef<boolean>(false);
  const prevHistoryLenRef = useRef<number>(0);

  const [initialUrlRoom, setInitialUrlRoom] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    return (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  const [lastRoomConfig, setLastRoomConfig] = useState<RoomConfig | undefined>(undefined);

  const translateError = (code: string | null): string | null => {
    if (!code) return null;
    return t.errors[code] || code;
  };

  useEffect(() => {
    const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io({
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setIsConnected(true);
      setErrorCode(null);

      // Attempt seamless session-token reconnection if session exists in sessionStorage
      try {
        const raw = sessionStorage.getItem(SESSION_KEY);
        if (raw) {
          const parsed: StoredSession = JSON.parse(raw);
          if (parsed.roomCode && parsed.sessionToken) {
            socket.emit(
              'room:reconnect',
              { roomCode: parsed.roomCode, sessionToken: parsed.sessionToken },
              (res) => {
                if (!res.ok) {
                  sessionStorage.removeItem(SESSION_KEY);
                }
              },
            );
          }
        }
      } catch {
        // ignore storage parse error
      }
    });

    socket.on('disconnect', () => {
      setIsConnected(false);
    });

    socket.on('room:state', (state) => {
      setRoomState(state);
      setLastRoomConfig(state.config);
      setErrorCode(null);

      // Subtle Web Audio cues on your turn / chip action / win
      const isNowMyTurn = Boolean(state.viewerLegalActions);
      if (isNowMyTurn && !prevTurnRef.current) {
        pokerAudio.playTurnChime();
      }
      prevTurnRef.current = isNowMyTurn;

      if (state.handHistory.length > prevHistoryLenRef.current) {
        const latest = state.handHistory[state.handHistory.length - 1];
        if (latest?.kind === 'pot_award') {
          pokerAudio.playWin();
        } else if (latest?.kind === 'player_action' && latest.deltaAmount > 0) {
          pokerAudio.playChip();
        }
      }
      prevHistoryLenRef.current = state.handHistory.length;
    });

    socket.on('room:error', (err) => {
      setErrorCode(err.errorCode);
    });

    socket.on('room:expired', () => {
      clearSession();
      setRoomState(null);
      setErrorCode('ERR_ROOM_EXPIRED');
    });

    return () => {
      socket.disconnect();
    };
  }, []);

  const saveSession = (roomCode: string, sessionToken: string) => {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ roomCode, sessionToken }));
      const url = new URL(window.location.href);
      url.searchParams.set('room', roomCode);
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
  };

  const clearSession = () => {
    setInitialUrlRoom('');
    try {
      sessionStorage.removeItem(SESSION_KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete('room');
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
  };

  const handleCreateRoom = (nickname: string, config: RoomConfig) => {
    if (!nickname.trim()) {
      setErrorCode('ERR_NICKNAME_REQUIRED');
      return;
    }
    const sock = socketRef.current;
    if (!sock || !isConnected) {
      setErrorCode('ERR_CONNECTION');
      return;
    }
    setIsSubmitting(true);
    setErrorCode(null);
    sock.emit('room:create', { nickname, config }, (res) => {
      setIsSubmitting(false);
      if (!res.ok) {
        setErrorCode(res.errorCode || 'ERR_INVALID_CONFIG');
        return;
      }
      if (res.roomCode && res.sessionToken) {
        saveSession(res.roomCode, res.sessionToken);
      }
    });
  };

  const handleJoinRoom = (roomCode: string, nickname: string) => {
    if (!nickname.trim()) {
      setErrorCode('ERR_NICKNAME_REQUIRED');
      return;
    }
    if (roomCode.trim().length < 6) {
      setErrorCode('ERR_ROOM_CODE_REQUIRED');
      return;
    }
    const sock = socketRef.current;
    if (!sock || !isConnected) {
      setErrorCode('ERR_CONNECTION');
      return;
    }
    setIsSubmitting(true);
    setErrorCode(null);
    sock.emit('room:join', { roomCode: roomCode.trim().toUpperCase(), nickname }, (res) => {
      setIsSubmitting(false);
      if (!res.ok) {
        setErrorCode(res.errorCode || 'ERR_ROOM_NOT_FOUND');
        return;
      }
      if (res.roomCode && res.sessionToken) {
        saveSession(res.roomCode, res.sessionToken);
      }
    });
  };

  const handleStartGame = () => {
    socketRef.current?.emit('room:start', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleLeaveRoom = () => {
    socketRef.current?.emit('room:leave', () => {
      clearSession();
      setRoomState(null);
      setErrorCode(null);
    });
  };

  const handleRefreshNetwork = () => {
    socketRef.current?.emit('room:refresh_network', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleAction = (req: PlayerActionRequest) => {
    socketRef.current?.emit('game:action', req, (res) => {
      if (!res.ok && res.errorCode) {
        setErrorCode(res.errorCode);
      }
    });
  };

  const handleTopUp = () => {
    socketRef.current?.emit('game:topup', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleTogglePause = () => {
    socketRef.current?.emit('game:toggle_pause', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleNextHandNow = () => {
    socketRef.current?.emit('game:next_hand', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleSitIn = () => {
    socketRef.current?.emit('game:sit_in', (res) => {
      if (!res.ok && res.errorCode) setErrorCode(res.errorCode);
    });
  };

  const handleAnalyzeSpot = (payload: AnalyzeSpotPayload): Promise<AnalyzeSpotResult> => {
    return new Promise((resolve) => {
      const sock = socketRef.current;
      if (!sock || !isConnected) {
        resolve({ ok: false, errorCode: 'ERR_CONNECTION' });
        return;
      }
      sock.emit('gto:analyze_spot', payload, (res) => {
        resolve(res);
      });
    });
  };

  const handleChangeDisplayMode = (mode: DisplayMode) => {
    setDisplayMode(mode);
    try {
      localStorage.setItem(DISPLAY_MODE_KEY, mode);
    } catch {
      // ignore
    }
  };

  const handleToggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    pokerAudio.setEnabled(next);
  };

  if (!roomState) {
    return (
      <LobbyView
        initialRoomCode={initialUrlRoom}
        initialConfig={lastRoomConfig}
        isConnected={isConnected}
        isSubmitting={isSubmitting}
        errorText={translateError(errorCode)}
        onCreateRoom={handleCreateRoom}
        onJoinRoom={handleJoinRoom}
      />
    );
  }

  if (roomState.status === 'lobby') {
    return (
      <WaitingLobby
        room={roomState}
        onStartGame={handleStartGame}
        onLeaveRoom={handleLeaveRoom}
        onRefreshNetwork={handleRefreshNetwork}
      />
    );
  }

  return (
    <TableView
      room={roomState}
      displayMode={displayMode}
      onChangeDisplayMode={handleChangeDisplayMode}
      soundEnabled={soundEnabled}
      onToggleSound={handleToggleSound}
      errorText={translateError(errorCode)}
      onAction={handleAction}
      onTopUp={handleTopUp}
      onTogglePause={handleTogglePause}
      onNextHandNow={handleNextHandNow}
      onSitIn={handleSitIn}
      onAnalyzeSpot={handleAnalyzeSpot}
      onLeaveRoom={handleLeaveRoom}
    />
  );
};

export const App: React.FC = () => (
  <I18nProvider>
    <PokerAppInner />
  </I18nProvider>
);

export default App;
