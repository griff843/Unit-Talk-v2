/**
 * The ruler under a number: slide it sideways and the number follows, one click per step.
 * It counts in steps. `odds` and `line` turn a step into a number and back.
 */
export interface RulerScale {
  toValue: (step: number) => number;
  toStep: (value: number) => number;
  min: number;
  max: number;
  /** Every how many steps a tall, labelled mark is drawn. */
  major: number;
  format: (value: number) => string;
}

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/** American odds in fives. Nothing lies between -100 and +100, so -105 is followed by +100. */
export function oddsScale(value?: number): RulerScale {
  const toStep = (odds: number) => (odds >= 100 ? odds - 100 : odds + 100) / 5;
  const reach = Math.max(180, Math.abs(Math.ceil(toStep(value ?? -110))) + 20);
  return { toStep, toValue: (step) => (step < 0 ? step * 5 - 100 : step * 5 + 100), min: -reach, max: reach, major: 10, format: signed };
}

/** Lines in halves. Only a spread can be below zero. */
export function lineScale(value: number | undefined, belowZero: boolean): RulerScale {
  const reach = Math.max(120, Math.ceil(Math.abs(value ?? 0) * 4) + 20);
  return { toStep: (line) => line * 2, toValue: (step) => step / 2, min: belowZero ? -reach : 1, max: reach, major: 10, format: belowZero ? signed : String };
}

/** The next step up or down. From between two steps, the nearest one in that direction. */
export function nudge(scale: RulerScale, value: number, by: 1 | -1): number {
  const at = scale.toStep(value);
  const next = by > 0 ? Math.floor(at + 1e-9) + 1 : Math.ceil(at - 1e-9) - 1;
  return scale.toValue(Math.min(scale.max, Math.max(scale.min, next)));
}

const GAP = 13;
/** A finger has to move this far sideways before the number follows, so scrolling past never changes it. */
const SLOP = 8;

export interface Ruler {
  /** Shows a number that was set somewhere else. Never reports back. */
  show: (value: number, scale: RulerScale) => void;
  stop: () => void;
}

/**
 * Draws the ruler in `root` and reports each step the finger passes. Letting go reports the resting
 * number at once, and the ruler then glides to it: what is shown in the field is always what is sent.
 * A slide the browser takes over calls `onCancel`, since only the field knows if it was empty before.
 */
export function mountRuler(root: HTMLElement, start: number, startScale: RulerScale, onPick: (value: number) => void, onCancel: () => void): Ruler {
  const canvas = root.appendChild(document.createElement('canvas'));
  const ink = canvas.getContext('2d');
  const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let scale = startScale;
  let at = scale.toStep(start);
  let goal = at;
  let told = at;
  let speed = 0;
  let frame = 0;
  let last = 0;
  let width = 0;
  let height = 0;
  let drag: { id: number; x: number; y: number; from: number; told: number; moving: boolean; lastX: number; time: number } | null = null;
  const clamp = (step: number) => Math.min(scale.max, Math.max(scale.min, step));

  const draw = () => {
    if (!ink || !width) return;
    ink.clearRect(0, 0, width, height);
    const middle = width / 2;
    const reach = Math.ceil(middle / GAP) + 1;
    ink.textAlign = 'center';
    for (let step = Math.max(scale.min, Math.floor(at) - reach); step <= Math.min(scale.max, Math.ceil(at) + reach); step++) {
      const x = middle + (step - at) * GAP;
      const fade = Math.max(0, 1 - (Math.abs(x - middle) / middle) ** 1.8);
      const near = Math.max(0, 1 - Math.abs(step - at) / 2.6);
      const tall = step % scale.major === 0;
      const length = (tall ? 18 : 10) + near * near * 12;
      ink.fillStyle = '#f3f1ea';
      ink.globalAlpha = fade * (tall ? .85 : .4) + near * .3;
      ink.fillRect(x - .75, 20 - length / 2, 1.5, length);
      if (tall && near < .4) {
        ink.globalAlpha = fade * .85;
        ink.fillText(scale.format(scale.toValue(step)), x, height - 5);
      }
    }
    ink.globalAlpha = 1;
    ink.fillStyle = '#fff';
    ink.fillRect(middle - 1.5, 2, 3, 36);
  };

  const tick = (now: number) => {
    frame = 0;
    const seconds = Math.min(40, now - (last || now - 16)) / 1000;
    last = now;
    if (!drag?.moving) {
      speed += ((goal - at) * 260 - speed * 32) * seconds;
      at += speed * seconds;
      if (Math.abs(goal - at) < .01 && Math.abs(speed) < .1) { at = goal; speed = 0; }
    }
    draw();
    if (!drag?.moving && at !== goal) frame = requestAnimationFrame(tick);
    else last = 0;
  };
  const wake = () => { frame ||= requestAnimationFrame(tick); };
  const glide = (step: number) => {
    goal = step;
    if (still()) { at = goal; speed = 0; draw(); } else wake();
  };
  const tell = (step: number) => {
    if (step === told) return;
    told = step;
    navigator.vibrate?.(4);
    onPick(scale.toValue(step));
  };

  const down = (event: PointerEvent) => {
    if (drag || event.button) return;
    // Hears the release wherever it happens, so a press that wandered off can't be picked up by a later hover.
    root.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from: at, told, moving: false, lastX: event.clientX, time: event.timeStamp };
  };
  const move = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.moving) {
      const across = Math.abs(event.clientX - drag.x);
      if (across < SLOP || across < Math.abs(event.clientY - drag.y)) return;
      Object.assign(drag, { moving: true, x: event.clientX, lastX: event.clientX, from: at, time: event.timeStamp });
      speed = 0;
      return;
    }
    const wanted = drag.from - (event.clientX - drag.x) / GAP;
    at = clamp(wanted) + (wanted - clamp(wanted)) * .25;
    const seconds = Math.max(1, event.timeStamp - drag.time) / 1000;
    speed = speed * .5 - (event.clientX - drag.lastX) / GAP / seconds * .5;
    drag.lastX = event.clientX;
    drag.time = event.timeStamp;
    tell(Math.round(clamp(at)));
    wake();
  };
  const up = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    const { moving, time, told: before } = drag;
    drag = null;
    if (!moving) return;
    // The browser took the gesture over, for example to scroll: put the number back.
    if (event.type === 'pointercancel') {
      speed = 0;
      if (told !== before) { told = before; onCancel(); }
      glide(before);
      return;
    }
    if (event.timeStamp - time > 90) speed = 0;
    const rest = Math.round(clamp(at + Math.max(-30, Math.min(30, speed * .14))));
    tell(rest);
    glide(rest);
  };
  root.addEventListener('pointerdown', down);
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);

  const size = new ResizeObserver(() => {
    const dots = Math.min(3, window.devicePixelRatio || 1);
    width = root.clientWidth;
    height = root.clientHeight;
    canvas.width = Math.round(width * dots);
    canvas.height = Math.round(height * dots);
    ink?.setTransform(dots, 0, 0, dots, 0, 0);
    if (ink) ink.font = `500 13px ${getComputedStyle(root).fontFamily}`;
    draw();
  });
  size.observe(root);

  return {
    show(value, nextScale) {
      scale = nextScale;
      const step = scale.toStep(value);
      if (drag?.moving || step === told) { if (!frame) draw(); return; }
      told = step;
      // A far jump would only be a blur.
      if (Math.abs(step - at) > 40) at = step + Math.sign(at - step) * 12;
      glide(step);
    },
    stop() {
      cancelAnimationFrame(frame);
      size.disconnect();
      canvas.remove();
      root.removeEventListener('pointerdown', down);
      root.removeEventListener('pointermove', move);
      root.removeEventListener('pointerup', up);
      root.removeEventListener('pointercancel', up);
    },
  };
}
