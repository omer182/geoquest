import type { Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '../types/socket-events';
import { clearReconnectToken } from './reconnectToken';

/**
 * Tell the server this player is leaving their room and forget the reconnect
 * token for it. Every way out of a multiplayer room goes through here, so the
 * server never keeps a seat for someone who walked away: a seat nobody sits in
 * would make each round wait for the full timer and block rematches.
 *
 * Safe to call more than once; the server ignores a leave for a room the
 * socket is not in.
 */
export function leaveRoomOnServer(
  socket: Socket | null | undefined,
  roomCode: string | null | undefined
): void {
  if (socket && roomCode) {
    socket.emit(SOCKET_EVENTS.LEAVE_ROOM, { roomCode });
  }
  clearReconnectToken();
}
