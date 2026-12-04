import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatChipsOrBB } from '@gto/shared';
import type {
  ActionType,
  AnalyzeSpotPayload,
  AnalyzeSpotResult,
  CoachVerdict,
  GtoCoachActionBreakdown,
  GtoMatrixCell,
  GtoSpotAnalysis,
  ReviewableHandSummary,
  ReviewableSpotSummary,
} from '@gto/shared';
import { Cpu, Loader2, Sparkles, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { DisplayMode } from '../i18n/translations';
import { PlayingCard } from './PlayingCard';

interface GtoReviewDrawerProps {
  reviewableHands: ReviewableHandSummary[];
  initialHandNumber: number | null;
  displayMode: DisplayMode;
  bigBlind: number;
  onAnalyzeSpot: (payload: AnalyzeSpotPayload) => Promise<AnalyzeSpotResult>;
  onClose: () => void;
}

function getActionHexColor(
  action: GtoCoachActionBreakdown,
  aggressiveRank: number,
): string {
  switch (action.kind) {
    case 'fold':
      return '#334155'; // Slate
    case 'check':
      return '#0284c7'; // Sky
    case 'call':
      return '#059669'; // Emerald
    case 'allin':
      return '#e11d48'; // Rose
    case 'bet':
    case 'raise':
      if (aggressiveRank === 0) return '#d97706'; // Amber (small sizing)
      if (aggressiveRank === 1) return '#ea580c'; // Orange (medium/large sizing)
      return '#dc2626'; // Crimson (overbet / raise)
  }
}

function buildCellGradient(
  cell: GtoMatrixCell,
  actionColors: readonly string[],
): string | undefined {
  if (cell.priorWeight < 0.025 || cell.frequencies.length === 0) {
    return undefined;
  }
  const sum = cell.frequencies.reduce((a, b) => a + b, 0);
  if (sum <= 1e-4) return undefined;

  const stops: string[] = [];
  let cursor = 0;
  for (let i = 0; i < cell.frequencies.length; i++) {
    const pct = (cell.frequencies[i] / sum) * 100;
    if (pct <= 0.15) continue;
    const next = Math.min(100, cursor + pct);
    const col = actionColors[i] ?? '#475569';
    stops.push(`${col} ${cursor.toFixed(1)}% ${next.toFixed(1)}%`);
    cursor = next;
  }
  if (stops.length === 0) return undefined;
  if (cursor < 99.9) {
    const lastCol = actionColors[actionColors.length - 1] ?? '#475569';
    stops.push(`${lastCol} ${cursor.toFixed(1)}% 100%`);
  }
  return `linear-gradient(to right, ${stops.join(', ')})`;
}

function getVerdictBadgeClasses(verdict: CoachVerdict): string {
  switch (verdict) {
    case 'optimal':
      return 'bg-emerald-500/20 text-emerald-200 border-emerald-400/60';
    case 'good':
      return 'bg-teal-500/20 text-teal-200 border-teal-400/50';
    case 'inaccuracy':
      return 'bg-amber-500/20 text-amber-200 border-amber-400/60';
    case 'mistake':
      return 'bg-orange-500/20 text-orange-200 border-orange-400/60';
    case 'blunder':
      return 'bg-rose-500/25 text-rose-200 border-rose-400/70';
    case 'range_only':
      return 'bg-slate-700/50 text-slate-200 border-slate-500/50';
  }
}

export const GtoReviewDrawer: React.FC<GtoReviewDrawerProps> = ({
  reviewableHands,
  initialHandNumber,
  displayMode,
  bigBlind,
  onAnalyzeSpot,
  onClose,
}) => {
  const { t } = useI18n();
  const analysisCacheRef = useRef<Map<string, GtoSpotAnalysis>>(new Map());

  const [selectedHandNum, setSelectedHandNum] = useState<number | null>(() => {
    if (initialHandNumber && reviewableHands.some((h) => h.handNumber === initialHandNumber)) {
      return initialHandNumber;
    }
    const firstWithSpots = reviewableHands.find((h) => h.spots.length > 0);
    return firstWithSpots?.handNumber ?? reviewableHands[0]?.handNumber ?? null;
  });

  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [analysis, setAnalysis] = useState<GtoSpotAnalysis | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [inspectedHandKey, setInspectedHandKey] = useState<string | null>(null);

  // Sync if caller triggers opening a specific hand (e.g. from River Review button or HandHistory)
  useEffect(() => {
    if (initialHandNumber && reviewableHands.some((h) => h.handNumber === initialHandNumber)) {
      setSelectedHandNum(initialHandNumber);
    } else if (
      selectedHandNum === null &&
      reviewableHands.length > 0
    ) {
      const firstWithSpots = reviewableHands.find((h) => h.spots.length > 0);
      setSelectedHandNum(firstWithSpots?.handNumber ?? reviewableHands[0].handNumber);
    }
  }, [initialHandNumber, reviewableHands]);

  const selectedHand = useMemo(
    () => reviewableHands.find((h) => h.handNumber === selectedHandNum) ?? reviewableHands[0] ?? null,
    [reviewableHands, selectedHandNum],
  );

  // Auto-select viewer's first postflop spot (or first spot overall) whenever selectedHand changes
  useEffect(() => {
    if (!selectedHand || selectedHand.spots.length === 0) {
      setSelectedSeq(null);
      setAnalysis(null);
      setErrorMsg(null);
      return;
    }
    if (selectedSeq !== null && selectedHand.spots.some((s) => s.seq === selectedSeq)) {
      return;
    }
    const viewerSpot = selectedHand.spots.find((s) => s.isViewer);
    setSelectedSeq((viewerSpot ?? selectedHand.spots[0]).seq);
  }, [selectedHand]);

  // Fetch / load cached GTO spot analysis whenever `(selectedHand.handNumber, selectedSeq)` changes
  useEffect(() => {
    if (!selectedHand || selectedSeq === null) return;
    const handNumber = selectedHand.handNumber;
    const cacheKey = `${handNumber}:${selectedSeq}`;
    const cached = analysisCacheRef.current.get(cacheKey);
    if (cached) {
      setAnalysis(cached);
      setInspectedHandKey(cached.actorCanonicalHand ?? 'AA');
      setErrorMsg(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setErrorMsg(null);

    onAnalyzeSpot({ handNumber, seq: selectedSeq })
      .then((res) => {
        if (cancelled) return;
        setIsLoading(false);
        if (!res.ok || !res.analysis) {
          const translated = res.errorCode ? t.errors[res.errorCode] : null;
          setErrorMsg(translated || res.errorMessage || 'Failed to analyze spot');
          return;
        }
        analysisCacheRef.current.set(cacheKey, res.analysis);
        setAnalysis(res.analysis);
        setInspectedHandKey(res.analysis.actorCanonicalHand ?? 'AA');
      })
      .catch((err) => {
        if (cancelled) return;
        setIsLoading(false);
        setErrorMsg(err instanceof Error ? err.message : 'Network error');
      });

    return () => {
      cancelled = true;
    };
  }, [selectedHand?.handNumber, selectedSeq]);

  const fmt = (chips: number) => formatChipsOrBB(Math.round(chips), bigBlind, displayMode);

  const fmtSignedEv = (evChips: number): string => {
    if (displayMode === 'bb') {
      const bbVal = evChips / Math.max(1, bigBlind);
      return `${bbVal >= 0 ? '+' : ''}${bbVal.toFixed(2)} BB`;
    }
    const rounded = Math.round(evChips);
    return `${rounded >= 0 ? '+' : ''}${rounded.toLocaleString()}`;
  };

  const formatActionLabel = (kind: ActionType, label: string, totalBet: number): string => {
    const base = t.actionShort[kind];
    if (kind === 'fold' || kind === 'check' || kind === 'call') return base;
    if (kind === 'allin') return `${base} (${fmt(totalBet)})`;
    if (label.startsWith('raise_')) {
      return `${base} ${fmt(totalBet)}`;
    }
    return `${base} ${label} (${fmt(totalBet)})`;
  };

  const formatSpotPillAction = (spot: ReviewableSpotSummary): string => {
    const base = t.actionShort[spot.chosenAction];
    if (spot.chosenAction === 'fold' || spot.chosenAction === 'check') return base;
    if (spot.chosenAction === 'call') return `${base} ${fmt(spot.deltaAmount)}`;
    return `${base} ${fmt(spot.chosenTotalStreetBet)}`;
  };

  const actionColors = useMemo(() => {
    if (!analysis) return [];
    let aggRank = 0;
    return analysis.actions.map((act) => {
      const col = getActionHexColor(act, aggRank);
      if (act.kind === 'bet' || act.kind === 'raise') aggRank++;
      return col;
    });
  }, [analysis]);

  const inspectedCell = useMemo(() => {
    if (!analysis) return null;
    const targetKey = inspectedHandKey ?? analysis.actorCanonicalHand ?? 'AA';
    return analysis.matrix169.find((c) => c.handKey === targetKey) ?? analysis.matrix169[0] ?? null;
  }, [analysis, inspectedHandKey]);

  return (
    <aside
      data-testid="gto-review-drawer"
      className="w-[416px] xl:w-[464px] shrink-0 h-full border-l border-slate-800 bg-[#0b0f16] flex flex-col z-30"
    >
      {/* Drawer Header */}
      <div className="px-4 py-3 border-b border-slate-800 bg-[#0d121b] flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-bold tracking-wide text-white">
          <div className="w-6 h-6 rounded-md bg-gradient-to-br from-emerald-500 to-cyan-600 flex items-center justify-center shadow">
            <Cpu className="w-3.5 h-3.5 text-white" />
          </div>
          <span>{t.gtoCoachTitle}</span>
          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10.5px] font-mono text-emerald-300">
            WASM SIMD
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition"
          aria-label="Close GTO Coach"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-3">
        {reviewableHands.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-6 text-center space-y-2 my-6">
            <Sparkles className="w-7 h-7 text-emerald-400 mx-auto opacity-80" />
            <p className="text-sm text-slate-300 leading-relaxed">{t.gtoEmptyHands}</p>
          </div>
        ) : (
          <>
            {/* 1. Completed Hand Selector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400 font-semibold">
                <span>{t.gtoSelectHandLabel}</span>
                {selectedHand && (
                  <span className="font-mono text-slate-400">
                    {t.gtoSpotsCount.replace('{n}', String(selectedHand.spots.length))}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                {reviewableHands.map((h) => {
                  const active = selectedHand?.handNumber === h.handNumber;
                  const hasSpots = h.spots.length > 0;
                  return (
                    <button
                      key={h.handNumber}
                      type="button"
                      data-testid={`coach-hand-${h.handNumber}`}
                      onClick={() => {
                        setSelectedHandNum(h.handNumber);
                        setSelectedSeq(null);
                      }}
                      className={`px-2.5 py-1 rounded-md text-xs font-mono font-bold border transition shrink-0 flex items-center gap-1.5 ${
                        active
                          ? 'bg-emerald-600/25 border-emerald-400 text-emerald-200'
                          : hasSpots
                            ? 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200'
                            : 'bg-slate-900/50 border-slate-800 text-slate-500'
                      }`}
                    >
                      <span>#{h.handNumber}</span>
                      {h.viewerPosition && (
                        <span className="text-[10.5px] text-slate-400">{h.viewerPosition}</span>
                      )}
                      <span
                        className={`px-1 rounded text-[10px] ${
                          hasSpots ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'
                        }`}
                      >
                        {h.spots.length}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Spot Timeline Pills */}
            {!selectedHand || selectedHand.spots.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-xs text-slate-400 leading-relaxed text-center">
                {t.gtoNoPostflopSpots}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  {selectedHand.spots.map((spot) => {
                    const isSelected = spot.seq === selectedSeq;
                    return (
                      <button
                        key={spot.seq}
                        type="button"
                        data-testid={`coach-spot-${spot.seq}`}
                        onClick={() => setSelectedSeq(spot.seq)}
                        className={`px-2.5 py-1.5 rounded-lg border text-left transition shrink-0 ${
                          isSelected
                            ? 'bg-sky-600/25 border-sky-400 text-white shadow'
                            : 'bg-slate-900/90 hover:bg-slate-800 border-slate-700/80 text-slate-300'
                        }`}
                      >
                        <div className="flex items-center gap-1 text-[10.5px] font-bold uppercase">
                          <span className="text-sky-300">{t.streets[spot.street]}</span>
                          <span>·</span>
                          <span className="text-amber-300">{spot.actorPosition}</span>
                          {spot.isViewer && (
                            <span className="px-1 rounded bg-emerald-500/25 text-emerald-300 text-[9.5px]">
                              {t.gtoHeroBadge}
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] font-mono font-semibold mt-0.5 whitespace-nowrap">
                          {formatSpotPillAction(spot)}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* 3. Loading / Error / Analysis Content */}
                {isLoading ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/50 py-12 px-4 flex flex-col items-center justify-center gap-3">
                    <Loader2 className="w-6 h-6 text-emerald-400 animate-spin" />
                    <span className="text-xs font-mono text-slate-300">{t.gtoSolvingSpinner}</span>
                  </div>
                ) : errorMsg ? (
                  <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-3.5 text-xs text-rose-200">
                    {errorMsg}
                  </div>
                ) : analysis ? (
                  <div className="space-y-3" data-testid="gto-spot-analysis">
                    {/* Board + Actor Cards + Coaching Verdict Card */}
                    <div className="rounded-xl border border-slate-800 bg-[#111722] p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        {/* Community Board + Actor Cards */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <div className="flex items-center gap-1">
                            {analysis.boardCards.map((c) => (
                              <PlayingCard key={c} code={c} size="xs" />
                            ))}
                          </div>
                          {analysis.actorHoleCards && (
                            <>
                              <span className="text-slate-600 text-xs font-bold">|</span>
                              <div className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-950/50 border border-emerald-500/30">
                                <PlayingCard code={analysis.actorHoleCards[0]} size="xs" />
                                <PlayingCard code={analysis.actorHoleCards[1]} size="xs" />
                              </div>
                            </>
                          )}
                        </div>

                        {/* Pot & Effective Stack */}
                        <div className="text-right font-mono text-[11.5px] shrink-0">
                          <div className="text-slate-400">
                            {t.totalPot}:{' '}
                            <span className="text-white font-bold">{fmt(analysis.pot)}</span>
                          </div>
                          <div className="text-slate-400">
                            SPR:{' '}
                            <span className="text-emerald-300 font-bold">
                              {(analysis.effectiveStack / Math.max(1, analysis.pot)).toFixed(1)}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Hero EV Loss Verdict Banner */}
                      {analysis.heroEvaluation ? (
                        <div className="rounded-lg bg-[#0b0f17] border border-slate-800/90 p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span
                              data-testid="coach-verdict-badge"
                              className={`px-2 py-0.5 rounded border text-xs font-bold ${getVerdictBadgeClasses(
                                analysis.heroEvaluation.verdict,
                              )}`}
                            >
                              {t.gtoVerdicts[analysis.heroEvaluation.verdict]}
                            </span>
                            <div className="text-xs font-mono">
                              <span className="text-slate-400 mr-1">{t.gtoEvLossLabel}:</span>
                              <span
                                data-testid="coach-ev-loss"
                                className={`font-extrabold ${
                                  analysis.heroEvaluation.evLossBB <= 0.08
                                    ? 'text-emerald-300'
                                    : analysis.heroEvaluation.evLossBB <= 0.85
                                      ? 'text-amber-300'
                                      : 'text-rose-400'
                                }`}
                              >
                                -{analysis.heroEvaluation.evLossBB.toFixed(2)} BB
                                {displayMode === 'chips' &&
                                  ` (-${Math.round(analysis.heroEvaluation.evLossChips)})`}
                              </span>
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-2 pt-1 text-[11.5px] border-t border-slate-800/70">
                            <div>
                              <div className="text-slate-400">{t.gtoYourPlay}</div>
                              <div className="font-mono font-bold text-white truncate">
                                {formatActionLabel(
                                  analysis.chosenAction,
                                  analysis.chosenAction,
                                  analysis.chosenTotalStreetBet,
                                )}{' '}
                                <span className="text-slate-400">
                                  ({(analysis.heroEvaluation.chosenActionFrequency * 100).toFixed(0)}%)
                                </span>
                              </div>
                            </div>
                            <div>
                              <div className="text-slate-400">{t.gtoBestPlay}</div>
                              {(() => {
                                const best =
                                  analysis.actions[analysis.heroEvaluation.bestActionIndex];
                                if (!best) return null;
                                return (
                                  <div className="font-mono font-bold text-emerald-300 truncate">
                                    {formatActionLabel(
                                      best.kind,
                                      best.label,
                                      best.targetTotalBet,
                                    )}{' '}
                                    <span className="text-emerald-400/80">
                                      ({(best.frequency * 100).toFixed(0)}%)
                                    </span>
                                  </div>
                                );
                              })()}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div className="rounded-lg bg-slate-900/70 border border-slate-800 px-2.5 py-2 text-[11.5px] text-slate-400">
                          {t.gtoPrivateCardsHint}
                        </div>
                      )}

                      {/* Solver Action Frequency & EV Bars */}
                      <div className="space-y-1.5">
                        {analysis.actions.map((act, idx) => {
                          const pct = Math.max(0, Math.min(100, act.frequency * 100));
                          const rangePct = Math.max(0, Math.min(100, act.rangeFrequency * 100));
                          const color = actionColors[idx] ?? '#475569';
                          return (
                            <div key={`${act.kind}-${idx}`} className="space-y-0.5">
                              <div className="flex items-center justify-between text-[11.5px] font-mono">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                                    style={{ backgroundColor: color }}
                                  />
                                  <span className="font-bold text-slate-100 truncate">
                                    {formatActionLabel(act.kind, act.label, act.targetTotalBet)}
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  {act.evChips !== null && (
                                    <span className="text-slate-400">
                                      EV {fmtSignedEv(act.evChips)}
                                    </span>
                                  )}
                                  <span className="font-extrabold text-white w-11 text-right">
                                    {pct.toFixed(1)}%
                                  </span>
                                </div>
                              </div>
                              <div className="h-2 w-full rounded bg-slate-900 overflow-hidden relative">
                                <div
                                  className="h-full transition-all duration-200"
                                  style={{ width: `${pct}%`, backgroundColor: color }}
                                />
                              </div>
                              {analysis.actorHoleCards && (
                                <div className="text-[10px] font-mono text-slate-500 text-right">
                                  {t.gtoRangeFreqLabel}: {rangePct.toFixed(1)}%
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* 4. Interactive 13x13 Range Strategy Matrix */}
                    <div className="rounded-xl border border-slate-800 bg-[#111722] p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-200">
                          {t.gtoMatrixTitle}{' '}
                          <span className="text-slate-400 font-mono">
                            ({analysis.actorPosition} vs {analysis.opponentPosition})
                          </span>
                        </span>
                      </div>

                      <div
                        data-testid="gto-matrix-169"
                        className="grid grid-cols-13 gap-[2px] bg-[#070a0f] p-1 rounded-lg border border-slate-800/80 select-none"
                        style={{ gridTemplateColumns: 'repeat(13, minmax(0, 1fr))' }}
                      >
                        {analysis.matrix169.map((cell) => {
                          const bgGrad = buildCellGradient(cell, actionColors);
                          const isHeroHand = cell.handKey === analysis.actorCanonicalHand;
                          const isInspected = cell.handKey === inspectedCell?.handKey;
                          const inRange = cell.priorWeight >= 0.025 && Boolean(bgGrad);

                          return (
                            <button
                              key={cell.handKey}
                              type="button"
                              onMouseEnter={() => setInspectedHandKey(cell.handKey)}
                              onClick={() => setInspectedHandKey(cell.handKey)}
                              style={bgGrad ? { backgroundImage: bgGrad } : undefined}
                              className={`aspect-square rounded-[2px] flex items-center justify-center text-[9.5px] xl:text-[10px] font-mono leading-none transition-transform ${
                                inRange
                                  ? 'text-white font-bold shadow-[inset_0_0_0_1px_rgba(0,0,0,0.22)]'
                                  : 'bg-slate-900/70 text-slate-600 opacity-45'
                              } ${
                                isHeroHand
                                  ? 'ring-2 ring-white z-20 scale-110 font-black'
                                  : isInspected
                                    ? 'ring-1 ring-amber-300 z-10'
                                    : ''
                              }`}
                            >
                              {cell.handKey}
                            </button>
                          );
                        })}
                      </div>

                      {/* Inspected Cell Detail Bar */}
                      {inspectedCell && (
                        <div className="rounded-lg bg-[#0b0f17] border border-slate-800 px-2.5 py-2 text-[11px] font-mono space-y-1">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-white font-bold">
                                {inspectedCell.handKey}
                              </span>
                              <span className="text-slate-400">
                                {t.gtoPriorWeightLabel}:{' '}
                                <span className="text-slate-200 font-semibold">
                                  {(inspectedCell.priorWeight * 100).toFixed(0)}%
                                </span>
                              </span>
                            </div>
                            {inspectedCell.priorWeight >= 0.025 && (
                              <span className="text-emerald-300 font-semibold">
                                EV {fmtSignedEv(inspectedCell.bestEvChips)}
                              </span>
                            )}
                          </div>

                          {inspectedCell.priorWeight < 0.025 ? (
                            <div className="text-slate-500">{t.gtoOutOfRange}</div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                              {analysis.actions.map((act, i) => {
                                const f = (inspectedCell.frequencies[i] ?? 0) * 100;
                                return (
                                  <span key={`${act.kind}-${i}`} className="flex items-center gap-1">
                                    <span
                                      className="w-2 h-2 rounded-sm"
                                      style={{ backgroundColor: actionColors[i] }}
                                    />
                                    <span className="text-slate-300">{t.actionShort[act.kind]}:</span>
                                    <span className="text-white font-bold">{f.toFixed(0)}%</span>
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="text-[10.5px] text-slate-500 flex items-center justify-between pt-0.5 font-mono">
                        <span>
                          {analysis.solverMeta.decisionNodes.toLocaleString()} nodes ·{' '}
                          {analysis.solverMeta.iterations} iters
                          {analysis.solverMeta.exploitabilityPct > 0
                            ? ` · Expl ${analysis.solverMeta.exploitabilityPct.toFixed(2)}%`
                            : ''}
                        </span>
                        <span>
                          {analysis.solverMeta.elapsedMs.toFixed(0)}ms
                          {analysis.solverMeta.fromCache
                            ? ` (${t.gtoCachedTag})`
                            : ''}
                        </span>
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
