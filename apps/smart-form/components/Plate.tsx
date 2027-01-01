'use client';

import { useLayoutEffect, useRef } from 'react';

const SPRING = 'cubic-bezier(.3, 1.35, .5, 1)';

/**
 * The highlight of a row of choices on a phone. It slides to what was pressed and brings it into view.
 * It sits behind the buttons and is only drawing: each button still says itself whether it is pressed.
 */
export function Plate({ on }: { on: string | number | undefined }) {
  const plate = useRef<HTMLSpanElement>(null);
  const last = useRef<{ x: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const element = plate.current;
    const row = element?.parentElement;
    if (!element || !row) return;
    const place = (moving: boolean) => {
      const pressed = row.querySelector<HTMLElement>(':scope > [aria-pressed="true"]');
      if (!pressed?.offsetWidth) {
        row.removeAttribute('data-plated');
        last.current = null;
        return;
      }
      const next = { x: pressed.offsetLeft, width: pressed.offsetWidth };
      const from = last.current;
      last.current = next;
      Object.assign(element.style, { left: `${next.x}px`, top: `${pressed.offsetTop}px`, width: `${next.width}px`, height: `${pressed.offsetHeight}px` });
      row.setAttribute('data-plated', '');
      if (!moving) return;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (row.scrollWidth > row.clientWidth) row.scrollTo({ left: next.x - (row.clientWidth - next.width) / 2, behavior: still ? 'instant' : 'smooth' });
      if (from && !still) {
        element.animate([{ transform: `translateX(${from.x - next.x}px) scaleX(${from.width / next.width})` }, { transform: 'none' }], { duration: 240, easing: SPRING });
      }
    };
    place(true);
    // The row may be on a screen that is not showing yet.
    const size = new ResizeObserver(() => place(false));
    size.observe(row);
    return () => size.disconnect();
  }, [on]);

  return <span ref={plate} className="plate" aria-hidden="true" />;
}
