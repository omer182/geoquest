/**
 * Security tests for the public Socket.IO API.
 *
 * Every test talks to a real Socket.IO server over a real connection and
 * awaits the server's answers, so a handler that stops enforcing a rule
 * fails here.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import { registerSocketHandlers } from '../src/handlers/socketHandlers.js';
import { roomManager } from '../services/RoomManager.js';
import { gameSessionManager } from '../services/GameSessionManager.js';
import {
  cleanGuess,
  cleanPlayerName,
  cleanRoomCode,
  IpLimiter,
  TokenBucket,
} from '../src/security.js';

let io;
let httpServer;
let port;
let clients;

/** Open a client connection and wait until it is connected */
function connect() {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`http://localhost:${port}`, {
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

/** Emit an event and resolve with the server's acknowledgement */
function request(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer to ${event}`)), 3000);
    socket.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

/** Resolve with the payload of the next `event` the socket receives */
function nextEvent(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A host and a guest in one room, both ready */
async function roomWithTwoPlayers() {
  const host = await connect();
  const guest = await connect();

  const created = await request(host, 'room:create', { playerName: 'Host' });
  const roomCode = created.data.room.code;
  const joined = await request(guest, 'room:join', { roomCode, playerName: 'Guest' });

  await request(host, 'player:ready', { roomCode, isReady: true });
  await request(guest, 'player:ready', { roomCode, isReady: true });

  return { host, guest, roomCode, created, joined };
}

/** Same, with the game started and round 1 open */
async function startedGame() {
  const game = await roomWithTwoPlayers();
  const started = nextEvent(game.host, 'game:started');
  const roundStarted = nextEvent(game.host, 'round:started');
  const startAck = await request(game.host, 'game:start', {
    roomCode: game.roomCode,
    difficulty: 'easy',
    timerDuration: 15,
  });
  expect(startAck.success).toBe(true);
  return { ...game, gameStarted: await started, roundStarted: await roundStarted };
}

beforeEach(async () => {
  clients = [];
  httpServer = createServer();
  io = new Server(httpServer, { transports: ['websocket'] });
  io.on('connection', (socket) => registerSocketHandlers(socket, io));
  await new Promise((resolve) => httpServer.listen(resolve));
  port = httpServer.address().port;
});

afterEach(async () => {
  clients.forEach((socket) => socket.disconnect());
  for (const room of roomManager.getAllRooms()) {
    gameSessionManager.deleteSession(room.code);
    [...room.players].forEach((p) => roomManager.leaveRoom(room.code, p.id));
  }
  await new Promise((resolve) => io.close(resolve));
});

describe('input validation', () => {
  it('accepts normal names and rejects everything else', () => {
    expect(cleanPlayerName('  Rio  ')).toBe('Rio');
    expect(cleanPlayerName('שלום')).toBe('שלום');
    expect(cleanPlayerName('a\u0000b\u001b[31m')).toBe('ab[31m');
    expect(cleanPlayerName('x'.repeat(20))).toBe('x'.repeat(20));
    expect(cleanPlayerName('x'.repeat(21))).toBeNull();
    expect(cleanPlayerName('   ')).toBeNull();
    expect(cleanPlayerName({ toString: () => 'x' })).toBeNull();
    expect(cleanPlayerName(['x'])).toBeNull();
    expect(cleanPlayerName(42)).toBeNull();
  });

  it('accepts only 5-digit room codes', () => {
    expect(cleanRoomCode('12345')).toBe('12345');
    expect(cleanRoomCode(12345)).toBe('12345');
    expect(cleanRoomCode('1234')).toBeNull();
    expect(cleanRoomCode('12345 ')).toBeNull();
    expect(cleanRoomCode('__proto__')).toBeNull();
    expect(cleanRoomCode({})).toBeNull();
  });

  it('accepts only finite coordinates and keeps nothing else from the guess', () => {
    expect(cleanGuess({ lat: 10, lng: 20, extra: 'x'.repeat(100) })).toEqual({ lat: 10, lng: 20 });
    expect(cleanGuess({ lat: 10, lng: 190 })).toEqual({ lat: 10, lng: 190 });
    expect(cleanGuess({ lat: '10', lng: 20 })).toBeNull();
    expect(cleanGuess({ lat: NaN, lng: 20 })).toBeNull();
    expect(cleanGuess({ lat: 91, lng: 20 })).toBeNull();
    expect(cleanGuess({ lat: 10, lng: Infinity })).toBeNull();
    expect(cleanGuess('here')).toBeNull();
    expect(cleanGuess(null)).toBeNull();
  });

  it('rejects a room:create with a name that is not a short string', async () => {
    const socket = await connect();

    for (const playerName of [{ a: 1 }, ['x'], 'x'.repeat(5000), '\u0000\u0001']) {
      const response = await request(socket, 'room:create', { playerName });
      expect(response.success).toBe(false);
      expect(response.error.code).toBe('VALIDATION_ERROR');
    }

    expect(roomManager.getStats().rooms).toBe(0);
  });

  it('clamps maxPlayers to the supported range', async () => {
    const socket = await connect();
    const response = await request(socket, 'room:create', {
      playerName: 'Host',
      maxPlayers: 1_000_000,
    });

    expect(response.data.room.maxPlayers).toBe(5);
  });

  it('does not leak internal error text for a bad difficulty', async () => {
    const { host, roomCode } = await roomWithTwoPlayers();

    for (const difficulty of ['__proto__', 'constructor', 'toString', { a: 1 }]) {
      const response = await request(host, 'game:start', { roomCode, difficulty });
      expect(response.success).toBe(false);
      expect(response.error.code).toBe('VALIDATION_ERROR');
      expect(response.error.message).not.toMatch(/is not a function|Cannot read|undefined/);
    }

    expect(gameSessionManager.hasSession(roomCode)).toBe(false);
  });
});

describe('one room per socket', () => {
  it('leaves the previous room when a socket creates another one', async () => {
    const socket = await connect();

    const codes = [];
    for (let i = 0; i < 4; i++) {
      const response = await request(socket, 'room:create', { playerName: 'Host' });
      expect(response.success).toBe(true);
      codes.push(response.data.room.code);
    }

    expect(roomManager.getStats()).toEqual({ rooms: 1, sessions: 1, totalPlayers: 1 });
    expect(roomManager.getRoom(codes[0])).toBeUndefined();
    expect(roomManager.getRoom(codes[3])).toBeDefined();
  });

  it('rate limits room creation per socket', async () => {
    const socket = await connect();

    const results = [];
    for (let i = 0; i < 12; i++) {
      results.push(await request(socket, 'room:create', { playerName: 'Host' }));
    }

    const limited = results.filter((r) => !r.success && r.error.code === 'RATE_LIMITED');
    expect(limited.length).toBeGreaterThan(0);
    expect(roomManager.getStats().rooms).toBe(1);
  });

  it('tells the old room when a player joins a different one', async () => {
    const { host, guest, roomCode } = await roomWithTwoPlayers();
    const other = await connect();
    const otherRoom = await request(other, 'room:create', { playerName: 'Other' });

    const left = nextEvent(host, 'player:left');
    await request(guest, 'room:join', {
      roomCode: otherRoom.data.room.code,
      playerName: 'Guest',
    });

    expect((await left).playerId).toBe(guest.id);
    expect(roomManager.getRoom(roomCode).players).toHaveLength(1);
  });
});

describe('room membership is enforced', () => {
  it('room:leave from an outsider changes nothing and reveals nothing', async () => {
    const { roomCode } = await startedGame();
    const outsider = await connect();

    const response = await request(outsider, 'room:leave', { roomCode });

    expect(response.success).toBe(true);
    expect(response.data.room).toBeNull();
    expect(gameSessionManager.hasSession(roomCode)).toBe(true);
    expect(roomManager.getRoom(roomCode).players).toHaveLength(2);
  });

  it('an outsider cannot submit a guess', async () => {
    const { roomCode } = await startedGame();
    const outsider = await connect();

    const response = await request(outsider, 'game:guessSubmitted', {
      roomCode,
      guess: { lat: 0, lng: 0 },
    });

    expect(response.success).toBe(false);
    expect(response.error.code).toBe('UNAUTHORIZED');
    expect(gameSessionManager.getSession(roomCode).roundGuesses.size).toBe(0);
  });

  it('a player in another room cannot submit a guess either', async () => {
    const { roomCode } = await startedGame();
    const outsider = await connect();
    await request(outsider, 'room:create', { playerName: 'Elsewhere' });

    const response = await request(outsider, 'game:guessSubmitted', {
      roomCode,
      guess: { lat: 0, lng: 0 },
    });

    expect(response.success).toBe(false);
    expect(gameSessionManager.getSession(roomCode).roundGuesses.size).toBe(0);
  });

  it('a player can only guess once per round', async () => {
    const { host, roomCode } = await startedGame();

    const first = await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });
    const second = await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });

    expect(first.success).toBe(true);
    expect(second.success).toBe(false);
    expect(second.error.code).toBe('VALIDATION_ERROR');

    const scores = gameSessionManager.getSession(roomCode).playerScores.get(host.id);
    expect(scores.roundScores).toHaveLength(1);
  });

  it('rejects malformed guesses instead of broadcasting them', async () => {
    const { host, roomCode } = await startedGame();

    for (const guess of [{ lat: 'x', lng: 1 }, { lat: 200, lng: 1 }, 'somewhere', { lat: 1 }]) {
      const response = await request(host, 'game:guessSubmitted', { roomCode, guess });
      expect(response.success).toBe(false);
    }

    expect(gameSessionManager.getSession(roomCode).roundGuesses.size).toBe(0);
  });

  it('round:player_ready ignores playerId and cannot skip an open round', async () => {
    const { host, guest, roomCode } = await startedGame();
    const outsider = await connect();

    // Outsider naming a real player
    const fromOutsider = await request(outsider, 'round:player_ready', {
      roomCode,
      playerId: host.id,
    });
    expect(fromOutsider.success).toBe(false);

    // A player naming the other player, while the round is still open
    const midRound = await request(guest, 'round:player_ready', { roomCode, playerId: host.id });
    expect(midRound.success).toBe(false);

    const session = gameSessionManager.getSession(roomCode);
    expect(session.readyPlayers.size).toBe(0);
    expect(session.currentRound).toBe(1);
  });

  it('one player cannot mark everyone ready on the results screen', async () => {
    const { host, guest, roomCode } = await startedGame();

    const roundComplete = nextEvent(host, 'game:roundComplete');
    await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });
    await request(guest, 'game:guessSubmitted', { roomCode, guess: { lat: 2, lng: 2 } });
    await roundComplete;

    const response = await request(guest, 'round:player_ready', { roomCode, playerId: host.id });
    expect(response.success).toBe(true);
    expect(response.data.readyCount).toBe(1);

    const again = await request(guest, 'round:player_ready', { roomCode, playerId: host.id });
    expect(again.data.readyCount).toBe(1);

    const session = gameSessionManager.getSession(roomCode);
    expect([...session.readyPlayers]).toEqual([guest.id]);
    expect(session.currentRound).toBe(1);
  });

  it('an outsider cannot request a rematch, and nobody can mid-game', async () => {
    const { host, roomCode } = await startedGame();
    const outsider = await connect();

    const fromOutsider = await request(outsider, 'game:rematchRequest', { roomCode });
    expect(fromOutsider.success).toBe(false);

    const midGame = await request(host, 'game:rematchRequest', { roomCode });
    expect(midGame.success).toBe(false);

    expect(gameSessionManager.getSession(roomCode).currentRound).toBe(1);
    expect(roomManager.getRoom(roomCode).status).toBe('playing');
  });

  it('the host cannot start a second game on top of a running one', async () => {
    const { host, roomCode } = await startedGame();
    const session = gameSessionManager.getSession(roomCode);

    const response = await request(host, 'game:start', { roomCode, difficulty: 'easy' });

    expect(response.success).toBe(false);
    expect(response.error.code).toBe('GAME_IN_PROGRESS');
    expect(gameSessionManager.getSession(roomCode)).toBe(session);
  });
});

describe('what clients are told', () => {
  it('game:started does not contain the answers', async () => {
    const { gameStarted } = await startedGame();

    expect(gameStarted.cities).toHaveLength(5);
    for (const city of gameStarted.cities) {
      expect(Object.keys(city).sort()).toEqual(['country', 'name']);
    }
  });

  it('game:roundComplete reveals the city and carries only clean guesses', async () => {
    const { host, guest, roomCode } = await startedGame();

    const roundComplete = nextEvent(guest, 'game:roundComplete');
    await request(host, 'game:guessSubmitted', {
      roomCode,
      guess: { lat: 1, lng: 1, junk: 'x'.repeat(200) },
    });
    await request(guest, 'game:guessSubmitted', { roomCode, guess: { lat: 2, lng: 2 } });
    const data = await roundComplete;

    expect(typeof data.targetCity.lat).toBe('number');
    expect(typeof data.targetCity.lng).toBe('number');
    for (const result of data.results) {
      expect(Object.keys(result.guess).sort()).toEqual(['lat', 'lng']);
    }
  });

  it('the room object sent to clients holds no token, timer or rematch state', async () => {
    const { host, created, joined } = await roomWithTwoPlayers();

    const updated = nextEvent(host, 'room:updated');
    await request(host, 'player:ready', { roomCode: created.data.room.code, isReady: true });
    const { room } = await updated;

    const text = JSON.stringify(room);
    expect(text).not.toContain(created.data.reconnectToken);
    expect(text).not.toContain(joined.data.reconnectToken);
    expect(Object.keys(room).sort()).toEqual(['code', 'createdAt', 'maxPlayers', 'players', 'status']);
    for (const player of room.players) {
      expect(Object.keys(player).sort()).toEqual(['id', 'isHost', 'isReady', 'joinedAt', 'name']);
    }
  });
});

describe('reconnection', () => {
  it('a socket ID is not enough to take over a player', async () => {
    const { host, roomCode } = await roomWithTwoPlayers();
    const attacker = await connect();

    const viaRestore = await request(attacker, 'session:restore', {
      previousSocketId: host.id,
      reconnectToken: host.id,
      roomCode,
    });
    expect(viaRestore.success).toBe(false);

    const viaJoin = await request(attacker, 'room:join', {
      roomCode,
      playerName: 'Host',
      previousSocketId: host.id,
      reconnectToken: host.id,
    });
    // Falls through to a normal join; the room is still waiting, so the
    // attacker simply becomes a third, separate player
    expect(viaJoin.success).toBe(true);
    expect(viaJoin.data.reconnected).toBe(false);

    const room = roomManager.getRoom(roomCode);
    expect(room.players.map((p) => p.id)).toContain(host.id);
    expect(room.players.find((p) => p.isHost).id).toBe(host.id);
  });

  it('the reconnect token gives a real player their seat back mid-game', async () => {
    const { host, guest, roomCode, joined } = await startedGame();
    const oldGuestId = guest.id;

    guest.disconnect();
    await sleep(50);

    const guestAgain = await connect();
    const response = await request(guestAgain, 'room:join', {
      roomCode,
      playerName: 'Guest',
      reconnectToken: joined.data.reconnectToken,
    });

    expect(response.success).toBe(true);
    expect(response.data.reconnected).toBe(true);
    expect(response.data.player.id).toBe(guestAgain.id);
    expect(response.data.reconnectToken).toBe(joined.data.reconnectToken);

    const room = roomManager.getRoom(roomCode);
    expect(room.players).toHaveLength(2);
    expect(room.players.map((p) => p.id)).not.toContain(oldGuestId);

    // The seat in the running game moved with them: they can guess and the round completes
    const roundComplete = nextEvent(guestAgain, 'game:roundComplete');
    await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });
    const guess = await request(guestAgain, 'game:guessSubmitted', {
      roomCode,
      guess: { lat: 2, lng: 2 },
    });
    expect(guess.success).toBe(true);

    const data = await roundComplete;
    expect(data.results.map((r) => r.playerId).sort()).toEqual([guestAgain.id, host.id].sort());
  });

  it('a token for one room does not work in another', async () => {
    const { roomCode, joined } = await roomWithTwoPlayers();
    const other = await connect();
    const otherRoom = await request(other, 'room:create', { playerName: 'Other' });
    const attacker = await connect();

    const response = await request(attacker, 'session:restore', {
      reconnectToken: joined.data.reconnectToken,
      roomCode: otherRoom.data.room.code,
    });

    expect(response.success).toBe(false);
    expect(roomManager.getRoom(roomCode).players).toHaveLength(2);
  });
});

describe('leaving', () => {
  it('a player leaving mid-game does not end the game for the others', async () => {
    const { host, guest, roomCode } = await startedGame();

    const roundComplete = nextEvent(host, 'game:roundComplete');
    await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });
    const left = await request(guest, 'room:leave', { roomCode });
    expect(left.success).toBe(true);

    // The round completes without waiting for the player who left
    const data = await roundComplete;
    expect(data.results.map((r) => r.playerId)).toEqual([host.id]);
    expect(gameSessionManager.hasSession(roomCode)).toBe(true);
  });

  it('the game session is deleted when the last player leaves', async () => {
    const { host, guest, roomCode } = await startedGame();

    await request(guest, 'room:leave', { roomCode });
    await request(host, 'room:leave', { roomCode });

    expect(gameSessionManager.hasSession(roomCode)).toBe(false);
    expect(roomManager.getRoom(roomCode)).toBeUndefined();
  });
});

describe('rate limit primitives', () => {
  it('a token bucket allows its burst and then refuses', () => {
    const bucket = new TokenBucket(3, 0.001);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('the IP limiter caps open connections and frees them on disconnect', () => {
    const limiter = new IpLimiter({
      ipMaxConnections: 2,
      ipConnectBurst: 100,
      ipConnectPerSecond: 1,
      ipCreateBurst: 1,
      ipCreatePerSecond: 0.001,
      ipJoinBurst: 1,
      ipJoinPerSecond: 0.001,
    });

    expect(limiter.connect('1.2.3.4')).toBe(true);
    expect(limiter.connect('1.2.3.4')).toBe(true);
    expect(limiter.connect('1.2.3.4')).toBe(false);
    expect(limiter.connect('5.6.7.8')).toBe(true);

    limiter.disconnect('1.2.3.4');
    expect(limiter.connect('1.2.3.4')).toBe(true);

    expect(limiter.allow('1.2.3.4', 'create')).toBe(true);
    expect(limiter.allow('1.2.3.4', 'create')).toBe(false);

    limiter.destroy();
  });
});

describe('rematch', () => {
  it('starts like a normal game: round:started is sent and the round timer runs', async () => {
    const { host, guest, roomCode } = await startedGame();

    // Fast-forward the first game to its end
    const session = gameSessionManager.getSession(roomCode);
    session.clearRoundTimer();
    session.currentRound = session.totalRounds;
    const gameComplete = nextEvent(host, 'game:complete');
    await request(host, 'game:guessSubmitted', { roomCode, guess: { lat: 1, lng: 1 } });
    await request(guest, 'game:guessSubmitted', { roomCode, guess: { lat: 2, lng: 2 } });
    await request(host, 'round:player_ready', { roomCode });
    await request(guest, 'round:player_ready', { roomCode });
    await gameComplete;

    const restarted = nextEvent(guest, 'game:started', 15000);
    const roundStarted = nextEvent(guest, 'round:started', 15000);
    await request(host, 'game:rematchRequest', { roomCode });
    await request(guest, 'game:rematchRequest', { roomCode });

    expect((await restarted).cities).toHaveLength(5);
    const round = await roundStarted;
    expect(round.roundNumber).toBe(1);
    expect(round.timerDuration).toBe(15);

    const rematchSession = gameSessionManager.getSession(roomCode);
    expect(rematchSession).not.toBe(session);
    expect(rematchSession.roundTimer).not.toBeNull();
    expect(rematchSession.phase).toBe('guessing');
  }, 20000);
});

describe('per-IP connection slots', () => {
  it('are released when the connection closes before the socket ever connects', async () => {
    const { EventEmitter } = await import('events');
    const { ipLimitMiddleware } = await import('../src/security.js');

    const limiter = new IpLimiter();
    const middleware = ipLimitMiddleware(limiter);

    const fakeSocket = () => {
      const socket = new EventEmitter();
      socket.conn = new EventEmitter();
      socket.conn.readyState = 'open';
      socket.handshake = { headers: { 'cf-connecting-ip': '192.0.2.1' }, address: '10.0.0.1' };
      socket.data = {};
      return socket;
    };

    // Client goes away after the middleware ran; 'disconnect' never fires
    const vanished = fakeSocket();
    middleware(vanished, () => {});
    expect(limiter.entries.get('192.0.2.1').connections).toBe(1);
    vanished.conn.emit('close');
    expect(limiter.entries.get('192.0.2.1').connections).toBe(0);

    // A normal connection is released exactly once
    const normal = fakeSocket();
    middleware(normal, () => {});
    normal.emit('disconnect');
    normal.conn.emit('close');
    expect(limiter.entries.get('192.0.2.1').connections).toBe(0);

    // A connection that is already closed is refused and not counted
    const dead = fakeSocket();
    dead.conn.readyState = 'closed';
    let refused = null;
    middleware(dead, (err) => { refused = err; });
    expect(refused).toBeInstanceOf(Error);
    expect(limiter.entries.get('192.0.2.1').connections).toBe(0);

    limiter.destroy();
  });
});
