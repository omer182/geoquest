import { useEffect } from 'react';
import { useSocket } from './useSocket';
import { useGame } from '../context/GameContext';
import { SOCKET_EVENTS } from '../types/socket-events';
import { loadReconnectToken, saveReconnectToken } from '../utils/reconnectToken';

/**
 * Takes the player's seat back after the connection dropped and came back
 * with a new socket ID. Used by the lobby and by the game screen.
 *
 * The reconnect token (not the old socket ID) is what proves to the server
 * that this is the same player. On success the room and the player are both
 * replaced in the game state, so "me" follows the new socket ID.
 *
 * @param label - Name of the screen, for log lines
 */
export function useRoomRejoin(label: string): void {
  const { state: socketState, socket } = useSocket();
  const { state: gameState, dispatch } = useGame();

  const currentRoom = gameState.currentRoom;
  const currentPlayer = gameState.currentPlayer;

  useEffect(() => {
    if (!socket || !currentRoom || !currentPlayer) return;

    // Check if we just reconnected (socket is connected but we have a previous socket ID stored)
    const previousSocketId = sessionStorage.getItem('previous_socket_id');
    if (!previousSocketId || socketState.connectionStatus !== 'connected') return;

    // Consume the stored ID up front so this effect can't fire the rejoin twice
    sessionStorage.removeItem('previous_socket_id');

    // Stale ID (e.g. from an earlier connection): we're already in this room
    // under the current socket, so there is nothing to restore
    if (previousSocketId === socket.id || currentPlayer.id === socket.id) return;

    const roomCode = currentRoom.code;

    console.log(`[${label}] Detected reconnection, attempting to rejoin room`, {
      roomCode,
      newSocketId: socket.id,
    });

    socket.emit(
      SOCKET_EVENTS.JOIN_ROOM,
      {
        roomCode,
        playerName: currentPlayer.name,
        reconnectToken: loadReconnectToken(roomCode) ?? undefined,
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (response: any) => {
        if (response?.success && response.data) {
          console.log(`[${label}] Successfully rejoined room after reconnection`);
          saveReconnectToken(response.data.room?.code, response.data.reconnectToken);

          // Replace the room and "me": the player now has the new socket ID
          dispatch({
            type: 'JOIN_ROOM',
            payload: { room: response.data.room, player: response.data.player },
          });
        } else {
          console.error(`[${label}] Failed to rejoin room:`, response?.error);
        }
      }
    );
  }, [socketState.connectionStatus, socket, currentRoom, currentPlayer, dispatch, label]);
}
