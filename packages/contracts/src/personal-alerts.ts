/** The "I'm on this" button and the stop buttons. The pick id travels in the button itself. */
export const personalAlertsControl = 'personal-alerts' as const;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const BUTTON = new RegExp(`^alerts:(?:(on|off):(${UUID})|(off-all))$`, 'u');

export type PersonalAlertAction =
  | { action: 'on' | 'off'; pickId: string }
  | { action: 'off-all' };

export function readPersonalAlertButton(customId: string): PersonalAlertAction | null {
  const match = BUTTON.exec(customId);
  if (!match) return null;
  return match[3] ? { action: 'off-all' } : { action: match[1] as 'on' | 'off', pickId: match[2]! };
}

/** Discord's numbers: an action row is 1, a button is 2. Styles: primary 1, secondary 2. */
const button = (style: number, label: string, customId: string) => ({ type: 2, style, label, custom_id: customId });

/** Under a published pick. */
export const followButtonRow = (pickId: string) => ({
  type: 1,
  components: [button(1, "I'm on this", `alerts:on:${pickId}`)],
});

/** Under every private message, so stopping is always one tap away. */
export const stopButtonRow = (pickId: string) => ({
  type: 1,
  components: [button(2, 'Stop this pick', `alerts:off:${pickId}`), button(2, 'Stop all', 'alerts:off-all')],
});
