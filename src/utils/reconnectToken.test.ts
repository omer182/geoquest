import { describe, it, expect, beforeEach } from 'vitest';
import { clearReconnectToken, loadReconnectToken, saveReconnectToken } from './reconnectToken';

describe('reconnect token storage', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('returns the token only for the room it was issued for', () => {
    saveReconnectToken('12345', 'token-a');

    expect(loadReconnectToken('12345')).toBe('token-a');
    expect(loadReconnectToken('54321')).toBeNull();
  });

  it('replaces the token when another room is joined', () => {
    saveReconnectToken('12345', 'token-a');
    saveReconnectToken('54321', 'token-b');

    expect(loadReconnectToken('12345')).toBeNull();
    expect(loadReconnectToken('54321')).toBe('token-b');
  });

  it('ignores missing or malformed values', () => {
    saveReconnectToken('12345', undefined);
    expect(loadReconnectToken('12345')).toBeNull();

    sessionStorage.setItem('geoquest_reconnect_token', 'not json');
    expect(loadReconnectToken('12345')).toBeNull();
  });

  it('clears the token', () => {
    saveReconnectToken('12345', 'token-a');
    clearReconnectToken();

    expect(loadReconnectToken('12345')).toBeNull();
  });
});
