'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';
import {
  getMarketTypeAbbreviation,
  getMarketTypeLabel,
  type MarketTypeId,
} from '@/lib/market-types';

const MLB_SPREAD_OVERRIDES = { abbr: 'RL', label: 'Run Line' };

interface MarketTypeGridProps {
  availableTypes: MarketTypeId[];
  selected: MarketTypeId | undefined;
  onSelect: (type: MarketTypeId) => void;
  sportId?: string;
}

export function MarketTypeGrid({ availableTypes, selected, onSelect, sportId }: MarketTypeGridProps) {
  const isMLB = sportId === 'MLB';
  const [showAll, setShowAll] = useState(false);
  if (availableTypes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground py-2">Select a sport first</p>
    );
  }

  const hiddenCount = Math.max(0, availableTypes.length - 5);
  const visibleTypes = showAll ? availableTypes : availableTypes.slice(0, 5);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {visibleTypes.map((type) => {
          const isSelected = selected === type;
          const abbr = isMLB && type === 'spread' ? MLB_SPREAD_OVERRIDES.abbr : getMarketTypeAbbreviation(type);
          const label = isMLB && type === 'spread' ? MLB_SPREAD_OVERRIDES.label : getMarketTypeLabel(type);

        return (
          <button
            key={type}
            type="button"
            aria-pressed={isSelected}
            onClick={() => onSelect(type)}
            className={cn(
              'market-choice flex flex-col items-center justify-center rounded-lg border px-2 text-center',
              'transition-colors duration-150 cursor-pointer',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              isSelected
                ? 'border-primary bg-primary/10 text-primary'
                : 'border-border bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground',
            )}
          >
            <span className="text-sm font-medium leading-tight" title={abbr}>{label}</span>
          </button>
        );
      })}
      </div>
      {(hiddenCount > 0 || availableTypes.length >= 5) ? (
        <button
          type="button"
          className="text-sm font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
          onClick={() => setShowAll((current) => !current)}
        >
          {showAll ? 'Show less' : hiddenCount > 0 ? `More markets (${hiddenCount})` : 'More markets'}
        </button>
      ) : null}
    </div>
  );
}
