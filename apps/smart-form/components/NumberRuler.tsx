'use client';

import { useEffect, useRef } from 'react';
import { lineScale, mountRuler, nudge, oddsScale, type Ruler } from '../lib/ruler';

export interface NumberRulerProps {
  kind: 'odds' | 'line' | 'spread';
  /** What the number is, for screen readers. */
  name: string;
  value: number | string | undefined;
  /** Where the ruler rests while the field is empty. Nothing is filled in until it is moved. */
  from: number | undefined;
  onPick: (value: number | undefined) => void;
}

/** Slide, or press minus and plus. The field above it can still be typed in. */
export function NumberRuler({ kind, name, value, from, onPick }: NumberRulerProps) {
  const typed = typeof value === 'number' ? value : value ? Number(value) : NaN;
  const set = Number.isFinite(typed) && (kind !== 'odds' || Math.abs(typed) >= 100);
  const shown = set ? typed : from ?? (kind === 'odds' ? -110 : kind === 'spread' ? 0 : 0.5);
  const scale = kind === 'odds' ? oddsScale(shown) : lineScale(shown, kind === 'spread');
  const root = useRef<HTMLDivElement>(null);
  const ruler = useRef<Ruler | null>(null);
  const before = useRef<number | undefined>(undefined);
  const latest = useRef({ shown, scale, onPick });
  latest.current = { shown, scale, onPick };

  useEffect(() => {
    if (!root.current) return;
    const mounted = mountRuler(root.current, latest.current.shown, latest.current.scale, (next) => latest.current.onPick(next), () => latest.current.onPick(before.current));
    ruler.current = mounted;
    return () => mounted.stop();
  }, []);
  useEffect(() => { ruler.current?.show(latest.current.shown, latest.current.scale); }, [shown, kind]);

  // The first press fills in the number the ruler is resting on.
  const step = (by: 1 | -1) => onPick(set ? nudge(scale, shown, by) : shown);
  return (
    <div className="number-ruler" data-set={set || undefined}>
      <button type="button" aria-label={`Lower ${name}`} onClick={() => step(-1)}>−</button>
      <div
        ref={root}
        className="ruler-track"
        role="slider"
        tabIndex={0}
        aria-label={`Slide ${name}`}
        aria-valuemin={scale.toValue(scale.min)}
        aria-valuemax={scale.toValue(scale.max)}
        aria-valuenow={shown}
        aria-valuetext={set ? scale.format(shown) : 'Not set'}
        onPointerDownCapture={(event) => { if (event.isPrimary) before.current = Number.isFinite(typed) ? typed : undefined; }}
        onKeyDown={(event) => {
          const by = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0;
          if (!by) return;
          event.preventDefault();
          step(by);
        }}
      />
      <button type="button" aria-label={`Raise ${name}`} onClick={() => step(1)}>+</button>
    </div>
  );
}
