import React from 'react';
import type { CardCode } from '@gto/shared';

interface PlayingCardProps {
  code: CardCode | null;
  faceDown?: boolean;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  highlighted?: boolean;
  dimmed?: boolean;
}

const SUIT_META: Record<string, { symbol: string; colorClass: string }> = {
  s: { symbol: '♠', colorClass: 'text-slate-900' },
  h: { symbol: '♥', colorClass: 'text-red-600' },
  d: { symbol: '♦', colorClass: 'text-blue-600' },
  c: { symbol: '♣', colorClass: 'text-emerald-700' },
};

const SIZE_CLASSES: Record<NonNullable<PlayingCardProps['size']>, { box: string; rank: string; suit: string; cornerSuit: string }> = {
  xs: {
    box: 'w-7 h-9 rounded-[4px]',
    rank: 'text-[11.5px] leading-none font-bold',
    suit: 'text-[13px] leading-none',
    cornerSuit: 'hidden',
  },
  sm: {
    box: 'w-9 h-12 rounded-[5px]',
    rank: 'text-[13px] leading-none font-bold',
    suit: 'text-base leading-none',
    cornerSuit: 'text-[10.5px] leading-none',
  },
  md: {
    box: 'w-12 h-[68px] rounded-md',
    rank: 'text-base leading-none font-extrabold',
    suit: 'text-2xl leading-none',
    cornerSuit: 'text-xs leading-none',
  },
  lg: {
    box: 'w-[52px] h-[74px] xl:w-16 xl:h-[88px] rounded-lg',
    rank: 'text-lg xl:text-xl leading-none font-extrabold',
    suit: 'text-2xl xl:text-3xl leading-none',
    cornerSuit: 'text-sm leading-none',
  },
};

export const PlayingCard: React.FC<PlayingCardProps> = ({
  code,
  faceDown = false,
  size = 'md',
  highlighted = false,
  dimmed = false,
}) => {
  const sz = SIZE_CLASSES[size];

  if (faceDown || !code) {
    return (
      <div
        className={`${sz.box} relative overflow-hidden border border-emerald-400/35 bg-gradient-to-br from-slate-800 via-emerald-950 to-slate-900 shadow-md flex items-center justify-center select-none ${
          dimmed ? 'opacity-40' : ''
        }`}
      >
        <div
          className="w-[78%] h-[80%] rounded-[2px] border border-emerald-400/30 opacity-80"
          style={{
            backgroundImage:
              'repeating-linear-gradient(45deg, rgba(16,185,129,0.22) 0px, rgba(16,185,129,0.22) 2px, transparent 2px, transparent 5px)',
          }}
        />
      </div>
    );
  }

  const rank = code[0] === 'T' ? '10' : code[0];
  const suit = SUIT_META[code[1]] ?? SUIT_META.s;

  return (
    <div
      className={`${sz.box} relative bg-[#fafaf9] border select-none shadow-md flex flex-col justify-between p-1 transition-transform ${
        highlighted
          ? 'border-amber-400 ring-2 ring-amber-400/80 -translate-y-0.5'
          : 'border-slate-300'
      } ${dimmed ? 'opacity-45' : ''}`}
    >
      <div className={`flex items-center justify-between ${suit.colorClass}`}>
        <span className={sz.rank}>{rank}</span>
        <span className={sz.cornerSuit}>{suit.symbol}</span>
      </div>
      <div className={`flex-1 flex items-center justify-center ${suit.colorClass}`}>
        <span className={sz.suit}>{suit.symbol}</span>
      </div>
    </div>
  );
};
