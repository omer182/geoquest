/**
 * The reconnect token is the secret the server hands a player when they create
 * or join a room. After a dropped connection or a page refresh it proves that
 * the new socket is the same player, so they get their seat back. It lives in
 * sessionStorage: per tab, gone when the tab closes, never shared with other
 * players. It is stored together with its room code and only ever offered to
 * that room.
 */
const STORAGE_KEY = 'geoquest_reconnect_token';

export function saveReconnectToken(roomCode: unknown, token: unknown): void {
  try {
    if (typeof roomCode === 'string' && typeof token === 'string' && token.length > 0) {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ roomCode, token }));
    }
  } catch {
    // Storage unavailable (private mode): reconnecting just won't restore the seat
  }
}

/**
 * The stored token, but only if it belongs to the given room.
 */
export function loadReconnectToken(roomCode: string): string | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;

    const stored: unknown = JSON.parse(raw);
    if (
      stored &&
      typeof stored === 'object' &&
      (stored as { roomCode?: unknown }).roomCode === roomCode &&
      typeof (stored as { token?: unknown }).token === 'string'
    ) {
      return (stored as { token: string }).token;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearReconnectToken(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear
  }
}
