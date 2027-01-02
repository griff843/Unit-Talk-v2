/** Small choices this device keeps between visits. Storage can be off; then nothing is remembered. */
export const LAST_SPORT_KEY = 'ut_last_sport';

export function remember(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

export function recall(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
