import React, { useEffect, useMemo, useState } from 'react';
import { DEFAULT_BOT_DIFFICULTY, formatChipsOrBB } from '@gto/shared';
import type {
  ActionType,
  AnalyzeSpotPayload,
  AnalyzeSpotResult,
  PlayerActionRequest,
  SanitizedPlayerState,
  SanitizedRoomState,
} from '@gto/shared';
import {
  Check,
  Clock,
  Copy,
  Cpu,
  LogOut,
  Pause,
  Play,
  PlusCircle,
  ScrollText,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { DisplayMode } from '../i18n/translations';
import { SEAT_LAYOUTS, seatToVisualSlot } from '../utils/seatLayouts';
import { GtoReviewDrawer } from './GtoReviewDrawer';
import { HandHistorySidebar } from './HandHistorySidebar';
import { PlayingCard } from './PlayingCard';

interface TableViewProps {
  room: SanitizedRoomState;
  displayMode: DisplayMode;
  onChangeDisplayMode: (mode: DisplayMode) => void;
  soundEnabled: boolean;
  onToggleSound: () => void;
  errorText: string | null;
  onAction: (req: PlayerActionRequest) => void;
  onTopUp: () => void;
  onTogglePause: () => void;
  onNextHandNow: () => void;
  onSitIn: () => void;
  onAnalyzeSpot: (payload: AnalyzeSpotPayload) => Promise<AnalyzeSpotResult>;
  onLeaveRoom: () => void;
}

export const TableView: React.FC<TableViewProps> = ({
  room,
  displayMode,
  onChangeDisplayMode,
  soundEnabled,
  onToggleSound,
  errorText,
  onAction,
  onTopUp,
  onTogglePause,
  onNextHandNow,
  onSitIn,
  onAnalyzeSpot,
  onLeaveRoom,
}) => {
  const { t } = useI18n();
  const [rightPanel, setRightPanel] = useState<'none' | 'history' | 'coach'>('history');
  const [coachTargetHand, setCoachTargetHand] = useState<number | null>(null);
  const [copiedRoom, setCopiedRoom] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [betTarget, setBetTarget] = useState<number>(room.config.bigBlind);

  const reviewableHands = room.reviewableHands ?? [];
  const reviewableHandNumSet = useMemo(
    () => new Set(reviewableHands.filter((h) => h.spots.length > 0).map((h) => h.handNumber)),
    [reviewableHands],
  );
  const openCoachForHand = (handNum: number | null) => {
    setCoachTargetHand(handNum);
    setRightPanel('coach');
  };

  const viewer = useMemo(
    () => room.players.find((p) => p.id === room.viewerPlayerId) ?? room.players[0],
    [room.players, room.viewerPlayerId],
  );
  const viewerSeat = viewer?.seatIndex ?? 0;
  const isHost = room.viewerPlayerId === room.hostPlayerId;
  const legal = room.viewerLegalActions;
  const is12Max = room.config.tableSize === 12;

  // Periodic 250ms tick only when countdowns are active (turn timer, next hand timer, match-end review, disconnect grace)
  const needsTick =
    room.turnDeadline !== null ||
    room.nextHandAt !== null ||
    room.roomExpiresAt !== null ||
    room.players.some((p) => p.disconnectDeadline !== null);

  useEffect(() => {
    if (!needsTick) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [needsTick]);

  // Reset bet slider whenever turn / legal bounds change
  useEffect(() => {
    if (legal) {
      setBetTarget(legal.minRaiseTo);
    }
  }, [legal?.minRaiseTo, legal?.maxRaiseTo, room.handNumber, room.street, room.actingSeat]);

  const fmt = (chips: number) => formatChipsOrBB(chips, room.config.bigBlind, displayMode);

  // Set of winning cards at showdown for subtle highlight
  const winningCardSet = useMemo(() => {
    const s = new Set<string>();
    for (const p of room.lastPayouts) {
      if (p.winningCards) {
        p.winningCards.forEach((c) => s.add(c));
      }
    }
    return s;
  }, [room.lastPayouts]);

  const winnerIdSet = useMemo(() => {
    const s = new Set<string>();
    for (const p of room.lastPayouts) {
      p.winnerIds.forEach((id) => s.add(id));
    }
    return s;
  }, [room.lastPayouts]);

  const layout = SEAT_LAYOUTS[room.config.tableSize];

  const handleCopyInvite = async () => {
    const inviteBase =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? room.lanUrls[0] || window.location.origin
        : window.location.origin;
    const url = `${inviteBase}/?room=${room.roomCode}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // ignore
    }
    setCopiedRoom(true);
    setTimeout(() => setCopiedRoom(false), 1600);
  };

  // Compute quick pot-sized bet/raise targets clamped to legal bounds
  const computeQuickSizing = (fraction: number): number => {
    if (!legal || !viewer) return 0;
    const basePot = Math.max(room.config.bigBlind, room.totalPot);
    let raw: number;
    if (legal.canBet) {
      raw = Math.round(basePot * fraction);
    } else {
      // Standard pot-sized raise: currentBet + fraction * (pot + callAmount)
      raw = Math.round(room.currentBet + (basePot + legal.callAmount) * fraction);
    }
    return Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, raw));
  };

  const canModifyBet = Boolean(legal && (legal.canBet || legal.canRaise) && legal.maxRaiseTo > legal.minRaiseTo);
  const canSubmitBetOrRaise = Boolean(legal && (legal.canBet || legal.canRaise));

  const actingPlayer =
    room.actingSeat !== null ? room.players.find((p) => p.seatIndex === room.actingSeat) : null;

  const nextHandSeconds =
    room.nextHandAt !== null ? Math.max(0, Math.ceil((room.nextHandAt - nowMs) / 1000)) : null;

  const matchReviewSeconds =
    room.roomExpiresAt !== null ? Math.max(0, Math.ceil((room.roomExpiresAt - nowMs) / 1000)) : null;

  const isMatchEnded = room.status === 'ended';

  const isRiverReview =
    !isMatchEnded &&
    !room.isPaused &&
    room.street === 'showdown' &&
    room.communityCards.length === 5 &&
    nextHandSeconds !== null;

  const turnSecondsLeft =
    room.turnDeadline !== null ? Math.max(0, Math.ceil((room.turnDeadline - nowMs) / 1000)) : null;

  const allowTopUp = room.config.allowTopUp !== false;
  const canTopUp = Boolean(
    allowTopUp &&
      !isMatchEnded &&
      viewer &&
      viewer.stack < room.startingStack &&
      !viewer.pendingTopUp,
  );

  const buttonCoord = useMemo(() => {
    if (room.buttonSeat < 0) return null;
    const visualSlot = seatToVisualSlot(room.buttonSeat, viewerSeat, room.config.tableSize);
    return layout[visualSlot] ?? null;
  }, [room.buttonSeat, viewerSeat, room.config.tableSize, layout]);

  const getActionBadgeStyle = (type: ActionType): string => {
    switch (type) {
      case 'fold':
        return 'bg-slate-800/95 text-slate-400 border-slate-600/60';
      case 'check':
        return 'bg-sky-900/90 text-sky-200 border-sky-500/40';
      case 'call':
        return 'bg-emerald-900/90 text-emerald-200 border-emerald-500/40';
      case 'bet':
      case 'raise':
        return 'bg-amber-900/90 text-amber-200 border-amber-500/50';
      case 'allin':
        return 'bg-rose-900/95 text-rose-100 border-rose-400/70';
    }
  };

  const renderSeatPod = (p: SanitizedPlayerState) => {
    const visualSlot = seatToVisualSlot(p.seatIndex, viewerSeat, room.config.tableSize);
    const coord = layout[visualSlot];
    if (!coord) return null;

    const isHero = p.id === room.viewerPlayerId;
    const isActing = room.actingSeat === p.seatIndex && room.street !== 'showdown';
    const isWinner = room.street === 'showdown' && winnerIdSet.has(p.id);
    const isTopSide = coord.y < 32;

    const seatWidth = isHero
      ? 'w-[166px] xl:w-[178px]'
      : is12Max
        ? 'w-[132px] xl:w-[144px]'
        : 'w-[152px] xl:w-[166px]';

    return (
      <React.Fragment key={p.id}>
        {/* Street Bet Chip Pill (positioned inward on the felt) */}
        {p.streetBet > 0 && (
          <div
            style={{ left: `${coord.betX}%`, top: `${coord.betY}%` }}
            className="absolute -translate-x-1/2 -translate-y-1/2 z-20 pointer-events-none"
          >
            <div className="flex items-center gap-1.5 rounded-full bg-[#090d12]/90 border border-amber-400/50 px-2.5 py-0.5 shadow-md">
              <span className="w-3 h-3 rounded-full bg-gradient-to-tr from-amber-500 to-yellow-300 border border-amber-200 shrink-0" />
              <span className="text-[13px] font-mono font-bold text-amber-200 whitespace-nowrap">
                {fmt(p.streetBet)}
              </span>
            </div>
          </div>
        )}

        {/* Seat Pod */}
        <div
          style={{ left: `${coord.x}%`, top: `${coord.y}%` }}
          data-testid={`seat-slot-${visualSlot}`}
          className="absolute -translate-x-1/2 -translate-y-1/2 z-30 flex flex-col items-center"
        >
          <div className="relative flex flex-col items-center">
            {/* Hole cards tucked cleanly above the seat pod (keeps Hero & Opponents strictly symmetric with zero horizontal overlap) */}
            {(p.holeCards || p.hasCards) && (
              <div
                className={`flex items-center ${isHero ? 'gap-1 -mb-2' : is12Max ? 'gap-0.5 -mb-1.5' : 'gap-0.5 -mb-2'} z-10`}
                data-testid={isHero ? 'hero-hole-cards' : `opp-cards-${p.seatIndex}`}
              >
                {p.holeCards ? (
                  <>
                    <PlayingCard
                      code={p.holeCards[0]}
                      size={isHero ? (is12Max ? 'sm' : 'md') : is12Max ? 'xs' : 'sm'}
                      highlighted={winningCardSet.has(p.holeCards[0])}
                      dimmed={p.hasFolded}
                    />
                    <PlayingCard
                      code={p.holeCards[1]}
                      size={isHero ? (is12Max ? 'sm' : 'md') : is12Max ? 'xs' : 'sm'}
                      highlighted={winningCardSet.has(p.holeCards[1])}
                      dimmed={p.hasFolded}
                    />
                  </>
                ) : (
                  <>
                    <PlayingCard code={null} faceDown size={isHero ? 'sm' : is12Max ? 'xs' : 'sm'} dimmed={p.hasFolded} />
                    <PlayingCard code={null} faceDown size={isHero ? 'sm' : is12Max ? 'xs' : 'sm'} dimmed={p.hasFolded} />
                  </>
                )}
              </div>
            )}

            {/* Main Info Card */}
            <div
              className={`${seatWidth} rounded-xl border ${is12Max ? 'px-2 py-1.5' : 'px-2.5 py-2'} shadow-seat backdrop-blur-sm transition-all ${
                isWinner
                  ? 'bg-emerald-950/95 border-emerald-400 ring-2 ring-emerald-400/70'
                  : isActing
                    ? 'bg-[#171d28]/95 border-amber-400 active-turn-ring'
                    : isHero
                      ? 'bg-[#151c27]/95 border-emerald-500/60'
                      : 'bg-[#121721]/92 border-slate-700/80'
              } ${p.hasFolded || p.isSittingOut ? 'opacity-55' : ''}`}
            >
              {/* Row 1: Position + Name + Bot badge */}
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1 min-w-0">
                  {p.position && (
                    <span
                      className={`px-1.5 py-0.5 rounded ${is12Max ? 'text-[10.5px]' : 'text-[11px]'} font-bold leading-tight shrink-0 ${
                        p.position === 'BTN'
                          ? 'bg-amber-400 text-slate-950'
                          : p.position === 'SB' || p.position === 'BB'
                            ? 'bg-sky-500/25 text-sky-300 border border-sky-500/40'
                            : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {p.position}
                    </span>
                  )}
                  <span
                    className={`${
                      isHero ? 'text-sm' : is12Max ? 'text-xs xl:text-[13px]' : 'text-[13px] xl:text-sm'
                    } font-semibold text-white truncate`}
                  >
                    {p.name}
                  </span>
                </div>
                {p.isBot && (
                  <span className="px-1.5 py-0.5 rounded bg-teal-500/20 border border-teal-500/40 text-[10.5px] font-bold text-teal-300 shrink-0 leading-none">
                    {t.botBadge}
                  </span>
                )}
              </div>

              {/* Row 2: Stack + Status */}
              <div className="flex items-center justify-between mt-1 gap-1">
                <span
                  className={`${
                    is12Max ? 'text-[13px] xl:text-sm' : 'text-sm xl:text-[15px]'
                  } font-mono font-bold text-emerald-300 truncate`}
                >
                  {fmt(p.stack)}
                </span>
                {!p.isConnected ? (
                  <span className="text-[11px] font-bold text-orange-300 shrink-0">
                    {t.disconnected}
                  </span>
                ) : p.isSittingOut ? (
                  <span className="text-[11px] font-bold text-slate-400 shrink-0">
                    {t.sittingOut}
                  </span>
                ) : p.isAllIn ? (
                  <span className="text-[11px] font-extrabold text-rose-300 shrink-0">
                    {t.allInBadge}
                  </span>
                ) : isActing && turnSecondsLeft !== null ? (
                  <span className="text-xs font-mono font-bold text-amber-300 flex items-center gap-0.5 shrink-0">
                    <Clock className="w-3 h-3" />
                    {turnSecondsLeft}s
                  </span>
                ) : null}
              </div>
            </div>

            {/* Compact Last Action or Showdown Hand Rank Pill */}
            {p.showdownHandCategory !== null ? (
              <div
                className={`mt-0.5 px-2 py-0.5 rounded-full text-[11.5px] font-bold whitespace-nowrap border ${
                  isWinner
                    ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400/60'
                    : 'bg-slate-900/90 text-amber-200 border-amber-500/40'
                }`}
              >
                {t.handRanks[p.showdownHandCategory]}
              </div>
            ) : p.lastAction ? (
              <div
                className={`mt-0.5 px-2 py-0.5 rounded-full text-[11.5px] font-bold whitespace-nowrap border ${getActionBadgeStyle(
                  p.lastAction.type,
                )} ${isTopSide ? '' : ''}`}
              >
                {t.actionShort[p.lastAction.type]}
              </div>
            ) : null}
          </div>
        </div>
      </React.Fragment>
    );
  };

  return (
    <div className="h-screen w-screen overflow-hidden bg-[#090c10] text-slate-100 flex flex-col select-none">
      {/* TOP HUD BAR (54px) */}
      <header className="h-[54px] shrink-0 border-b border-slate-800/90 bg-[#0d1117] px-3.5 flex items-center justify-between gap-2 z-40">
        {/* Left: Room Code & Table Metadata */}
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={handleCopyInvite}
            title={t.copyLanLink}
            data-testid="hud-room-code"
            className="flex items-center gap-1.5 px-3 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-sm font-mono font-bold text-emerald-400 transition shrink-0"
          >
            <span>{room.roomCode}</span>
            {copiedRoom ? (
              <Check className="w-4 h-4 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-slate-400" />
            )}
          </button>

          <div className="hidden sm:flex items-center gap-1.5 text-[13px] xl:text-sm text-slate-300 font-medium whitespace-nowrap">
            <span className="px-2.5 py-0.5 rounded bg-slate-800/90 text-slate-200 font-semibold">
              {room.config.tableSize} {t.playersSuffix}
            </span>
            <span className="px-2.5 py-0.5 rounded bg-slate-800/90 font-mono text-slate-200">
              {room.smallBlind}/{room.config.bigBlind}
            </span>
            <span className="px-2.5 py-0.5 rounded bg-slate-800/90 font-mono text-emerald-300">
              {room.config.stackDepth}BB
            </span>
            {(() => {
              const diff = room.config.botDifficulty ?? DEFAULT_BOT_DIFFICULTY;
              const diffBadgeStyle =
                diff === 'easy'
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                  : diff === 'medium'
                    ? 'bg-sky-500/15 text-sky-300 border-sky-500/35'
                    : diff === 'hard'
                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                      : 'bg-rose-500/15 text-rose-300 border-rose-500/35';
              return (
                <span
                  data-testid="hud-difficulty-badge"
                  className={`px-2.5 py-0.5 rounded border font-semibold ${diffBadgeStyle}`}
                >
                  {t.difficultyLabels[diff]}
                </span>
              );
            })()}
            <span className="text-slate-400 font-mono">
              {`${t.handLabel} #${room.handNumber}`}
            </span>
          </div>
        </div>

        {/* Right: Controls (Raw/BB toggle, Top Up, Pause, Sound, History, Leave) */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Raw Chips <-> BB Toggle */}
          <div className="flex items-center rounded-md bg-slate-900 border border-slate-700 p-0.5 text-[13px] font-bold">
            <button
              type="button"
              data-testid="toggle-display-chips"
              onClick={() => onChangeDisplayMode('chips')}
              className={`px-2.5 py-0.5 rounded transition ${
                displayMode === 'chips'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {t.displayChips}
            </button>
            <button
              type="button"
              data-testid="toggle-display-bb"
              onClick={() => onChangeDisplayMode('bb')}
              className={`px-2.5 py-0.5 rounded transition ${
                displayMode === 'bb'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {t.displayBB}
            </button>
          </div>

          {/* One-Click Top Up */}
          <button
            type="button"
            data-testid="btn-topup"
            disabled={!canTopUp}
            onClick={onTopUp}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-[13px] xl:text-sm font-semibold border transition whitespace-nowrap ${
              !allowTopUp
                ? 'bg-slate-900 border-amber-500/30 text-amber-300/70 cursor-not-allowed'
                : viewer?.pendingTopUp
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300 cursor-default'
                  : canTopUp
                    ? 'bg-emerald-600/20 hover:bg-emerald-600/35 border-emerald-500/60 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-500 cursor-not-allowed'
            }`}
          >
            <PlusCircle className="w-4 h-4" />
            <span>
              {!allowTopUp
                ? t.topUpDisabled
                : viewer?.pendingTopUp
                  ? t.topUpQueued
                  : canTopUp
                    ? t.topUpBtn
                    : t.topUpFull}
            </span>
          </button>

          {/* Host Pause / Resume */}
          {isHost && !isMatchEnded && (
            <button
              type="button"
              data-testid="btn-pause"
              onClick={onTogglePause}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-[13px] xl:text-sm font-semibold border transition whitespace-nowrap ${
                room.isPaused
                  ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                  : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
              }`}
            >
              {room.isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
              <span className="hidden lg:inline">{room.isPaused ? t.resumeBtn : t.pauseBtn}</span>
            </button>
          )}

          {/* Sound Toggle */}
          <button
            type="button"
            onClick={onToggleSound}
            title={soundEnabled ? t.soundOn : t.soundOff}
            className="p-1.5 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 transition"
          >
            {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4 text-slate-500" />}
          </button>

          {/* GTO Subgame Coach Drawer Toggle */}
          <button
            type="button"
            data-testid="btn-gto-coach"
            onClick={() =>
              setRightPanel((prev) => (prev === 'coach' ? 'none' : 'coach'))
            }
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-[13px] xl:text-sm font-semibold border transition whitespace-nowrap ${
              rightPanel === 'coach'
                ? 'bg-emerald-600/25 border-emerald-400 text-emerald-200'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-emerald-300'
            }`}
          >
            <Cpu className="w-4 h-4" />
            <span className="hidden md:inline">{t.gtoCoachToggle}</span>
            {reviewableHandNumSet.size > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-emerald-500/25 text-[11px] font-mono text-emerald-200">
                {reviewableHandNumSet.size}
              </span>
            )}
          </button>

          {/* Hand History Toggle */}
          <button
            type="button"
            data-testid="btn-history-toggle"
            onClick={() =>
              setRightPanel((prev) => (prev === 'history' ? 'none' : 'history'))
            }
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-[13px] xl:text-sm font-semibold border transition whitespace-nowrap ${
              rightPanel === 'history'
                ? 'bg-sky-600/20 border-sky-500/60 text-sky-300'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
            }`}
          >
            <ScrollText className="w-4 h-4" />
            <span className="hidden md:inline">{t.historyToggle}</span>
          </button>

          {/* Exit */}
          <button
            type="button"
            onClick={onLeaveRoom}
            title={t.exitTable}
            className="p-1.5 rounded-md bg-slate-800 hover:bg-rose-900/60 border border-slate-700 hover:border-rose-600/60 text-slate-300 hover:text-rose-200 transition"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* MIDDLE ROW: OVAL TABLE ARENA + COLLAPSIBLE HAND HISTORY */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* Oval Table Arena */}
        <main className="flex-1 min-w-0 h-full relative flex items-center justify-center p-2 md:p-3 overflow-hidden bg-[radial-gradient(circle_at_50%_45%,#121822_0%,#090c10_75%)]">
          {errorText && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-50 rounded-lg border border-red-500/50 bg-red-950/95 px-4 py-2 text-sm font-semibold text-red-200 shadow-lg">
              {errorText}
            </div>
          )}

          <div
            data-testid="poker-table-arena"
            className="relative w-full h-full max-w-[1180px] max-h-[670px]"
          >
            {/* Outer Rail & Dark Emerald Felt Oval */}
            <div className="absolute inset-x-[10%] inset-y-[12%] rounded-[999px] rail-outer p-3 md:p-4 shadow-table border border-slate-700/60">
              <div className="w-full h-full rounded-[999px] felt-surface relative border border-emerald-400/20 shadow-inner">
                {/* Inner subtle table rail ring */}
                <div className="absolute inset-4 md:inset-6 rounded-[999px] border border-emerald-300/10 pointer-events-none" />
              </div>
            </div>

            {/* CENTER POT + COMMUNITY CARDS + STATUS */}
            <div className="absolute left-1/2 top-[48%] -translate-x-1/2 -translate-y-1/2 z-20 flex flex-col items-center gap-2 pointer-events-none">
              {/* Pot Pills (Main Pot + Side Pots) */}
              <div className="flex flex-wrap items-center justify-center gap-1.5" data-testid="pot-display">
                {room.pots.length <= 1 ? (
                  <div className="px-3.5 py-1 rounded-full bg-[#090d12]/85 border border-emerald-400/35 shadow-md flex items-center gap-2">
                    <span className="text-xs uppercase tracking-wider font-semibold text-emerald-300/80">
                      {t.totalPot}
                    </span>
                    <span className="text-base xl:text-lg font-mono font-extrabold text-white">
                      {fmt(room.totalPot)}
                    </span>
                  </div>
                ) : (
                  room.pots.map((pot) => (
                    <div
                      key={pot.id}
                      className={`px-3 py-0.5 rounded-full bg-[#090d12]/88 border shadow-md flex items-center gap-1.5 ${
                        pot.isMain ? 'border-emerald-400/45' : 'border-amber-400/45'
                      }`}
                    >
                      <span className="text-xs font-semibold text-slate-300">
                        {pot.isMain ? t.mainPot : `${t.sidePot} ${pot.id}`}
                      </span>
                      <span className="text-sm font-mono font-extrabold text-white">
                        {fmt(pot.amount)}
                      </span>
                    </div>
                  ))
                )}
              </div>

              {/* 5 Community Card Slots */}
              <div className="flex items-center gap-1.5 md:gap-2" data-testid="community-cards">
                {[0, 1, 2, 3, 4].map((idx) => {
                  const code = room.communityCards[idx] ?? null;
                  if (!code) {
                    return (
                      <div
                        key={idx}
                        className="w-[52px] h-[74px] xl:w-16 xl:h-[88px] rounded-lg border border-emerald-300/15 bg-black/15"
                      />
                    );
                  }
                  return (
                    <PlayingCard
                      key={code}
                      code={code}
                      size="lg"
                      highlighted={winningCardSet.has(code)}
                    />
                  );
                })}
              </div>

              {/* Street / Winner / Countdown Pill */}
              <div className="flex items-center justify-center flex-wrap gap-2 text-[13px] font-semibold">
                <span className="px-2.5 py-0.5 rounded-full bg-black/45 text-emerald-200/90 border border-emerald-400/20">
                  {t.streets[room.street]}
                </span>

                {!isMatchEnded &&
                  room.street !== 'showdown' &&
                  room.streetRaiseCount >= room.maxRaisesPerStreet && (
                    <span
                      data-testid="street-cap-badge"
                      className="px-2.5 py-0.5 rounded-full bg-amber-950/90 text-amber-200 border border-amber-400/50 font-mono"
                    >
                      {t.streetCapBadge
                        .replace('{c}', String(room.streetRaiseCount))
                        .replace('{m}', String(room.maxRaisesPerStreet))}
                    </span>
                  )}

                {isMatchEnded ? (
                  <>
                    <span
                      data-testid="match-ended-banner"
                      className="px-3 py-0.5 rounded-full bg-rose-950/90 text-rose-200 border border-rose-400/50"
                    >
                      {t.matchEndedBanner.replace(
                        '{names}',
                        room.bustedPlayerNames.join(', ') || '-',
                      )}
                    </span>
                    {matchReviewSeconds !== null && (
                      <span
                        data-testid="match-review-countdown"
                        className="px-3 py-0.5 rounded-full bg-amber-950/90 text-amber-200 border border-amber-400/50 font-mono"
                      >
                        {t.matchReviewIn.replace('{n}', String(matchReviewSeconds))}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {room.isPaused && (
                      <span className="px-3 py-0.5 rounded-full bg-amber-500/20 text-amber-200 border border-amber-400/40">
                        {t.pausedBanner}
                      </span>
                    )}

                    {!room.isPaused && room.street === 'showdown' && nextHandSeconds !== null && (
                      <span
                        className={`px-3 py-0.5 rounded-full border font-mono ${
                          isRiverReview
                            ? 'bg-amber-950/90 text-amber-200 border-amber-400/50'
                            : 'bg-slate-900/85 text-slate-200 border-slate-600/60'
                        }`}
                      >
                        {nextHandSeconds > 0
                          ? (isRiverReview ? t.riverReviewIn : t.nextHandIn).replace(
                              '{n}',
                              String(nextHandSeconds),
                            )
                          : t.waitingNextHand}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* DEALER BUTTON PUCK (D) */}
            {buttonCoord && (
              <div
                style={{ left: `${buttonCoord.btnX}%`, top: `${buttonCoord.btnY}%` }}
                data-testid="dealer-button"
                className="absolute -translate-x-1/2 -translate-y-1/2 z-25 w-7 h-7 rounded-full bg-gradient-to-b from-white to-slate-200 text-slate-950 font-black text-[13px] flex items-center justify-center shadow-md border-2 border-amber-400 pointer-events-none"
              >
                D
              </div>
            )}

            {/* ALL PLAYER SEATS */}
            {room.players.map((p) => renderSeatPod(p))}
          </div>
        </main>

        {/* COLLAPSIBLE RIGHT PANEL: HAND HISTORY OR GTO SUBGAME COACH */}
        {rightPanel === 'history' && (
          <HandHistorySidebar
            events={room.handHistory}
            reviewableHandNumbers={reviewableHandNumSet}
            displayMode={displayMode}
            bigBlind={room.config.bigBlind}
            onOpenGtoReview={(handNum) => openCoachForHand(handNum)}
            onClose={() => setRightPanel('none')}
          />
        )}
        {rightPanel === 'coach' && (
          <GtoReviewDrawer
            reviewableHands={reviewableHands}
            initialHandNumber={coachTargetHand}
            displayMode={displayMode}
            bigBlind={room.config.bigBlind}
            onAnalyzeSpot={onAnalyzeSpot}
            onClose={() => setRightPanel('none')}
          />
        )}
      </div>

      {/* BOTTOM ACTION BAR (94px) */}
      <footer className="h-[94px] shrink-0 border-t border-slate-800 bg-[#0d1117] px-4 flex items-center justify-center z-40">
        {viewer?.isSittingOut ? (
          <div className="flex items-center gap-4">
            <span className="text-base text-slate-300 font-medium">{t.sittingOut}</span>
            <button
              type="button"
              onClick={onSitIn}
              className="px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-base transition"
            >
              {t.sitBackIn}
            </button>
          </div>
        ) : legal ? (
          <div className="w-full max-w-5xl flex flex-col gap-2" data-testid="action-controls">
            {/* Row 1: Quick-Sizing Presets + Slider + Numeric Input */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-bold uppercase tracking-wider text-amber-300 mr-1">
                  {t.yourTurn}
                </span>

                {canSubmitBetOrRaise ? (
                  <>
                    {[
                      { label: t.quickThirdPot, frac: 0.33 },
                      { label: t.quickHalfPot, frac: 0.5 },
                      { label: t.quickTwoThirdsPot, frac: 0.66 },
                      { label: t.quickPot, frac: 1.0 },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setBetTarget(computeQuickSizing(preset.frac))}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[13px] font-semibold text-slate-200 transition"
                      >
                        {preset.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setBetTarget(legal.maxRaiseTo)}
                      className="px-2.5 py-1 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-500/50 text-[13px] font-semibold text-rose-200 transition"
                    >
                      {t.quickAllIn}
                    </button>
                  </>
                ) : room.currentBet > 0 && !legal.callIsAllIn ? (
                  <span className="text-[13px] text-amber-300/90" data-testid="raise-blocked-hint">
                    {legal.raiseCapReached
                      ? t.raiseCapReachedHint.replace('{n}', String(room.maxRaisesPerStreet))
                      : t.betNotReopenedHint}
                  </span>
                ) : null}
              </div>

              {canModifyBet && (
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={legal.minRaiseTo}
                    max={legal.maxRaiseTo}
                    step={Math.max(1, room.smallBlind)}
                    value={betTarget}
                    onChange={(e) => setBetTarget(Number(e.target.value))}
                    className="w-36 md:w-48 accent-emerald-500 cursor-pointer"
                  />
                  <input
                    type="number"
                    min={legal.minRaiseTo}
                    max={legal.maxRaiseTo}
                    step={Math.max(1, room.smallBlind)}
                    value={betTarget}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v)) setBetTarget(v);
                    }}
                    onBlur={() =>
                      setBetTarget((v) => Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, Math.floor(v))))
                    }
                    className="w-28 rounded bg-[#090c10] border border-slate-700 px-2.5 py-1 text-sm font-mono font-bold text-white text-right focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              )}
            </div>

            {/* Row 2: Main Action Buttons */}
            <div className="flex items-center justify-center gap-3">
              {/* Fold */}
              <button
                type="button"
                data-testid="btn-fold"
                onClick={() => onAction({ type: 'fold' })}
                className="flex-1 max-w-[170px] py-2.5 rounded-lg bg-slate-800 hover:bg-rose-900/80 border border-slate-600 hover:border-rose-500 text-base font-bold text-slate-100 transition"
              >
                {t.actionFold}
              </button>

              {/* Check or Call */}
              {legal.canCheck ? (
                <button
                  type="button"
                  data-testid="btn-check"
                  onClick={() => onAction({ type: 'check' })}
                  className="flex-1 max-w-[200px] py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-base font-bold text-white shadow transition"
                >
                  {t.actionCheck}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="btn-call"
                  onClick={() => onAction({ type: 'call' })}
                  className="flex-1 max-w-[230px] py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-base font-bold text-white shadow transition"
                >
                  {legal.callIsAllIn
                    ? `${t.actionAllIn} (${fmt(legal.callAmount)})`
                    : `${t.actionCall} ${fmt(legal.callAmount)}`}
                </button>
              )}

              {/* Bet / Raise / All-In */}
              {canSubmitBetOrRaise && (
                <button
                  type="button"
                  data-testid="btn-raise"
                  onClick={() => {
                    const clamped = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, Math.floor(betTarget)));
                    if (clamped >= legal.maxRaiseTo) {
                      onAction({ type: 'allin' });
                    } else {
                      onAction({ type: legal.canBet ? 'bet' : 'raise', amount: clamped });
                    }
                  }}
                  className="flex-1 max-w-[260px] py-2.5 rounded-lg bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-base font-bold text-white shadow transition"
                >
                  {betTarget >= legal.maxRaiseTo
                    ? `${t.actionAllIn} ${fmt(legal.maxRaiseTo)}`
                    : legal.canBet
                      ? `${t.actionBet} ${fmt(betTarget)}`
                      : `${t.actionRaiseTo} ${fmt(betTarget)}`}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3 text-[15px] text-slate-300 font-medium">
            {isMatchEnded ? (
              <>
                <span className="text-rose-200 font-semibold">
                  {t.matchEndedBanner.replace(
                    '{names}',
                    room.bustedPlayerNames.join(', ') || '-',
                  )}
                </span>
                {matchReviewSeconds !== null && (
                  <span className="text-amber-200 font-mono">
                    {t.matchReviewIn.replace('{n}', String(matchReviewSeconds))}
                  </span>
                )}
                {reviewableHandNumSet.has(room.handNumber) && (
                  <button
                    type="button"
                    data-testid="btn-analyze-current-hand"
                    onClick={() => openCoachForHand(room.handNumber)}
                    className="px-3.5 py-2 rounded-lg bg-sky-600/25 hover:bg-sky-600/40 border border-sky-400/60 text-sky-200 font-bold text-sm flex items-center gap-1.5 transition"
                  >
                    <Cpu className="w-4 h-4" />
                    <span>{t.gtoAnalyzeHandBtn}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="btn-recreate-room"
                  onClick={onLeaveRoom}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm shadow transition"
                >
                  {t.recreateRoomBtn}
                </button>
              </>
            ) : actingPlayer ? (
              <span>{t.waitingForTurn.replace('{name}', actingPlayer.name)}</span>
            ) : room.isPaused ? (
              <span className="text-amber-300">{t.pausedBanner}</span>
            ) : isRiverReview && nextHandSeconds !== null && nextHandSeconds > 0 ? (
              <>
                <span className="text-amber-200 font-mono">
                  {t.riverReviewIn.replace('{n}', String(nextHandSeconds))}
                </span>
                {reviewableHandNumSet.has(room.handNumber) && (
                  <button
                    type="button"
                    data-testid="btn-analyze-current-hand"
                    onClick={() => openCoachForHand(room.handNumber)}
                    className="px-3.5 py-2 rounded-lg bg-sky-600/25 hover:bg-sky-600/40 border border-sky-400/60 text-sky-200 font-bold text-sm flex items-center gap-1.5 transition"
                  >
                    <Cpu className="w-4 h-4" />
                    <span>{t.gtoAnalyzeHandBtn}</span>
                  </button>
                )}
                {isHost && (
                  <button
                    type="button"
                    data-testid="btn-next-hand-now"
                    onClick={onNextHandNow}
                    className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm shadow transition"
                  >
                    {t.nextHandNowBtn}
                  </button>
                )}
              </>
            ) : (
              <span>{t.waitingNextHand}</span>
            )}
          </div>
        )}
      </footer>
    </div>
  );
};
