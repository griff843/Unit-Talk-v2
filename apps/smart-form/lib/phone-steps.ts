import { useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { betFormSchema, type BetFormValues } from './form-schema';

/** On a phone the form is three screens: the games, one game's prices, and the ticket. */
export type PhoneStep = 'game' | 'pick' | 'ticket';

/** What the ticket screen asks for. Everything else is chosen before it. */
const TICKET_FIELDS = new Set(['odds', 'units', 'capperConviction', 'trackOnly', 'goodDownToLine', 'goodDownToOdds', 'capper', 'breakdownWhy', 'breakdownRisk']);
export const isTicketField = (name: string) => TICKET_FIELDS.has(name);

/** What is missing before the ticket. The schema checks the selection only once the ticket's own fields are valid. */
export function selectionIssues(values: Partial<BetFormValues>) {
  const checked = betFormSchema.safeParse({
    ...values, odds: -110, units: 1, capperConviction: 8, trackOnly: true, goodDownToLine: undefined, goodDownToOdds: undefined,
  });
  return checked.success ? [] : checked.error.issues.map((issue) => ({ name: String(issue.path[0]) as keyof BetFormValues, message: issue.message }));
}

export const isPhone = () => window.matchMedia('(max-width: 1023px)').matches;

let carried: HTMLElement[] = [];

/** Names what was tapped, so that it travels to where the next screen shows it. The styles name the other end. */
export function carry(...pairs: Array<[Element | null | undefined, 'pick' | 'price']>) {
  for (const element of carried) element.style.removeProperty('view-transition-name');
  carried = [];
  for (const [element, name] of pairs) {
    if (!(element instanceof HTMLElement)) continue;
    element.style.setProperty('view-transition-name', name);
    carried.push(element);
  }
  // A row that becomes the card takes the place of the game's heading.
  document.documentElement.toggleAttribute('data-from-row', pairs.some(([element]) => element?.matches('.price-row, .team-price')));
}

/**
 * Changes the screen on a phone. Where the browser can, what was tapped grows into the next screen.
 * The change itself is never delayed by more than one frame, the new screen can be pressed while it
 * is still moving, and nothing moves with reduced motion. Resolves once the change is made.
 */
export async function changeScreen(update: () => void, { top = 0, back = false } = {}): Promise<void> {
  if (!isPhone()) { update(); return; }
  const change = () => { flushSync(update); window.scrollTo({ top, behavior: 'instant' }); };
  const start = (document as Document & {
    startViewTransition?: (change: () => void) => { ready: Promise<void>; updateCallbackDone: Promise<void> };
  }).startViewTransition;
  if (!start || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { change(); return; }
  document.documentElement.dataset.move = back ? 'back' : 'on';
  const transition = start.call(document, change);
  // A keypad that opens or a turned phone ends the movement early. The screen has still changed.
  transition.ready.catch(() => undefined);
  await transition.updateCallbackDone;
}

/** The phone's own back button goes back one screen instead of leaving with the pick half made. */
export function usePhoneBack(depth: number, goBack: () => void) {
  const entries = useRef(0);
  const unwinding = useRef(false);
  const latest = useRef({ depth, goBack });
  latest.current = { depth, goBack };

  /** One history entry for each screen past the first, also after the form jumps back by itself. */
  const match = useCallback(() => {
    if (unwinding.current || !isPhone()) return;
    try {
      while (entries.current < latest.current.depth) {
        window.history.pushState({ ...window.history.state, phoneStep: entries.current + 1 }, '');
        entries.current += 1;
      }
      if (entries.current > latest.current.depth) {
        unwinding.current = true;
        window.history.go(latest.current.depth - entries.current);
      }
    } catch { /* A page without history still has the button on screen. */ }
  }, []);

  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      entries.current = Number((event.state as { phoneStep?: number } | null)?.phoneStep) || 0;
      if (unwinding.current) {
        unwinding.current = false;
        match();
      } else if (latest.current.depth > entries.current) latest.current.goBack();
    };
    // Each screen sets its own place. The browser would put back the place of another screen.
    const restoration = window.history.scrollRestoration;
    if (isPhone()) window.history.scrollRestoration = 'manual';
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.history.scrollRestoration = restoration;
    };
  }, [match]);

  useEffect(match, [depth, match]);

  return useCallback(() => {
    if (!unwinding.current && entries.current > 0 && entries.current === latest.current.depth) window.history.back();
    else latest.current.goBack();
  }, []);
}
