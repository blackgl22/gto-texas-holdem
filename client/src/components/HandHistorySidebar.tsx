import React, { useEffect, useRef } from 'react';
import type { HandHistoryEvent } from '@gto/shared';
import { Cpu, ScrollText, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { formatHandHistoryEvent } from '../i18n/translations';
import type { DisplayMode } from '../i18n/translations';

interface HandHistorySidebarProps {
  events: HandHistoryEvent[];
  reviewableHandNumbers?: ReadonlySet<number>;
  displayMode: DisplayMode;
  bigBlind: number;
  onOpenGtoReview?: (handNumber: number) => void;
  onClose: () => void;
}

export const HandHistorySidebar: React.FC<HandHistorySidebarProps> = ({
  events,
  reviewableHandNumbers,
  displayMode,
  bigBlind,
  onOpenGtoReview,
  onClose,
}) => {
  const { locale, t } = useI18n();
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [events.length]);

  const getEventColor = (ev: HandHistoryEvent): string => {
    switch (ev.kind) {
      case 'hand_start':
        return 'text-slate-400 font-semibold pt-2 border-t border-slate-800/80';
      case 'deal_street':
        return 'text-sky-300 font-semibold bg-sky-950/30 px-2 py-0.5 rounded';
      case 'pot_award':
        return 'text-emerald-300 font-semibold bg-emerald-950/30 px-2 py-0.5 rounded';
      case 'showdown_reveal':
        return 'text-amber-300';
      case 'rebuy':
        return 'text-teal-300/90';
      case 'player_status':
        return 'text-orange-300/90 italic';
      case 'match_end':
        return 'text-amber-300 font-bold bg-amber-950/40 px-2 py-1 rounded border border-amber-500/40';
      default:
        return 'text-slate-200';
    }
  };

  return (
    <aside
      data-testid="hand-history-sidebar"
      className="w-[292px] xl:w-[324px] shrink-0 h-full border-l border-slate-800 bg-[#0d1117] flex flex-col"
    >
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-200">
          <ScrollText className="w-4 h-4 text-emerald-400" />
          {t.handHistoryTitle}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white transition"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-2 text-[13px] xl:text-[13.5px] leading-relaxed font-mono">
        {events.length === 0 ? (
          <div className="text-slate-500 text-center py-8 font-sans text-sm">
            {t.handHistoryEmpty}
          </div>
        ) : (
          events.map((ev) => {
            const canReview =
              ev.kind === 'hand_start' &&
              onOpenGtoReview &&
              reviewableHandNumbers?.has(ev.handNumber);
            return (
              <div key={ev.id} className={getEventColor(ev)}>
                <div className="flex items-center justify-between gap-1.5">
                  <span>{formatHandHistoryEvent(ev, locale, displayMode, bigBlind)}</span>
                  {canReview && (
                    <button
                      type="button"
                      onClick={() => onOpenGtoReview(ev.handNumber)}
                      className="px-1.5 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/30 border border-emerald-500/40 text-[10.5px] font-sans font-bold text-emerald-300 shrink-0 flex items-center gap-1 transition"
                    >
                      <Cpu className="w-3 h-3" />
                      <span>{t.gtoAnalyzeHandBtn}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>
    </aside>
  );
};
