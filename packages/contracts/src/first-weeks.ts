/** Buttons on first-weeks messages. The bot receives the tap, and the API decides what it does. */
export type FirstWeeksButton =
  | { action: 'yes' | 'stop' | 'note' }
  | { action: 'done' | 'later'; messageId: number };

const BUTTON = /^weeks:(?:(yes|stop|note)|(done|later):([1-9][0-9]{0,14}))$/u;
export const FIRST_WEEKS_NOTE_FORM = 'weeks:note-form';
export const FIRST_WEEKS_NOTE_FIELD = 'note';
/** Discord's own limit for a text box is 4,000. This keeps a note inside one message. */
export const FIRST_WEEKS_NOTE_MAX = 1_500;

export function readFirstWeeksButton(customId: string): FirstWeeksButton | null {
  const match = BUTTON.exec(customId);
  if (!match) return null;
  return match[1]
    ? { action: match[1] as 'yes' | 'stop' | 'note' }
    : { action: match[2] as 'done' | 'later', messageId: Number(match[3]) };
}

export const firstWeeksButtonId = (button: FirstWeeksButton): string =>
  'messageId' in button ? `weeks:${button.action}:${button.messageId}` : `weeks:${button.action}`;

/** What the API answers to a tap. */
export type FirstWeeksAnswer =
  | 'on' | 'blocked' | 'off' | 'failed' // yes
  | 'stopped' // stop
  | 'passed-on' // note
  | 'saved' | 'gone'; // done, later
