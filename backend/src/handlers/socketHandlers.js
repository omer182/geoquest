/**
 * Socket.IO Event Handlers
 *
 * Handles all WebSocket events for multiplayer functionality.
 *
 * The API is public and has no login, so every handler follows the same rules:
 * - the room and the player always come from the calling socket's own session,
 *   never from IDs in the payload;
 * - every value in the payload is validated before it is stored or broadcast;
 * - only the app's own errors are sent back, never internal exception text.
 */

import { roomManager } from '../../services/RoomManager.js';
import { SOCKET_EVENTS } from '../../types/socket-events.js';
import { gameSessionManager } from '../../services/GameSessionManager.js';
import { selectRandomCities, DIFFICULTY_LEVELS } from '../../data/cities.js';
import { LIMITS, TokenBucket, cleanGuess, cleanPlayerName, cleanRoomCode } from '../security.js';

const ALLOWED_TIMER_DURATIONS = [15, 30, 45, 60];
const DEFAULT_DIFFICULTY = 'medium';

/** Error codes that may be shown to a client together with their message */
const CLIENT_ERROR_CODES = new Set([
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'INVALID_ROOM_CODE',
  'PLAYER_NOT_FOUND',
  'UNAUTHORIZED',
  'GAME_IN_PROGRESS',
  'GAME_NOT_FOUND',
  'VALIDATION_ERROR',
  'RATE_LIMITED',
  'SERVER_BUSY',
]);

/**
 * Rematch state per room. Kept here, not on the room object, because rooms
 * are broadcast to clients and timers cannot be serialised.
 * @type {Map<string, {room: object, requests: Set<string>, interval: NodeJS.Timeout|null}>}
 */
const rematchStates = new Map();

/** Build one of the app's own errors (safe to show to the client) */
function appError(code, message) {
  return { code, message };
}

/**
 * Turn anything that was thrown into a response for the client. Unexpected
 * exceptions are logged in full on the server and reported generically.
 */
function toClientError(error, fallbackMessage, context) {
  const isAppError =
    error &&
    typeof error === 'object' &&
    !(error instanceof Error) &&
    typeof error.code === 'string' &&
    typeof error.message === 'string' &&
    CLIENT_ERROR_CODES.has(error.code);

  if (isAppError) {
    console.log(`[Socket] ${context}: ${error.code}`);
    return { code: error.code, message: error.message };
  }

  console.error(`[Socket] ${context}:`, error);
  return { code: 'INTERNAL_ERROR', message: fallbackMessage };
}

/** Call the client's acknowledgement callback, if it sent one */
function ack(callback, payload) {
  if (typeof callback === 'function') {
    callback(payload);
  }
}

/** Answer a failed request through the callback, or through room:error */
function sendError(socket, callback, errorResponse, { emitFallback = true } = {}) {
  if (typeof callback === 'function') {
    callback({ success: false, error: errorResponse });
  } else if (emitFallback) {
    socket.emit(SOCKET_EVENTS.ROOM_ERROR, errorResponse);
  }
}

/**
 * Resolve the room and player the calling socket belongs to. This is the only
 * way handlers find "the room": a room code in the payload is merely checked
 * against it, so a socket can never act on a room it is not in.
 * @returns {{room: object, player: object, roomCode: string}}
 */
function requireMember(socket, request) {
  const session = roomManager.getSession(socket.id);
  if (!session) {
    throw appError('UNAUTHORIZED', 'You are not in a room');
  }

  if (request?.roomCode !== undefined && String(request.roomCode) !== session.roomCode) {
    throw appError('UNAUTHORIZED', 'You are not in this room');
  }

  const room = roomManager.getRoom(session.roomCode);
  if (!room) {
    throw appError('ROOM_NOT_FOUND', 'Room not found');
  }

  const player = room.players.find((p) => p.id === socket.id);
  if (!player) {
    throw appError('PLAYER_NOT_FOUND', 'Player not found in room');
  }

  roomManager.updateSessionActivity(socket.id);

  return { room, player, roomCode: room.code };
}

/** Per-IP allowance (only active when the server installed the IP limiter) */
function ipAllows(socket, action) {
  const limiter = socket.data?.ipLimiter;
  return !limiter || limiter.allow(socket.data.ip, action);
}

/** Rematch state for a room, discarding state left over from an older room with the same code */
function getRematchState(room, create = false) {
  let state = rematchStates.get(room.code);
  if (state && state.room !== room) {
    clearRematchState(room.code);
    state = undefined;
  }
  if (!state && create) {
    state = { room, requests: new Set(), interval: null };
    rematchStates.set(room.code, state);
  }
  return state;
}

function clearRematchState(roomCode) {
  const state = rematchStates.get(roomCode);
  if (state) {
    if (state.interval) {
      clearInterval(state.interval);
    }
    rematchStates.delete(roomCode);
  }
}

/** IDs of the room's current players who asked for a rematch */
function rematchVoters(room, state) {
  return room.players.filter((p) => state.requests.has(p.id)).map((p) => p.id);
}

/**
 * Everything that has to happen after a player is gone from a room (they
 * left, joined another room, or their session expired).
 * @param {import('socket.io').Server} io
 * @param {string} roomCode - Room the player was in
 * @param {string} socketId - The player who is gone
 * @param {object|null} room - The room afterwards, or null if it was deleted
 */
function afterPlayerLeft(io, roomCode, socketId, room) {
  const gameSession = gameSessionManager.getSession(roomCode);

  // Room is gone: drop everything that belonged to it
  if (!room) {
    clearRematchState(roomCode);
    if (gameSession) {
      gameSessionManager.deleteSession(roomCode);
    }
    return;
  }

  io.to(roomCode).emit(SOCKET_EVENTS.PLAYER_LEFT, { playerId: socketId, room });
  io.to(roomCode).emit(SOCKET_EVENTS.ROOM_UPDATED, { room });

  // The game goes on for the others; stop waiting for the player who left
  if (gameSession && gameSession.hasPlayer(socketId)) {
    gameSession.removePlayer(socketId);

    if (gameSession.playerData.size === 0) {
      gameSessionManager.deleteSession(roomCode);
    } else if (gameSession.phase === 'guessing' && gameSession.isRoundComplete()) {
      gameSession.clearRoundTimer();
      emitRoundComplete(io, roomCode, gameSession);
    } else if (gameSession.phase === 'results' && gameSession.areAllPlayersReady()) {
      gameSession.clearCountdownInterval();
      gameSession.clearRoundTimer();
      io.to(roomCode).emit(SOCKET_EVENTS.ROUND_ALL_READY, {
        roomCode,
        nextRound: gameSession.currentRound + 1,
      });
      advanceToNextRound(io, roomCode, gameSession);
    }
  }

  const rematch = getRematchState(room);
  if (rematch) {
    rematch.requests.delete(socketId);
    if (rematch.requests.size > 0 && room.status === 'finished') {
      io.to(roomCode).emit('rematch:statusUpdated', {
        playersReady: rematchVoters(room, rematch),
        totalPlayers: room.players.length,
      });
      maybeStartRematchCountdown(io, room, rematch);
    }
  }
}

/**
 * Take the socket out of the room it is currently in (if any) and tell the
 * remaining players. A socket is only ever in one room.
 * @returns {{room: object|null, wasHost: boolean, roomCode: string}|null}
 */
function leaveCurrentRoom(socket, io) {
  const session = roomManager.getSession(socket.id);
  if (!session) {
    return null;
  }

  const roomCode = session.roomCode;
  const { room, wasHost } = roomManager.leaveRoom(roomCode, socket.id);
  roomManager.removeSession(socket.id);
  socket.leave(roomCode);

  console.log(`[Socket] Player ${socket.id} left room ${roomCode}`);

  afterPlayerLeft(io, roomCode, socket.id, room);

  return { room, wasHost, roomCode };
}

/**
 * Give a player their seat back on a new socket. The reconnect token is the
 * proof of identity; socket IDs are visible to everyone in a room and are
 * never accepted for this.
 * @returns {{room: object, player: object}|null}
 */
function restorePlayer(socket, io, reconnectToken, roomCode) {
  if (typeof reconnectToken !== 'string' || reconnectToken.length === 0 || reconnectToken.length > 100) {
    return null;
  }

  const tokenOwner = roomManager.getSocketIdForToken(reconnectToken);
  if (!tokenOwner || roomManager.getSession(tokenOwner)?.roomCode !== roomCode) {
    return null;
  }

  // This socket sits in a room under another identity: leave that one properly first
  if (tokenOwner !== socket.id && roomManager.getSession(socket.id)) {
    leaveCurrentRoom(socket, io);
  }

  const restored = roomManager.restoreSession(reconnectToken, socket.id, roomCode);
  if (!restored) {
    return null;
  }

  const { room, player, previousSocketId } = restored;

  if (previousSocketId !== socket.id) {
    // Carry the player's game and rematch state over to the new socket ID
    const gameSession = gameSessionManager.getSession(room.code);
    if (gameSession) {
      gameSession.renamePlayer(previousSocketId, socket.id);
    }

    const rematch = getRematchState(room);
    if (rematch && rematch.requests.delete(previousSocketId)) {
      rematch.requests.add(socket.id);
    }

    // The old connection, if it is somehow still open, no longer owns the seat
    const previousSocket = io.sockets?.sockets?.get(previousSocketId);
    if (previousSocket) {
      previousSocket.leave(room.code);
      previousSocket.disconnect(true);
    }
  }

  socket.join(room.code);

  return { room, player };
}

/** Start the 10-second rematch countdown once every player in the room asked for one */
function maybeStartRematchCountdown(io, room, rematch) {
  const roomCode = room.code;

  if (room.players.length === 0 || rematchVoters(room, rematch).length < room.players.length) {
    return;
  }

  // Prevent duplicate countdowns
  if (rematch.interval) {
    console.log(`[Socket] Countdown already active for room ${roomCode}, ignoring duplicate request`);
    return;
  }

  console.log(`[Socket] All players want rematch in room ${roomCode}, starting 10-second countdown...`);

  let countdown = 10;

  // Emit initial countdown
  io.to(roomCode).emit('rematch:countdownStarted', { countdown });

  rematch.interval = setInterval(() => {
    // The room was closed or replaced while the countdown ran
    if (roomManager.getRoom(roomCode) !== room || room.players.length === 0) {
      clearRematchState(roomCode);
      return;
    }

    countdown--;

    if (countdown > 0) {
      io.to(roomCode).emit('rematch:countdownTick', { countdown });
      return;
    }

    clearRematchState(roomCode);

    console.log(`[Socket] Countdown finished, auto-starting new game in room ${roomCode}`);

    // Everyone asked for it, so everyone is ready
    room.players.forEach((p) => {
      p.isReady = true;
    });

    // Same settings as the game that just ended (or the defaults)
    try {
      startGame(io, room, room.lastDifficulty || DEFAULT_DIFFICULTY, room.lastTimerDuration || 30);
    } catch (error) {
      console.error(`[Socket] Failed to auto-start rematch in room ${roomCode}:`, error);
    }
  }, 1000);
}

/**
 * Start a game in a room: used by the host's game:start and by the rematch
 * auto-start, so both get the same events and the same server-side round timer.
 * Any earlier game session of the room is destroyed first.
 * @returns {object} The new game session
 */
function startGame(io, room, difficulty, timerDuration) {
  const roomCode = room.code;

  // Select cities based on difficulty
  const cities = selectRandomCities(difficulty, 5);

  if (cities.length < 5) {
    throw new Error('Failed to select sufficient cities for game');
  }

  // Replace any earlier game cleanly so none of its timers keep running
  if (gameSessionManager.hasSession(roomCode)) {
    gameSessionManager.deleteSession(roomCode);
  }

  const gameSession = gameSessionManager.createSession(
    roomCode,
    cities,
    difficulty,
    timerDuration,
    room.players
  );

  room.status = 'playing';

  // Store game settings for rematch
  room.lastDifficulty = difficulty;
  room.lastTimerDuration = timerDuration;

  console.log(
    `[Socket] Game starting in room ${roomCode} with difficulty: ${difficulty}, timer: ${timerDuration}s`
  );

  // Broadcast game start to all players in the room
  io.to(roomCode).emit('game:started', {
    roomCode,
    difficulty,
    timerDuration,
    cities: publicCities(cities),
    roundNumber: 1,
    totalRounds: 5,
  });

  // Start first round immediately
  const startTime = gameSession.startRound();

  // Emit round:started after a short delay to ensure clients are ready
  setTimeout(() => {
    // The game was closed or replaced in the meantime
    if (gameSessionManager.getSession(roomCode) !== gameSession) {
      return;
    }

    io.to(roomCode).emit('round:started', {
      roundNumber: 1,
      startTime,
      timerDuration,
    });

    // Start server-side timer for auto-completion
    gameSession.startRoundTimer(() => {
      handleRoundTimerExpiration(io, roomCode, gameSession);
    }, timerDuration);
  }, 100);

  return gameSession;
}

/**
 * What clients are told about the cities up front: the prompt only. The
 * coordinates are the answer and are revealed per round in game:roundComplete.
 */
function publicCities(cities) {
  return cities.map((c) => ({ name: c.name, country: c.country }));
}

/**
 * Register all socket event handlers for a socket connection
 * @param {import('socket.io').Socket} socket - Socket.IO socket instance
 * @param {import('socket.io').Server} io - Socket.IO server instance
 */
export function registerSocketHandlers(socket, io) {
  const isDev = process.env.NODE_ENV !== 'production';

  // ============================================
  // Rate limiting (per socket; per IP as a backstop)
  // ============================================

  const eventBucket = new TokenBucket(LIMITS.eventBurst, LIMITS.eventPerSecond);
  const createBucket = new TokenBucket(LIMITS.createBurst, LIMITS.createPerSecond);
  const joinBucket = new TokenBucket(LIMITS.joinBurst, LIMITS.joinPerSecond);
  let violations = 0;

  socket.use((packet, next) => {
    const eventName = packet[0];
    let allowed = eventBucket.take();

    if (allowed && eventName === SOCKET_EVENTS.CREATE_ROOM) {
      allowed = createBucket.take() && ipAllows(socket, 'create');
    } else if (
      allowed &&
      (eventName === SOCKET_EVENTS.JOIN_ROOM || eventName === SOCKET_EVENTS.RESTORE_SESSION)
    ) {
      allowed = joinBucket.take() && ipAllows(socket, 'join');
    }

    if (allowed) {
      next();
      return;
    }

    violations++;
    if (violations === 1 || violations % 50 === 0) {
      console.warn(`[Socket] Rate limit hit by ${socket.id} (${violations} rejected events)`);
    }

    ack(packet[packet.length - 1], {
      success: false,
      error: appError('RATE_LIMITED', 'Too many requests, please slow down'),
    });

    if (violations > LIMITS.maxViolations) {
      socket.disconnect(true);
    }
  });

  // ============================================
  // Connection Health Monitoring
  // ============================================

  /**
   * Handle heartbeat ping
   */
  socket.on(SOCKET_EVENTS.PING, (payload) => {
    if (isDev) {
      console.log(`[Socket] Received ping from ${socket.id}`);
    }

    // Update session activity
    roomManager.updateSessionActivity(socket.id);

    // Send pong response
    const timestamp = Number.isFinite(payload?.timestamp) ? payload.timestamp : Date.now();
    socket.emit(SOCKET_EVENTS.PONG, {
      timestamp,
      serverTime: Date.now(),
    });
  });

  // ============================================
  // Room Management
  // ============================================

  /**
   * Handle room creation
   */
  socket.on(SOCKET_EVENTS.CREATE_ROOM, (request, callback) => {
    try {
      if (!request?.playerName) {
        throw appError('VALIDATION_ERROR', 'Player name is required');
      }

      const playerName = cleanPlayerName(request.playerName);
      if (!playerName) {
        throw appError('VALIDATION_ERROR', 'Player name must be 1 to 20 characters');
      }

      // A socket is in one room at a time
      leaveCurrentRoom(socket, io);

      const room = roomManager.createRoom(playerName, socket.id, request.maxPlayers);

      const player = room.players[0];

      // Join Socket.IO room
      socket.join(room.code);

      console.log(`[Socket] Room created: ${room.code} by ${socket.id} (${player.name})`);

      // Send response to creator (the reconnect token goes to them alone)
      const response = {
        room,
        player,
        reconnectToken: roomManager.getReconnectToken(socket.id),
      };
      if (typeof callback === 'function') {
        callback({ success: true, data: response });
      } else {
        socket.emit(SOCKET_EVENTS.ROOM_CREATED, response);
      }
    } catch (error) {
      sendError(socket, callback, toClientError(error, 'Failed to create room', 'Error creating room'));
    }
  });

  /**
   * Handle joining a room
   */
  socket.on(SOCKET_EVENTS.JOIN_ROOM, (request, callback) => {
    try {
      if (!request?.roomCode || !request?.playerName) {
        throw appError('VALIDATION_ERROR', 'Room code and player name are required');
      }

      const roomCode = cleanRoomCode(request.roomCode);
      if (!roomCode) {
        throw appError('ROOM_NOT_FOUND', 'Room not found');
      }

      const playerName = cleanPlayerName(request.playerName);
      if (!playerName) {
        throw appError('VALIDATION_ERROR', 'Player name must be 1 to 20 characters');
      }

      let room, player;
      let isReconnection = false;

      // Reconnection attempt: the token proves this is the same player
      if (request.reconnectToken) {
        const restored = restorePlayer(socket, io, request.reconnectToken, roomCode);

        if (restored) {
          room = restored.room;
          player = restored.player;
          isReconnection = true;

          console.log(
            `[Socket] Session restored for ${socket.id} (${player.name}) in room ${room.code}`
          );
        }
      }

      // If not a reconnection or restoration failed, join normally
      if (!isReconnection) {
        // A socket is in one room at a time
        const current = roomManager.getSession(socket.id);
        if (current && current.roomCode !== roomCode) {
          leaveCurrentRoom(socket, io);
        }

        const joinResult = roomManager.joinRoom(roomCode, playerName, socket.id);
        room = joinResult.room;
        player = joinResult.player;

        console.log(
          `[Socket] Player ${socket.id} (${player.name}) joined room ${room.code}`
        );
      }

      // Join Socket.IO room
      socket.join(room.code);

      if (isReconnection) {
        // Notify about reconnection
        socket.to(room.code).emit('player:reconnected', {
          playerId: socket.id,
          playerName: player.name,
        });

        console.log(
          `[Socket] Player ${socket.id} (${player.name}) reconnected to room ${room.code}`
        );
      } else {
        // Notify about new player joining
        socket.to(room.code).emit(SOCKET_EVENTS.PLAYER_JOINED, {
          player,
          room,
        });
      }

      // Send response to joiner (the reconnect token goes to them alone)
      const response = {
        room,
        player,
        reconnected: isReconnection,
        reconnectToken: roomManager.getReconnectToken(socket.id),
      };
      if (typeof callback === 'function') {
        callback({ success: true, data: response });
      } else {
        socket.emit(SOCKET_EVENTS.ROOM_JOINED, response);
      }

      // Broadcast updated room state
      io.to(room.code).emit(SOCKET_EVENTS.ROOM_UPDATED, { room });
    } catch (error) {
      sendError(socket, callback, toClientError(error, 'Failed to join room', 'Error joining room'));
    }
  });

  /**
   * Handle leaving a room
   */
  socket.on(SOCKET_EVENTS.LEAVE_ROOM, (request, callback) => {
    try {
      if (!request?.roomCode) {
        throw appError('VALIDATION_ERROR', 'Room code is required');
      }

      // Only the room this socket is actually in can be left. Anything else
      // is a no-op that reveals nothing about other rooms.
      const session = roomManager.getSession(socket.id);
      if (!session || session.roomCode !== String(request.roomCode)) {
        ack(callback, { success: true, data: { wasHost: false, room: null } });
        return;
      }

      const { room, wasHost } = leaveCurrentRoom(socket, io);

      ack(callback, { success: true, data: { wasHost, room } });
    } catch (error) {
      sendError(socket, callback, toClientError(error, 'Failed to leave room', 'Error leaving room'));
    }
  });

  /**
   * Handle player ready status change
   */
  socket.on(SOCKET_EVENTS.PLAYER_READY, (request, callback) => {
    try {
      if (!request?.roomCode || typeof request?.isReady !== 'boolean') {
        throw appError('VALIDATION_ERROR', 'Invalid ready request');
      }

      const { roomCode } = requireMember(socket, request);

      const room = roomManager.setPlayerReady(roomCode, socket.id, request.isReady);

      console.log(
        `[Socket] Player ${socket.id} ready status: ${request.isReady} in room ${roomCode}`
      );

      // Broadcast to all players in room
      io.to(roomCode).emit(SOCKET_EVENTS.PLAYER_READY_CHANGED, {
        playerId: socket.id,
        isReady: request.isReady,
        room,
      });

      io.to(roomCode).emit(SOCKET_EVENTS.ROOM_UPDATED, { room });

      ack(callback, { success: true, data: { room } });
    } catch (error) {
      sendError(
        socket,
        callback,
        toClientError(error, 'Failed to update ready status', 'Error updating ready status')
      );
    }
  });

  // ============================================
  // Game Logic
  // ============================================

  /**
   * Handle game start
   */
  socket.on(SOCKET_EVENTS.GAME_START, (request, callback) => {
    try {
      if (!request?.roomCode) {
        throw appError('VALIDATION_ERROR', 'Room code is required');
      }

      const { room, player, roomCode } = requireMember(socket, request);

      // Verify the requester is the host
      if (!player.isHost) {
        throw appError('UNAUTHORIZED', 'Only the host can start the game');
      }

      // Verify all players are ready
      const allReady = room.players.every((p) => p.isReady);
      if (!allReady) {
        throw appError('VALIDATION_ERROR', 'All players must be ready before starting');
      }

      // Validate timer duration
      const timerDuration = request.timerDuration || 30;
      if (!ALLOWED_TIMER_DURATIONS.includes(timerDuration)) {
        throw appError('VALIDATION_ERROR', 'Timer duration must be 15, 30, 45, or 60 seconds');
      }

      // Validate difficulty
      const difficulty = request.difficulty || DEFAULT_DIFFICULTY;
      if (typeof difficulty !== 'string' || !Object.hasOwn(DIFFICULTY_LEVELS, difficulty)) {
        throw appError('VALIDATION_ERROR', 'Difficulty must be easy, medium, or hard');
      }

      // One game per room at a time
      const previousSession = gameSessionManager.getSession(roomCode);
      if (previousSession && room.status === 'playing' && previousSession.phase !== 'finished') {
        throw appError('GAME_IN_PROGRESS', 'A game is already in progress');
      }
      clearRematchState(roomCode);

      startGame(io, room, difficulty, timerDuration);

      ack(callback, { success: true, data: { room } });
    } catch (error) {
      sendError(socket, callback, toClientError(error, 'Failed to start game', 'Error starting game'));
    }
  });

  /**
   * Handle guess submission
   */
  socket.on(SOCKET_EVENTS.GAME_GUESS_SUBMITTED, (request, callback) => {
    try {
      if (!request?.roomCode || !request?.guess) {
        throw appError('VALIDATION_ERROR', 'Room code and guess are required');
      }

      const { roomCode } = requireMember(socket, request);

      const gameSession = gameSessionManager.getSession(roomCode);

      if (!gameSession) {
        throw appError('GAME_NOT_FOUND', 'Game session not found');
      }

      // Only players of this game, once per round, while the round is open
      if (!gameSession.hasPlayer(socket.id)) {
        throw appError('UNAUTHORIZED', 'You are not a player in this game');
      }

      if (gameSession.phase !== 'guessing') {
        throw appError('VALIDATION_ERROR', 'This round is not open for guesses');
      }

      if (gameSession.hasGuessed(socket.id)) {
        throw appError('VALIDATION_ERROR', 'You already submitted a guess for this round');
      }

      const guess = cleanGuess(request.guess);
      if (!guess) {
        throw appError('VALIDATION_ERROR', 'Guess must have a valid latitude and longitude');
      }

      // Add guess to session
      const result = gameSession.addGuess(
        socket.id,
        guess,
        Number.isFinite(request.timestamp) ? request.timestamp : Date.now()
      );

      console.log(
        `[Socket] Player ${socket.id} submitted guess in room ${roomCode}: ${result.distance}km, ${result.score} points`
      );

      // Broadcast that player has guessed (without revealing guess location)
      const playerData = gameSession.playerData.get(socket.id);
      io.to(roomCode).emit('game:player_guessed', {
        playerId: socket.id,
        playerName: playerData?.name || 'Unknown',
        hasGuessed: true,
      });

      // Check if round is complete (all players guessed)
      if (result.isRoundComplete) {
        console.log(`[Socket] All players guessed in room ${roomCode}, showing results immediately`);

        // Clear the timer since all players submitted
        gameSession.clearRoundTimer();

        // Emit round complete immediately
        emitRoundComplete(io, roomCode, gameSession);
      }

      ack(callback, {
        success: true,
        data: {
          distance: result.distance,
          score: result.score,
        },
      });
    } catch (error) {
      sendError(
        socket,
        callback,
        toClientError(error, 'Failed to submit guess', 'Error submitting guess'),
        { emitFallback: false }
      );
    }
  });

  /**
   * Handle round:player_ready event (continue button)
   */
  socket.on(SOCKET_EVENTS.ROUND_PLAYER_READY, (request, callback) => {
    try {
      if (!request?.roomCode) {
        throw appError('VALIDATION_ERROR', 'Room code is required');
      }

      const { roomCode } = requireMember(socket, request);

      const gameSession = gameSessionManager.getSession(roomCode);

      if (!gameSession) {
        throw appError('GAME_NOT_FOUND', 'Game session not found');
      }

      // The player is always the calling socket; a playerId in the payload is ignored
      const playerId = socket.id;
      if (!gameSession.hasPlayer(playerId)) {
        throw appError('PLAYER_NOT_FOUND', 'Player not found in this game session');
      }

      // "Continue" only exists while results are showing
      if (gameSession.phase !== 'results') {
        throw appError('VALIDATION_ERROR', 'There are no round results to continue from');
      }

      // Mark player as ready
      gameSession.markPlayerReady(playerId);

      const readyStatus = gameSession.getReadyStatus();

      console.log(
        `[Socket] Player ${playerId} ready for next round in room ${roomCode} (${readyStatus.readyCount}/${readyStatus.totalPlayers})`
      );

      // Send response to requesting player
      ack(callback, {
        success: true,
        data: readyStatus,
      });

      // Check if all players are ready
      if (gameSession.areAllPlayersReady()) {
        console.log(`[Socket] All players ready in room ${roomCode}, advancing to next round`);

        // Clear any existing countdown interval and timer
        gameSession.clearCountdownInterval();
        gameSession.clearRoundTimer();

        // Emit round:all_ready to all players
        io.to(roomCode).emit(SOCKET_EVENTS.ROUND_ALL_READY, {
          roomCode,
          nextRound: gameSession.currentRound + 1,
        });

        // Advance to next round or complete game
        advanceToNextRound(io, roomCode, gameSession);
      }
    } catch (error) {
      sendError(
        socket,
        callback,
        toClientError(error, 'Failed to mark player ready', 'Error handling round:player_ready'),
        { emitFallback: false }
      );
    }
  });

  /**
   * Handle rematch request
   */
  socket.on('game:rematchRequest', (request, callback) => {
    try {
      if (!request?.roomCode) {
        throw appError('VALIDATION_ERROR', 'Room code is required');
      }

      const { room, roomCode } = requireMember(socket, request);

      // A rematch can only be asked for once the game is over
      if (room.status !== 'finished') {
        throw appError('VALIDATION_ERROR', 'A rematch can only be requested after the game has finished');
      }

      const rematch = getRematchState(room, true);
      rematch.requests.add(socket.id);

      const voters = rematchVoters(room, rematch);

      console.log(
        `[Socket] Player ${socket.id} requested rematch in room ${roomCode} (${voters.length}/${room.players.length})`
      );

      // Broadcast updated rematch status
      io.to(roomCode).emit('rematch:statusUpdated', {
        playersReady: voters,
        totalPlayers: room.players.length,
      });

      // Start the countdown once all players want a rematch
      maybeStartRematchCountdown(io, room, rematch);

      ack(callback, { success: true });
    } catch (error) {
      sendError(
        socket,
        callback,
        toClientError(error, 'Failed to process rematch request', 'Error handling rematch request'),
        { emitFallback: false }
      );
    }
  });

  /**
   * Handle session restoration for reconnection
   */
  socket.on(SOCKET_EVENTS.RESTORE_SESSION, (request, callback) => {
    try {
      if (!request?.reconnectToken || !request?.roomCode) {
        throw appError('VALIDATION_ERROR', 'Reconnect token and room code are required');
      }

      const roomCode = cleanRoomCode(request.roomCode);
      const result = roomCode ? restorePlayer(socket, io, request.reconnectToken, roomCode) : null;

      if (!result) {
        throw appError('UNAUTHORIZED', 'Session not found or expired');
      }

      const { room, player } = result;

      console.log(`[Socket] Session restored for ${socket.id} in room ${room.code}`);

      // Broadcast to other players that player reconnected
      socket.to(room.code).emit(SOCKET_EVENTS.ROOM_UPDATED, { room });

      // Send response to reconnected player
      const response = {
        room,
        player,
        reconnected: true,
        reconnectToken: roomManager.getReconnectToken(socket.id),
      };
      if (typeof callback === 'function') {
        callback({ success: true, data: response });
      } else {
        socket.emit(SOCKET_EVENTS.SESSION_RESTORED, response);
      }
    } catch (error) {
      sendError(
        socket,
        callback,
        toClientError(error, 'Failed to restore session', 'Error restoring session')
      );
    }
  });

  // ============================================
  // Disconnection Handling
  // ============================================

  /**
   * Handle disconnection
   */
  socket.on(SOCKET_EVENTS.DISCONNECT, (reason) => {
    console.log(`[Socket] Client disconnected: ${socket.id} (${reason})`);

    // Get session to find room
    const session = roomManager.getSession(socket.id);

    if (session) {
      const room = roomManager.getRoom(session.roomCode);

      // The reconnection window starts now
      roomManager.updateSessionActivity(socket.id);

      // Don't immediately remove player - keep session for potential reconnection
      console.log(
        `[Socket] Player ${socket.id} disconnected from room ${session.roomCode}, session preserved for reconnection`
      );

      // Notify other players about disconnection (but player stays in room)
      if (room) {
        // Check if game is in progress
        const gameSession = gameSessionManager.getSession(session.roomCode);
        if (gameSession && room.status === 'playing') {
          // Notify with toast during active game
          socket.to(session.roomCode).emit('player:disconnected', {
            playerId: socket.id,
            playerName: session.player.name,
          });
        } else if (room.status === 'finished') {
          // Notify with modal during final results
          socket.to(session.roomCode).emit('game:playerLeftResults', {
            playerId: socket.id,
            playerName: session.player.name,
          });
        }

        socket.to(session.roomCode).emit(SOCKET_EVENTS.ROOM_UPDATED, { room });
      }
    }
  });
}

/**
 * Connect the room manager's background cleanup to the live server: players
 * who are connected never expire, and the room is told when cleanup removes
 * someone whose reconnection window ran out.
 * @param {import('socket.io').Server} io - Socket.IO server instance
 */
export function attachRoomCleanup(io) {
  roomManager.setConnectionChecker((socketId) => io.sockets.sockets.has(socketId));
  roomManager.setPlayerRemovedHandler((roomCode, socketId, room) => {
    afterPlayerLeft(io, roomCode, socketId, room);
  });
}

/**
 * Helper: Emit round complete event
 */
function emitRoundComplete(io, roomCode, gameSession) {
  // Only an open round of the room's current game can be completed, and only once
  if (gameSessionManager.getSession(roomCode) !== gameSession || gameSession.phase !== 'guessing') {
    return;
  }

  // Auto-submit any missing guesses
  gameSession.autoSubmitMissingGuesses();
  gameSession.beginResults();

  // Calculate results
  const roundResults = gameSession.calculateRoundResults();
  const standings = gameSession.getStandings();
  const currentCity = gameSession.getCurrentCity();

  // Emit round complete
  io.to(roomCode).emit(SOCKET_EVENTS.GAME_ROUND_COMPLETE, {
    roundNumber: gameSession.currentRound,
    targetCity: {
      name: currentCity.name,
      country: currentCity.country,
      lat: currentCity.latitude,
      lng: currentCity.longitude,
    },
    results: roundResults,
    standings,
  });

  // Start 10-second countdown before next round
  startAutoAdvanceCountdown(io, roomCode, gameSession);
}

/**
 * Helper: Start countdown for auto-advance
 * This handles the timer expiration case for round:all_ready
 */
function startAutoAdvanceCountdown(io, roomCode, gameSession) {
  // Clear any existing countdown interval
  gameSession.clearCountdownInterval();

  // Use 5 seconds for final round, 10 seconds for other rounds
  let countdown = gameSession.currentRound >= gameSession.totalRounds ? 5 : 10;

  // Store the interval in the game session so it can be cleared
  gameSession.countdownInterval = setInterval(() => {
    // Emit the current countdown value
    io.to(roomCode).emit('countdown:tick', {
      roundNumber: gameSession.currentRound,
      remainingSeconds: countdown,
    });

    // Check if countdown reached 0
    if (countdown <= 0) {
      console.log(`[Countdown] Timer reached 0 for room ${roomCode}`);
      gameSession.clearCountdownInterval();

      // Check if all players are ready (clicked continue) before timer expired
      if (!gameSession.areAllPlayersReady()) {
        // Timer expired, emit round:all_ready with partial readiness
        console.log(`[Countdown] Round timer expired in room ${roomCode}, advancing with partial readiness`);
        io.to(roomCode).emit(SOCKET_EVENTS.ROUND_ALL_READY, {
          roomCode,
          nextRound: gameSession.currentRound + 1,
        });
      } else {
        console.log(`[Countdown] All players already ready in room ${roomCode}`);
      }

      // Advance to next round or complete game
      advanceToNextRound(io, roomCode, gameSession);
      return;
    }

    // Decrement for next tick
    countdown--;
  }, 1000);
}

/**
 * Helper: Advance to next round or complete game
 */
function advanceToNextRound(io, roomCode, gameSession) {
  // Only from the results screen of the room's current game
  if (gameSessionManager.getSession(roomCode) !== gameSession || gameSession.phase !== 'results') {
    return;
  }

  console.log(`[advanceToNextRound] Called for room ${roomCode}, current round: ${gameSession.currentRound}, total: ${gameSession.totalRounds}`);

  // Check if game is complete
  if (gameSession.currentRound >= gameSession.totalRounds) {
    // Game complete
    console.log(`[advanceToNextRound] Game complete for room ${roomCode}`);
    gameSession.finish();
    const { finalStandings, winner } = gameSession.getFinalStandings();

    io.to(roomCode).emit(SOCKET_EVENTS.GAME_COMPLETE, {
      finalStandings,
      winner,
    });

    // Update room status
    const room = roomManager.getRoom(roomCode);
    if (room) {
      room.status = 'finished';
    }
  } else {
    // Advance to next round
    console.log(`[advanceToNextRound] Advancing to next round for room ${roomCode}`);
    gameSession.advanceRound();
    const startTime = gameSession.startRound();
    const currentCity = gameSession.getCurrentCity();

    console.log(`[advanceToNextRound] Emitting round:started for round ${gameSession.currentRound}, city: ${currentCity.name}`);

    io.to(roomCode).emit('round:started', {
      roundNumber: gameSession.currentRound,
      startTime,
      timerDuration: gameSession.timerDuration,
    });

    // Start round timer - all rounds use the configured timer duration
    gameSession.startRoundTimer(() => {
      handleRoundTimerExpiration(io, roomCode, gameSession);
    }, gameSession.timerDuration);
  }
}

/**
 * Helper: Handle round timer expiration
 */
function handleRoundTimerExpiration(io, roomCode, gameSession) {
  console.log(`[Socket] Round timer expired in room ${roomCode}`);

  // Auto-submit missing guesses and emit round complete
  emitRoundComplete(io, roomCode, gameSession);
}

/**
 * Get room manager statistics (for monitoring)
 * @returns {Object} Statistics object
 */
export function getRoomStats() {
  return roomManager.getStats();
}

/**
 * Get game session manager statistics (for monitoring)
 * @returns {Object} Statistics object
 */
export function getGameStats() {
  return gameSessionManager.getStats();
}
