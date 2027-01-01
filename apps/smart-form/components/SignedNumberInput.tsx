import * as React from 'react';
import { NumberRuler, type NumberRulerProps } from './NumberRuler';

export const SIGNED_INTEGER_PATTERN = '[+-]?[0-9]+';
export const SIGNED_DECIMAL_PATTERN = '[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)';

/** A lone sign, which `Number()` reads as NaN but an operator has simply not finished typing. */
const LONE_SIGN = /^[+-]$/;

/**
 * The value a signed field takes after one keystroke, given the raw input string.
 *
 * A partially typed number is returned verbatim rather than coerced. `Number('-3.')` is `-3`,
 * which re-renders as `-3` and eats the decimal point the operator just typed, making a spread like
 * -3.5 unenterable one keystroke at a time; `Number('-0')` is `-0`, which renders as `0` and eats
 * the sign. Comparing the round-trip catches every such state without enumerating them. Input that is
 * not a number at all returns `null`, which the input reads as "reject this keystroke" and leaves
 * the field unchanged. The form schema remains authoritative for what is finally accepted.
 */
export function nextSignedInputValue(raw: string): number | string | undefined | null {
  if (raw === '') {
    return undefined;
  }
  if (LONE_SIGN.test(raw)) {
    return raw;
  }
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return String(parsed) === raw ? parsed : raw;
}

/** The same number with the other sign. An empty field takes a minus, ready for the digits. */
export function flipSign(value: number | string | undefined): number | string {
  const raw = String(value ?? '').replace(/^\+/, '');
  const flipped = raw.startsWith('-') ? raw.slice(1) : `-${raw}`;
  return nextSignedInputValue(flipped) ?? '';
}

export interface SignedNumberInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'inputMode' | 'onChange' | 'pattern' | 'type' | 'value'> {
  integerOnly?: boolean;
  value?: number | string | undefined;
  onValueChange: (value: number | string | undefined) => void;
  /** Adds a ruler with minus and plus under the field. It rests on `from`, or on the placeholder's example. */
  ruler?: Pick<NumberRulerProps, 'kind' | 'name'> & { from?: number | undefined };
}

/** "e.g. -3.5" is also where an empty ruler rests. */
const example = (placeholder: string | undefined) => {
  const found = placeholder?.match(/[+-]?\d+(\.\d+)?/)?.[0];
  return found === undefined ? undefined : Number(found);
};

/**
 * Phone number pads have no minus key, so the field carries its own plus/minus button. The two go
 * together: never ask for a number pad here without the button, or -110 can't be entered.
 * The form schema remains authoritative for numeric ranges.
 */
export const SignedNumberInput = React.forwardRef<HTMLInputElement, SignedNumberInputProps>(
  ({ className, integerOnly = false, onValueChange, value, ruler, ...props }, ref) => (
    <div className="signed-number" data-ruler={ruler ? true : undefined}>
      <input
        {...props}
        ref={ref}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        pattern={integerOnly ? SIGNED_INTEGER_PATTERN : SIGNED_DECIMAL_PATTERN}
        className={[
          'flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors',
          'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        ].filter(Boolean).join(' ')}
        value={value ?? ''}
        onChange={(event) => {
          const next = nextSignedInputValue(event.target.value);
          if (next === null) {
            return;
          }
          onValueChange(next);
        }}
      />
      <button
        type="button"
        aria-label="Switch between plus and minus"
        disabled={props.disabled}
        // Keeps the keypad open.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onValueChange(flipSign(value))}
      >
        ±
      </button>
      {ruler && <NumberRuler {...ruler} from={ruler.from ?? example(props.placeholder)} value={value} onPick={onValueChange} />}
    </div>
  ),
);

SignedNumberInput.displayName = 'SignedNumberInput';
