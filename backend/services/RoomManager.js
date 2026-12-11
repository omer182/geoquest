/**
 * RoomManager Service
 *
 * Manages in-memory storage and operations for multiplayer rooms.
 * Handles room creation, joining, leaving, and cleanup.
 */
import { randomInt, randomUUID } from 'crypto';
import { SocketErrorCode } from '../types/socket-events.js';
/** Lowest and highest player cap a room may have */
const MIN_ROOM_PLAYERS = 2;
const MAX_ROOM_PLAYERS = 5;
/**
 * RoomManager class for managing multiplayer game rooms
 */
export class RoomManager {
    /**
     * In-memory storage for rooms (roomCode -> Room)
     */
    rooms = new Map();
    /**
     * In-memory storage for sessions (socketId -> Session)
     */
    sessions = new Map();
    /**
     * Session persistence window in milliseconds (5 minutes)
     */
    SESSION_TIMEOUT = 5 * 60 * 1000;
    /**
     * Room cleanup interval in milliseconds (1 minute)
     */
    CLEANUP_INTERVAL = 60 * 1000;
    /**
     * Room timeout when empty (10 minutes)
     */
    ROOM_TIMEOUT = 10 * 60 * 1000;
    /**
     * Cleanup interval timer
     */
    cleanupTimer = null;
    /**
     * Reconnect tokens (token -> socketId). The token is the only credential
     * that lets a new socket take over a player after a dropped connection.
     */
    reconnectTokens = new Map();
    /**
     * Upper bound on rooms held in memory at once
     */
    MAX_ROOMS = Math.max(1, Math.min(parseInt(process.env.MAX_ROOMS || '', 10) || 2000, 50000));
    /**
     * Optional check for whether a socket is still connected. A connected
     * player's session never expires; the timeout only runs after a disconnect.
     */
    isSocketConnected = null;
    /**
     * Optional hook called when the cleanup task removes a player from a room
     */
    onPlayerRemoved = null;
    constructor() {
        this.startCleanupTask();
    }
    /**
     * Generate a unique 5-digit numeric room code
     */
    generateRoomCode() {
        if (this.rooms.size >= this.MAX_ROOMS) {
            throw this.createError(SocketErrorCode.SERVER_BUSY, 'The server is busy, please try again in a few minutes');
        }
        // Random 5-digit number (10000-99999); bounded retries, never recursion
        for (let attempt = 0; attempt < 200; attempt++) {
            const code = randomInt(10000, 100000).toString();
            if (!this.rooms.has(code)) {
                return code;
            }
        }
        throw this.createError(SocketErrorCode.SERVER_BUSY, 'The server is busy, please try again in a few minutes');
    }
    /**
     * Set how the manager checks that a socket is still connected
     */
    setConnectionChecker(checker) {
        this.isSocketConnected = checker;
    }
    /**
     * Set the hook called when the cleanup task removes a player from a room
     */
    setPlayerRemovedHandler(handler) {
        this.onPlayerRemoved = handler;
    }
    /**
     * A socket is in at most one room: leave any other room it is still in
     */
    leaveOtherRooms(socketId, exceptRoomCode) {
        const session = this.sessions.get(socketId);
        if (session && session.roomCode !== exceptRoomCode) {
            this.leaveRoom(session.roomCode, socketId);
            // leaveRoom only drops the session when the player was found
            this.removeSession(socketId);
        }
    }
    /**
     * Create a new room
     */
    createRoom(playerName, socketId, maxPlayers = 5) {
        this.leaveOtherRooms(socketId);
        const requestedMax = Number.isInteger(maxPlayers) ? maxPlayers : MAX_ROOM_PLAYERS;
        maxPlayers = Math.min(MAX_ROOM_PLAYERS, Math.max(MIN_ROOM_PLAYERS, requestedMax));
        const roomCode = this.generateRoomCode();
        const now = Date.now();
        const host = {
            id: socketId,
            name: playerName,
            isReady: false,
            isHost: true,
            joinedAt: now,
        };
        const room = {
            code: roomCode,
            players: [host],
            maxPlayers,
            createdAt: now,
            status: 'waiting',
        };
        this.rooms.set(roomCode, room);
        // Create session for the host
        this.createSession(socketId, roomCode, host);
        return room;
    }
    /**
     * Join an existing room
     */
    joinRoom(roomCode, playerName, socketId) {
        const room = this.rooms.get(roomCode);
        if (!room) {
            throw this.createError(SocketErrorCode.ROOM_NOT_FOUND, `Room ${roomCode} not found`);
        }
        // Idempotent: a socket that is already in the room (e.g. a repeated or
        // stale reconnect request) must not be added a second time
        const existing = room.players.find((p) => p.id === socketId);
        if (existing) {
            return { room, player: existing };
        }
        this.leaveOtherRooms(socketId, roomCode);
        if (room.players.length >= room.maxPlayers) {
            throw this.createError(SocketErrorCode.ROOM_FULL, `Room ${roomCode} is full`);
        }
        if (room.status !== 'waiting') {
            throw this.createError(SocketErrorCode.GAME_IN_PROGRESS, 'Cannot join room while game is in progress');
        }
        const now = Date.now();
        const player = {
            id: socketId,
            name: playerName,
            isReady: false,
            isHost: false,
            joinedAt: now,
        };
        room.players.push(player);
        // Create session for the new player
        this.createSession(socketId, roomCode, player);
        return { room, player };
    }
    /**
     * Leave a room
     */
    leaveRoom(roomCode, socketId) {
        const room = this.rooms.get(roomCode);
        if (!room) {
            return { room: null, wasHost: false };
        }
        const playerIndex = room.players.findIndex((p) => p.id === socketId);
        if (playerIndex === -1) {
            return { room, wasHost: false };
        }
        const player = room.players[playerIndex];
        const wasHost = player.isHost;
        // Remove player from room
        room.players.splice(playerIndex, 1);
        // Remove session (only if it belongs to this room)
        if (this.sessions.get(socketId)?.roomCode === roomCode) {
            this.removeSession(socketId);
        }
        // If room is empty, delete it
        if (room.players.length === 0) {
            this.rooms.delete(roomCode);
            return { room: null, wasHost };
        }
        // If host left, assign new host
        if (wasHost && room.players.length > 0) {
            room.players[0].isHost = true;
        }
        return { room, wasHost };
    }
    /**
     * Update player ready status
     */
    setPlayerReady(roomCode, socketId, isReady) {
        const room = this.rooms.get(roomCode);
        if (!room) {
            throw this.createError(SocketErrorCode.ROOM_NOT_FOUND, `Room ${roomCode} not found`);
        }
        const player = room.players.find((p) => p.id === socketId);
        if (!player) {
            throw this.createError(SocketErrorCode.PLAYER_NOT_FOUND, 'Player not found in room');
        }
        player.isReady = isReady;
        // Update session
        const session = this.sessions.get(socketId);
        if (session) {
            session.player.isReady = isReady;
            session.lastActivityAt = Date.now();
        }
        return room;
    }
    /**
     * Get room by code
     */
    getRoom(roomCode) {
        return this.rooms.get(roomCode);
    }
    /**
     * Get all rooms (for debugging)
     */
    getAllRooms() {
        return Array.from(this.rooms.values());
    }
    /**
     * Create or update a session
     */
    createSession(socketId, roomCode, player) {
        this.removeSession(socketId);
        const now = Date.now();
        const session = {
            socketId,
            roomCode,
            player,
            createdAt: now,
            lastActivityAt: now,
            reconnectToken: randomUUID(),
        };
        this.sessions.set(socketId, session);
        this.reconnectTokens.set(session.reconnectToken, socketId);
    }
    /**
     * The secret a player needs to take their seat back after a reconnect.
     * Only ever sent to that player.
     */
    getReconnectToken(socketId) {
        return this.sessions.get(socketId)?.reconnectToken;
    }
    /**
     * Socket ID that currently holds a reconnect token (undefined if none)
     */
    getSocketIdForToken(reconnectToken) {
        return typeof reconnectToken === 'string' ? this.reconnectTokens.get(reconnectToken) : undefined;
    }
    /**
     * Get session by socket ID
     */
    getSession(socketId) {
        return this.sessions.get(socketId);
    }
    /**
     * Update session activity timestamp
     */
    updateSessionActivity(socketId) {
        const session = this.sessions.get(socketId);
        if (session) {
            session.lastActivityAt = Date.now();
        }
    }
    /**
     * Remove session
     */
    removeSession(socketId) {
        const session = this.sessions.get(socketId);
        if (session) {
            this.reconnectTokens.delete(session.reconnectToken);
            this.sessions.delete(socketId);
        }
    }
    /**
     * Restore session for reconnection. The caller proves who they are with
     * the reconnect token they were given when they created or joined the room;
     * socket IDs are public inside a room and are never accepted as proof.
     */
    restoreSession(reconnectToken, newSocketId, roomCode) {
        const previousSocketId = this.getSocketIdForToken(reconnectToken);
        const session = previousSocketId ? this.sessions.get(previousSocketId) : undefined;
        if (!session) {
            return null;
        }
        // Already restored onto this socket (repeated request)
        if (previousSocketId === newSocketId) {
            const current = this.rooms.get(session.roomCode);
            const self = current?.players.find((p) => p.id === newSocketId);
            return current && self && session.roomCode === roomCode
                ? { room: current, player: self, previousSocketId }
                : null;
        }
        // Check if session has expired
        const now = Date.now();
        if (now - session.lastActivityAt > this.SESSION_TIMEOUT) {
            this.removeSession(previousSocketId);
            return null;
        }
        // Verify room code matches
        if (session.roomCode !== roomCode) {
            return null;
        }
        const room = this.rooms.get(roomCode);
        if (!room) {
            this.removeSession(previousSocketId);
            return null;
        }
        // Find and update player in room
        const player = room.players.find((p) => p.id === previousSocketId);
        if (!player) {
            this.removeSession(previousSocketId);
            return null;
        }
        // The new socket may only sit in one room
        this.leaveOtherRooms(newSocketId, roomCode);
        this.removeSession(newSocketId);
        // Update player socket ID
        player.id = newSocketId;
        // Update session with new socket ID
        this.sessions.delete(previousSocketId);
        session.socketId = newSocketId;
        session.lastActivityAt = now;
        session.player = player;
        this.sessions.set(newSocketId, session);
        this.reconnectTokens.set(session.reconnectToken, newSocketId);
        return { room, player, previousSocketId };
    }
    /**
     * Start periodic cleanup task
     */
    startCleanupTask() {
        this.cleanupTimer = setInterval(() => {
            this.cleanupExpiredSessions();
            this.cleanupEmptyRooms();
        }, this.CLEANUP_INTERVAL);
    }
    /**
     * Clean up expired sessions
     */
    cleanupExpiredSessions() {
        const now = Date.now();
        const expiredSessions = [];
        for (const [socketId, session] of this.sessions.entries()) {
            // A connected player is active by definition; the timeout only counts
            // from the moment the connection dropped
            if (this.isSocketConnected && this.isSocketConnected(socketId)) {
                session.lastActivityAt = now;
                continue;
            }
            if (now - session.lastActivityAt > this.SESSION_TIMEOUT) {
                expiredSessions.push(socketId);
            }
        }
        expiredSessions.forEach((socketId) => {
            const session = this.sessions.get(socketId);
            if (session) {
                // Remove player from room if still there
                const { room } = this.leaveRoom(session.roomCode, socketId);
                this.removeSession(socketId);
                this.notifyPlayerRemoved(session.roomCode, socketId, room);
            }
        });
        if (expiredSessions.length > 0) {
            console.log(`[RoomManager] Cleaned up ${expiredSessions.length} expired sessions`);
        }
    }
    /**
     * Tell the registered hook (if any) that cleanup removed a player
     */
    notifyPlayerRemoved(roomCode, socketId, room) {
        if (!this.onPlayerRemoved)
            return;
        try {
            this.onPlayerRemoved(roomCode, socketId, room);
        }
        catch (error) {
            console.error('[RoomManager] Player-removed hook failed:', error);
        }
    }
    /**
     * Clean up old empty rooms, and players whose session no longer points at
     * the room they are listed in (nothing could ever remove those otherwise)
     */
    cleanupEmptyRooms() {
        const now = Date.now();
        const emptyRooms = [];
        for (const [code, room] of Array.from(this.rooms.entries())) {
            const orphans = room.players.filter((p) => this.sessions.get(p.id)?.roomCode !== code);
            orphans.forEach((orphan) => {
                const result = this.leaveRoom(code, orphan.id);
                this.notifyPlayerRemoved(code, orphan.id, result.room);
            });
        }
        for (const [code, room] of this.rooms.entries()) {
            if (room.players.length === 0 && now - room.createdAt > this.ROOM_TIMEOUT) {
                emptyRooms.push(code);
            }
        }
        emptyRooms.forEach((code) => this.rooms.delete(code));
        if (emptyRooms.length > 0) {
            console.log(`[RoomManager] Cleaned up ${emptyRooms.length} empty rooms`);
        }
    }
    /**
     * Stop cleanup task
     */
    destroy() {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }
    }
    /**
     * Create a standardized error
     */
    createError(code, message) {
        return { code, message };
    }
    /**
     * Get statistics (for monitoring)
     */
    getStats() {
        const totalPlayers = Array.from(this.rooms.values()).reduce((sum, room) => sum + room.players.length, 0);
        return {
            rooms: this.rooms.size,
            sessions: this.sessions.size,
            totalPlayers,
        };
    }
}
// Export singleton instance
export const roomManager = new RoomManager();
