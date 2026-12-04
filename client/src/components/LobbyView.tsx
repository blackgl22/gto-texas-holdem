import React, { useState } from 'react';
import {
  ALLOWED_BIG_BLINDS,
  ALLOWED_BOT_DIFFICULTIES,
  ALLOWED_HUMAN_COUNTS,
  ALLOWED_STACK_DEPTHS,
  ALLOWED_TABLE_SIZES,
  ALLOWED_TURN_TIMERS,
  DEFAULT_BOT_DIFFICULTY,
} from '@gto/shared';
import type {
  BigBlind,
  BotDifficulty,
  HumanCount,
  RoomConfig,
  StackDepth,
  TableSize,
  TurnTimerSeconds,
} from '@gto/shared';
import { Cpu, ShieldCheck, Spade, Users } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';

interface LobbyViewProps {
  initialRoomCode: string;
  initialConfig?: RoomConfig;
  isConnected: boolean;
  isSubmitting: boolean;
  errorText: string | null;
  onCreateRoom: (nickname: string, config: RoomConfig) => void;
  onJoinRoom: (roomCode: string, nickname: string) => void;
}

export const LobbyView: React.FC<LobbyViewProps> = ({
  initialRoomCode,
  initialConfig,
  isConnected,
  isSubmitting,
  errorText,
  onCreateRoom,
  onJoinRoom,
}) => {
  const { t } = useI18n();
  const [mode, setMode] = useState<'create' | 'join'>(initialRoomCode ? 'join' : 'create');
  const [nickname, setNickname] = useState<string>(() => {
    try {
      return localStorage.getItem('gto_holdem_nickname') || 'Hero';
    } catch {
      return 'Hero';
    }
  });
  const [roomCode, setRoomCode] = useState<string>(initialRoomCode);

  const [tableSize, setTableSize] = useState<TableSize>(initialConfig?.tableSize ?? 6);
  const [humanCount, setHumanCount] = useState<HumanCount>(initialConfig?.humanCount ?? 1);
  const [stackDepth, setStackDepth] = useState<StackDepth>(initialConfig?.stackDepth ?? 100);
  const [bigBlind, setBigBlind] = useState<BigBlind>(initialConfig?.bigBlind ?? 20);
  const [turnTimerSeconds, setTurnTimerSeconds] = useState<TurnTimerSeconds>(
    initialConfig?.turnTimerSeconds ?? 0,
  );
  const [botDifficulty, setBotDifficulty] = useState<BotDifficulty>(
    initialConfig?.botDifficulty ?? DEFAULT_BOT_DIFFICULTY,
  );
  const [allowTopUp, setAllowTopUp] = useState<boolean>(initialConfig?.allowTopUp ?? true);

  const smallBlind = bigBlind / 2;
  const startingChips = stackDepth * bigBlind;

  const persistNickname = (val: string) => {
    setNickname(val);
    try {
      localStorage.setItem('gto_holdem_nickname', val);
    } catch {
      // ignore
    }
  };

  const handleSubmitCreate = (e: React.FormEvent) => {
    e.preventDefault();
    onCreateRoom(nickname, {
      tableSize,
      humanCount,
      stackDepth,
      bigBlind,
      turnTimerSeconds: humanCount === 1 ? 0 : turnTimerSeconds,
      botDifficulty,
      allowTopUp,
    });
  };

  const handleSubmitJoin = (e: React.FormEvent) => {
    e.preventDefault();
    onJoinRoom(roomCode, nickname);
  };

  return (
    <div className="min-h-screen w-full bg-[#090c10] text-slate-100 flex flex-col">
      {/* Top Navbar */}
      <header className="w-full border-b border-slate-800/80 bg-[#0d1117]/95 px-6 py-3.5 flex items-center justify-between">
        <div className="flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-700 flex items-center justify-center shadow-lg shadow-emerald-950/60">
            <Spade className="w-5 h-5 text-white fill-white" />
          </div>
          <div>
            <h1 className="text-lg font-bold tracking-tight text-white leading-tight">
              {t.appTitle}
            </h1>
            <p className="text-sm text-slate-400 leading-tight mt-0.5">{t.appSubtitle}</p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="hidden lg:flex items-center gap-2 text-xs font-medium">
            <span className="px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
              {t.badgeCashGame}
            </span>
            <span className="px-3 py-1 rounded-full bg-sky-500/10 border border-sky-500/30 text-sky-300 flex items-center gap-1">
              <Cpu className="w-3.5 h-3.5" /> {t.badgeGtoBots}
            </span>
            <span className="px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5" /> {t.badgeAntiCheat}
            </span>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 flex items-center justify-center p-4 md:p-8">
        <div className="w-full max-w-3xl rounded-2xl border border-slate-800 bg-[#11161f] shadow-2xl overflow-hidden">
          {/* Mode Tabs */}
          <div className="grid grid-cols-2 border-b border-slate-800 bg-[#0d1118]">
            <button
              type="button"
              onClick={() => setMode('create')}
              data-testid="tab-create"
              className={`py-4 text-base font-semibold transition border-b-2 ${
                mode === 'create'
                  ? 'border-emerald-500 text-emerald-400 bg-emerald-500/5'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.createTable}
            </button>
            <button
              type="button"
              onClick={() => setMode('join')}
              data-testid="tab-join"
              className={`py-4 text-base font-semibold transition border-b-2 ${
                mode === 'join'
                  ? 'border-emerald-500 text-emerald-400 bg-emerald-500/5'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.joinTable}
            </button>
          </div>

          <div className="p-6 md:p-7 space-y-5">
            {errorText && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-[15px] text-red-300">
                {errorText}
              </div>
            )}

            {/* Shared Nickname Field */}
            <div>
              <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                {t.yourNickname}
              </label>
              <input
                type="text"
                value={nickname}
                maxLength={18}
                onChange={(e) => persistNickname(e.target.value)}
                placeholder={t.nicknamePlaceholder}
                data-testid="input-nickname"
                className="w-full rounded-lg border border-slate-700 bg-[#0a0d13] px-4 py-3 text-base text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>

            {mode === 'create' ? (
              <form onSubmit={handleSubmitCreate} className="space-y-5">
                {/* Table Size & Human Count */}
                <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                  <div className="md:col-span-5">
                    <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                      {t.tableSize}
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      {ALLOWED_TABLE_SIZES.map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          data-testid={`size-${sz}`}
                          onClick={() => setTableSize(sz)}
                          className={`py-2.5 px-2 rounded-lg text-[15px] font-bold border transition whitespace-nowrap ${
                            tableSize === sz
                              ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                              : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          {sz} {t.playersSuffix}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="md:col-span-7">
                    <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                      {t.humanPlayers}
                    </label>
                    <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                      {ALLOWED_HUMAN_COUNTS.map((cnt) => (
                        <button
                          key={cnt}
                          type="button"
                          data-testid={`humans-${cnt}`}
                          onClick={() => setHumanCount(cnt)}
                          className={`py-2.5 rounded-lg text-[15px] font-bold border transition flex items-center justify-center gap-1.5 ${
                            humanCount === cnt
                              ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                              : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          <Users className="w-4 h-4 shrink-0" />
                          {cnt}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <p className="text-[13px] text-slate-400 -mt-1.5 leading-relaxed">
                  {humanCount === 1 ? t.humanSoloHint : t.humanMultiHint}
                </p>

                {/* Stack Depth & Turn Timer */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                      {t.startingStack}
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      {ALLOWED_STACK_DEPTHS.map((depth) => (
                        <button
                          key={depth}
                          type="button"
                          data-testid={`stack-${depth}`}
                          onClick={() => setStackDepth(depth)}
                          className={`py-2.5 rounded-lg text-[15px] font-bold border transition ${
                            stackDepth === depth
                              ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                              : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          {depth} BB
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                      {t.turnTimer}
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      {ALLOWED_TURN_TIMERS.map((sec) => {
                        const disabled = humanCount === 1;
                        const active = (disabled ? 0 : turnTimerSeconds) === sec;
                        return (
                          <button
                            key={sec}
                            type="button"
                            disabled={disabled}
                            onClick={() => setTurnTimerSeconds(sec)}
                            className={`py-2.5 rounded-lg text-[15px] font-bold border transition ${
                              disabled
                                ? 'bg-[#0a0d13]/50 border-slate-800 text-slate-600 cursor-not-allowed'
                                : active
                                  ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                                  : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                            }`}
                          >
                            {sec === 0 ? t.timerOff : t.timerSeconds.replace('{n}', String(sec))}
                          </button>
                        );
                      })}
                    </div>
                    {humanCount === 1 && (
                      <p className="text-xs text-slate-500 mt-1.5">{t.timerSoloDisabled}</p>
                    )}
                  </div>
                </div>

                {/* AI Difficulty */}
                <div>
                  <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                    {t.botDifficulty}
                  </label>
                  <div className="grid grid-cols-4 gap-2">
                    {ALLOWED_BOT_DIFFICULTIES.map((diff) => {
                      const active = botDifficulty === diff;
                      const activeStyle =
                        diff === 'easy'
                          ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                          : diff === 'medium'
                            ? 'bg-sky-600/20 border-sky-500 text-sky-300'
                            : diff === 'hard'
                              ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                              : 'bg-rose-600/20 border-rose-500 text-rose-300';
                      return (
                        <button
                          key={diff}
                          type="button"
                          data-testid={`difficulty-${diff}`}
                          onClick={() => setBotDifficulty(diff)}
                          className={`py-2.5 rounded-lg text-[15px] font-bold border transition ${
                            active
                              ? activeStyle
                              : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          {t.difficultyLabels[diff]}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[13px] text-slate-400 mt-2 leading-relaxed">
                    {t.difficultyHints[botDifficulty]}
                  </p>
                </div>

                {/* One-Click Top-Up Switch */}
                <div>
                  <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                    {t.allowTopUpLabel}
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="topup-on"
                      onClick={() => setAllowTopUp(true)}
                      className={`py-2.5 px-3 rounded-lg text-[15px] font-bold border transition ${
                        allowTopUp
                          ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                          : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      {t.allowTopUpOn}
                    </button>
                    <button
                      type="button"
                      data-testid="topup-off"
                      onClick={() => setAllowTopUp(false)}
                      className={`py-2.5 px-3 rounded-lg text-[15px] font-bold border transition ${
                        !allowTopUp
                          ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                          : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      {t.allowTopUpOff}
                    </button>
                  </div>
                  <p className="text-[13px] text-slate-400 mt-2 leading-relaxed">
                    {allowTopUp ? t.allowTopUpOnHint : t.allowTopUpOffHint}
                  </p>
                </div>

                {/* Big Blind */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-sm font-semibold uppercase tracking-wider text-slate-300">
                      {t.bigBlind}
                    </label>
                    <span className="text-sm font-mono text-emerald-400">
                      {t.blindsSummary}: {smallBlind}/{bigBlind} · {startingChips.toLocaleString()}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 sm:grid-cols-7 gap-2">
                    {ALLOWED_BIG_BLINDS.map((bb) => (
                      <button
                        key={bb}
                        type="button"
                        data-testid={`bb-${bb}`}
                        onClick={() => setBigBlind(bb)}
                        className={`py-2.5 rounded-lg text-sm font-bold font-mono border transition ${
                          bigBlind === bb
                            ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                            : 'bg-[#0a0d13] border-slate-700/80 text-slate-300 hover:border-slate-500'
                        }`}
                      >
                        {bb}
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={!isConnected || isSubmitting}
                  data-testid="btn-create-submit"
                  className="w-full py-3.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-base shadow-lg shadow-emerald-950/60 transition"
                >
                  {humanCount === 1 ? t.launchSoloNow : t.createRoomLobby}
                </button>
              </form>
            ) : (
              <form onSubmit={handleSubmitJoin} className="space-y-5">
                <div>
                  <label className="block text-sm font-semibold uppercase tracking-wider text-slate-300 mb-2">
                    {t.roomCodeLabel}
                  </label>
                  <input
                    type="text"
                    value={roomCode}
                    maxLength={6}
                    onChange={(e) => setRoomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                    placeholder={t.roomCodePlaceholder}
                    data-testid="input-room-code"
                    className="w-full rounded-lg border border-slate-700 bg-[#0a0d13] px-4 py-3.5 text-center text-3xl font-mono font-bold tracking-[0.35em] text-emerald-300 placeholder-slate-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                </div>

                <button
                  type="submit"
                  disabled={!isConnected || isSubmitting}
                  data-testid="btn-join-submit"
                  className="w-full py-3.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-base shadow-lg shadow-emerald-950/60 transition"
                >
                  {t.joinRoomBtn}
                </button>
              </form>
            )}

            <p className="text-[13px] text-slate-400 border-t border-slate-800/80 pt-3.5 leading-relaxed">
              {t.gtoDisclaimer}
            </p>
          </div>
        </div>
      </main>
    </div>
  );
};
