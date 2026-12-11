/**
 * Input validation and rate limiting for the public, unauthenticated
 * Socket.IO API. Nothing a client sends is trusted: every value is checked
 * here before it is stored, broadcast or logged.
 */

export const MAX_PLAYER_NAME_LENGTH = 20;

/** Reads a positive number from the environment, falling back to a default */
function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Limits. The per-socket ones are the main control; the per-IP ones are a
 * loose backstop sized for a whole party playing from one home connection.
 * Every value can be overridden with an environment variable.
 */
export const LIMITS = {
  /** Largest Socket.IO message accepted, in bytes (real messages are < 300 bytes) */
  maxMessageBytes: envNumber('MAX_MESSAGE_BYTES', 10_000),

  /** Any event, per socket: burst and refill per second */
  eventBurst: envNumber('RL_EVENT_BURST', 60),
  eventPerSecond: envNumber('RL_EVENT_PER_SECOND', 20),

  /** room:create, per socket */
  createBurst: envNumber('RL_CREATE_BURST', 5),
  createPerSecond: envNumber('RL_CREATE_PER_SECOND', 1 / 10),

  /** room:join and session:restore, per socket */
  joinBurst: envNumber('RL_JOIN_BURST', 10),
  joinPerSecond: envNumber('RL_JOIN_PER_SECOND', 1 / 3),

  /** Rejected events after which a socket is disconnected */
  maxViolations: envNumber('RL_MAX_VIOLATIONS', 200),

  /** Per IP: open connections, and how fast new ones may be opened */
  ipMaxConnections: envNumber('RL_IP_MAX_CONNECTIONS', 40),
  ipConnectBurst: envNumber('RL_IP_CONNECT_BURST', 60),
  ipConnectPerSecond: envNumber('RL_IP_CONNECT_PER_SECOND', 1),

  /** Per IP: room creation and join attempts */
  ipCreateBurst: envNumber('RL_IP_CREATE_BURST', 20),
  ipCreatePerSecond: envNumber('RL_IP_CREATE_PER_SECOND', 1 / 6),
  ipJoinBurst: envNumber('RL_IP_JOIN_BURST', 60),
  ipJoinPerSecond: envNumber('RL_IP_JOIN_PER_SECOND', 1),
};

/**
 * Control and invisible formatting characters: C0/C1 controls, zero-width
 * space, bidi marks and overrides, line/paragraph separators, BOM. The
 * zero-width joiner stays: emoji sequences need it.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Validate a player name.
 * @param {unknown} value - Value sent by the client
 * @returns {string|null} The cleaned name, or null if it is not acceptable
 */
export function cleanPlayerName(value) {
  if (typeof value !== 'string' || value.length > MAX_PLAYER_NAME_LENGTH * 4) {
    return null;
  }

  const name = value.replace(UNSAFE_NAME_CHARS, '').replace(/\s+/g, ' ').trim();
  if (name.length === 0 || Array.from(name).length > MAX_PLAYER_NAME_LENGTH) {
    return null;
  }

  return name;
}

/**
 * Validate a room code (exactly 5 digits).
 * @param {unknown} value - Value sent by the client
 * @returns {string|null} The room code as a string, or null if malformed
 */
export function cleanRoomCode(value) {
  const code = typeof value === 'number' ? String(value) : value;
  return typeof code === 'string' && /^\d{5}$/.test(code) ? code : null;
}

/**
 * Validate a guess. Returns a fresh object holding only the coordinates, so
 * nothing else the client attached is stored or broadcast.
 * Longitude may be outside ±180 because the map wraps around the date line.
 * @param {unknown} value - Value sent by the client
 * @returns {{lat: number, lng: number}|null}
 */
export function cleanGuess(value) {
  if (!value || typeof value !== 'object') return null;

  const { lat, lng } = value;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -540 || lng > 540) return null;

  return { lat, lng };
}

/**
 * Token bucket: holds up to `capacity` tokens and refills continuously.
 */
export class TokenBucket {
  /**
   * @param {number} capacity - Burst size
   * @param {number} refillPerSecond - Tokens added per second
   */
  constructor(capacity, refillPerSecond) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.tokens = capacity;
    this.updatedAt = Date.now();
  }

  refill() {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, now - this.updatedAt) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillPerSecond);
    this.updatedAt = now;
  }

  /**
   * Take one token.
   * @returns {boolean} False when the bucket is empty
   */
  take() {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** @returns {boolean} True when the bucket is back to its full burst */
  isFull() {
    this.refill();
    return this.tokens >= this.capacity;
  }
}

/**
 * The client's IP address. Behind Cloudflare the real address is in
 * CF-Connecting-IP (set by Cloudflare, so a client cannot forge it there);
 * otherwise the first X-Forwarded-For hop, then the socket's own address.
 * @param {import('socket.io').Socket} socket
 * @returns {string}
 */
export function clientIp(socket) {
  const headers = socket.handshake?.headers || {};
  const fromCloudflare = headers['cf-connecting-ip'];
  if (typeof fromCloudflare === 'string' && fromCloudflare.length > 0) {
    return fromCloudflare.trim().slice(0, 64);
  }

  const forwarded = headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }

  return socket.handshake?.address || 'unknown';
}

/**
 * Per-IP limits: a loose backstop behind the per-socket limits, so one
 * address cannot get around them by opening many sockets.
 */
export class IpLimiter {
  constructor(limits = LIMITS) {
    this.limits = limits;
    /** @type {Map<string, {connections: number, connect: TokenBucket, create: TokenBucket, join: TokenBucket}>} */
    this.entries = new Map();

    // Forget addresses that are idle and back to full allowance
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref?.();
  }

  entry(ip) {
    let entry = this.entries.get(ip);
    if (!entry) {
      const l = this.limits;
      entry = {
        connections: 0,
        connect: new TokenBucket(l.ipConnectBurst, l.ipConnectPerSecond),
        create: new TokenBucket(l.ipCreateBurst, l.ipCreatePerSecond),
        join: new TokenBucket(l.ipJoinBurst, l.ipJoinPerSecond),
      };
      this.entries.set(ip, entry);
    }
    return entry;
  }

  /**
   * Register a new connection.
   * @returns {boolean} False when the address has too many or opens them too fast
   */
  connect(ip) {
    const entry = this.entry(ip);
    if (entry.connections >= this.limits.ipMaxConnections || !entry.connect.take()) {
      return false;
    }
    entry.connections += 1;
    return true;
  }

  disconnect(ip) {
    const entry = this.entries.get(ip);
    if (entry && entry.connections > 0) {
      entry.connections -= 1;
    }
  }

  /**
   * @param {string} ip
   * @param {'create'|'join'} action
   * @returns {boolean} False when the address used up its allowance
   */
  allow(ip, action) {
    return this.entry(ip)[action].take();
  }

  sweep() {
    for (const [ip, entry] of this.entries) {
      if (
        entry.connections === 0 &&
        entry.connect.isFull() &&
        entry.create.isFull() &&
        entry.join.isFull()
      ) {
        this.entries.delete(ip);
      }
    }
  }

  destroy() {
    clearInterval(this.sweepTimer);
    this.entries.clear();
  }
}

/**
 * Socket.IO server middleware that applies the per-IP connection limits and
 * hands the limiter to the event handlers through socket.data.
 * @param {IpLimiter} limiter
 */
export function ipLimitMiddleware(limiter) {
  return (socket, next) => {
    const ip = clientIp(socket);
    const connection = socket.conn;

    // Already gone: nothing to count
    if (connection && connection.readyState !== 'open') {
      next(new Error('Connection closed'));
      return;
    }

    if (!limiter.connect(ip)) {
      next(new Error('Too many connections, please try again shortly'));
      return;
    }

    socket.data.ip = ip;
    socket.data.ipLimiter = limiter;

    // Release the slot when the underlying connection closes. The socket's own
    // 'disconnect' event is not enough: it never fires for a client that goes
    // away between this middleware and the connection event, which would leak
    // a slot each time.
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        limiter.disconnect(ip);
      }
    };
    if (connection) {
      connection.once('close', release);
    }
    socket.once('disconnect', release);

    next();
  };
}
