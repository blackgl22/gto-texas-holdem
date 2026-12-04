import React, { useEffect, useMemo, useState } from 'react';
import { DEFAULT_BOT_DIFFICULTY } from '@gto/shared';
import type { NetworkEndpoint, SanitizedRoomState } from '@gto/shared';
import { Check, Copy, Link2, LogOut, Network, Play, RefreshCw, Users, Wifi } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';

interface WaitingLobbyProps {
  room: SanitizedRoomState;
  onStartGame: () => void;
  onLeaveRoom: () => void;
  onRefreshNetwork?: () => void;
}

export const WaitingLobby: React.FC<WaitingLobbyProps> = ({
  room,
  onStartGame,
  onLeaveRoom,
  onRefreshNetwork,
}) => {
  const { t } = useI18n();
  const [copiedKey, setCopiedKey] = useState<'code' | 'link' | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const isHost = room.viewerPlayerId === room.hostPlayerId;
  const humans = room.players.filter((p) => !p.isBot);
  const isTableSeatsFull = humans.length >= room.config.tableSize;

  const endpoints = useMemo<NetworkEndpoint[]>(() => {
    if (room.networkEndpoints && room.networkEndpoints.length > 0) {
      return room.networkEndpoints;
    }
    return room.lanUrls.map((url) => ({
      url,
      address: url.replace(/^https?:\/\//, '').split(':')[0] || url,
      interfaceName: 'LAN',
      kind: 'lan',
    }));
  }, [room.networkEndpoints, room.lanUrls]);

  const isLocalBrowser =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  const defaultBase = isLocalBrowser
    ? endpoints[0]?.url || window.location.origin
    : window.location.origin;

  const [selectedBase, setSelectedBase] = useState<string>(defaultBase);

  useEffect(() => {
    if (!isLocalBrowser) {
      setSelectedBase(window.location.origin);
      return;
    }
    const stillExists = endpoints.some((ep) => ep.url === selectedBase);
    if (!stillExists) {
      setSelectedBase(endpoints[0]?.url || window.location.origin);
    }
  }, [endpoints, isLocalBrowser, selectedBase]);

  const inviteUrl = `${selectedBase}/?room=${room.roomCode}`;

  const copyText = async (text: string, key: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const input = document.createElement('input');
      input.value = text;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const handleRefresh = () => {
    if (!onRefreshNetwork) return;
    setIsRefreshing(true);
    onRefreshNetwork();
    setTimeout(() => setIsRefreshing(false), 600);
  };

  const formatEndpointLabel = (ep: NetworkEndpoint) => {
    if (ep.kind === 'custom') return `${t.customUrlTag} · ${ep.address}`;
    if (ep.kind === 'virtual_lan') {
      return `${ep.provider || t.virtualLanTag} · ${ep.address}`;
    }
    return `${t.localLanTag} · ${ep.address}`;
  };

  return (
    <div className="min-h-screen w-full bg-[#090c10] text-slate-100 flex flex-col">
      <header className="w-full border-b border-slate-800 bg-[#0d1117] px-6 py-3.5 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-bold text-white">{t.waitingLobbyTitle}</h1>
          <span className="px-3 py-1 rounded-md bg-slate-800 border border-slate-700 text-sm font-mono text-emerald-400">
            {room.config.tableSize}P · {room.config.stackDepth}BB · {room.smallBlind}/{room.config.bigBlind} ·{' '}
            {t.difficultyLabels[room.config.botDifficulty ?? DEFAULT_BOT_DIFFICULTY]} ·{' '}
            {room.config.allowTopUp === false ? t.topUpOffTag : t.topUpBtn}
          </span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onLeaveRoom}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm font-semibold text-slate-300 transition"
          >
            <LogOut className="w-4 h-4" />
            {t.leaveRoom}
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-[#11161f] p-6 md:p-7 space-y-6 shadow-2xl">
          {/* Room Code & Share Link */}
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs uppercase tracking-wider text-emerald-300/80 font-semibold">
                  {t.roomCode}
                </div>
                <div
                  data-testid="lobby-room-code"
                  className="text-4xl font-mono font-extrabold tracking-[0.28em] text-white mt-0.5"
                >
                  {room.roomCode}
                </div>
              </div>
              <button
                type="button"
                onClick={() => copyText(room.roomCode, 'code')}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-sm font-semibold text-white transition"
              >
                {copiedKey === 'code' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                {copiedKey === 'code' ? t.copied : t.copyCode}
              </button>
            </div>

            <div className="pt-2.5 border-t border-emerald-500/20 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-slate-300">{t.lanShareHint}</span>
                {isHost && onRefreshNetwork && (
                  <button
                    type="button"
                    onClick={handleRefresh}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-900/80 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-300 transition shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-emerald-400' : ''}`} />
                    {t.refreshNetworkBtn}
                  </button>
                )}
              </div>

              {endpoints.length > 0 && (
                <div className="flex flex-wrap gap-2" data-testid="network-endpoint-selector">
                  {endpoints.map((ep) => {
                    const active = selectedBase === ep.url;
                    const isVirtual = ep.kind === 'virtual_lan' || ep.kind === 'custom';
                    return (
                      <button
                        key={ep.url}
                        type="button"
                        onClick={() => setSelectedBase(ep.url)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-mono transition ${
                          active
                            ? isVirtual
                              ? 'bg-sky-500/20 border-sky-400 text-sky-200'
                              : 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                            : 'bg-[#090d12] border-slate-700/80 text-slate-400 hover:text-slate-200 hover:border-slate-500'
                        }`}
                      >
                        {isVirtual ? (
                          <Network className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Wifi className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{formatEndpointLabel(ep)}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded-lg bg-[#090d12] border border-slate-800 px-3.5 py-2.5 text-sm text-emerald-300 font-mono">
                  {inviteUrl}
                </code>
                <button
                  type="button"
                  onClick={() => copyText(inviteUrl, 'link')}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-semibold text-white transition shrink-0"
                >
                  {copiedKey === 'link' ? <Check className="w-4 h-4" /> : <Link2 className="w-4 h-4" />}
                  {copiedKey === 'link' ? t.copied : t.copyLanLink}
                </button>
              </div>

              {isHost && <p className="text-[13px] text-slate-400 leading-relaxed">{t.virtualLanTip}</p>}
            </div>
          </div>

          {/* Seated Humans */}
          <div className="space-y-3">
            <div className="flex items-center justify-between text-sm font-semibold text-slate-200">
              <span className="flex items-center gap-1.5">
                <Users className="w-4 h-4 text-emerald-400" />
                {t.seatedHumans}
              </span>
              <span className="font-mono text-emerald-400">
                {humans.length} / {room.config.humanCount}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {humans.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-lg border border-slate-700/80 bg-[#0b0f16] px-4 py-3"
                >
                  <span className="text-base font-semibold text-white truncate">{p.name}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {p.isHost && (
                      <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 text-xs font-bold">
                        {t.hostTag}
                      </span>
                    )}
                    {p.id === room.viewerPlayerId && (
                      <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-xs font-bold">
                        {t.youTag}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <p className="text-sm text-slate-400 leading-relaxed">
              {isTableSeatsFull ? t.autoBotFillFullHint : t.autoBotFillHint}
            </p>
          </div>

          {/* Start Action */}
          {isHost ? (
            <button
              type="button"
              onClick={onStartGame}
              data-testid="btn-start-table"
              className="w-full py-3.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-base flex items-center justify-center gap-2 shadow-lg transition"
            >
              <Play className="w-4 h-4 fill-white" />
              {isTableSeatsFull ? t.startTableFullBtn : t.startTableBtn}
            </button>
          ) : (
            <div className="w-full py-3.5 rounded-xl border border-slate-700 bg-slate-900/80 text-center text-base text-slate-300">
              {t.waitingForHost}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
