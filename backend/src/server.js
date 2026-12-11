import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import {
  registerSocketHandlers,
  attachRoomCleanup,
  getRoomStats,
} from './handlers/socketHandlers.js';
import { LIMITS, IpLimiter, ipLimitMiddleware } from './security.js';

// Load environment variables
dotenv.config();

// Validate required environment variables
const PORT = parseInt(process.env.PORT || '3001', 10);
const corsOriginEnv = process.env.CORS_ORIGIN || 'http://localhost:5173';
const nodeEnv = process.env.NODE_ENV || 'development';

// Parse CORS origins - support comma-separated list or single origin
const corsOrigin = corsOriginEnv.includes(',')
  ? corsOriginEnv.split(',').map(origin => origin.trim())
  : corsOriginEnv;

// Warn if using defaults
if (!process.env.CORS_ORIGIN) {
  console.warn('[Server] Warning: CORS_ORIGIN not set, using default:', corsOrigin);
}

const app = express();
const httpServer = createServer(app);

// Don't advertise the framework, and send basic hardening headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  next();
});

// Configure CORS for Express
app.use(
  cors({
    origin: corsOrigin,
    credentials: true,
  })
);

// Configure Socket.IO with enhanced settings
const io = new Server(httpServer, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST'],
    credentials: true,
  },
  // Connection health monitoring settings
  pingInterval: 25000, // Send ping every 25 seconds
  pingTimeout: 10000, // Wait 10 seconds for pong before considering connection dead
  // Transport configuration
  transports: ['websocket', 'polling'],
  // Real messages are a few hundred bytes; refuse anything large
  maxHttpBufferSize: LIMITS.maxMessageBytes,
});

// Per-IP connection limits (loose backstop behind the per-socket limits)
io.use(ipLimitMiddleware(new IpLimiter()));

// Let room cleanup see which players are connected, and tell rooms about removals
attachRoomCleanup(io);

// Basic health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// Stats endpoint for monitoring. Internal only: a request that came in
// through the reverse proxy (Cloudflare / Traefik add these headers) gets a 404.
app.get('/stats', (req, res) => {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const stats = getRoomStats();
  res.json({
    ...stats,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// Socket.IO connection handler
io.on('connection', (socket) => {
  console.log(`[Socket.IO] Client connected: ${socket.id}`);

  // Register all event handlers for this socket
  registerSocketHandlers(socket, io);

  // Track connection metadata
  socket.data.connectTime = Date.now();
  socket.data.reconnectCount = 0;

  // Log when client successfully connects
  socket.emit('connect_success', {
    socketId: socket.id,
    timestamp: Date.now(),
  });
});

// Error handling for uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('[Server] Uncaught Exception:', error);
  // Log but don't exit - let the process manager handle restarts
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Server] Unhandled Rejection at:', promise, 'reason:', reason);
});

// Start server
httpServer.listen(PORT, () => {
  console.log(`[Server] GeoQuest backend running on port ${PORT}`);
  console.log(`[Server] CORS origin: ${corsOrigin}`);
  console.log(`[Server] Environment: ${nodeEnv}`);
  console.log(`[Socket.IO] Ping interval: 25000ms`);
  console.log(`[Socket.IO] Ping timeout: 10000ms`);
  console.log(`[Socket.IO] Transports: websocket, polling`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('[Server] SIGTERM received, closing server...');

  // Close Socket.IO connections gracefully
  io.close(() => {
    console.log('[Socket.IO] All connections closed');
  });

  // Close HTTP server
  httpServer.close(() => {
    console.log('[Server] Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('[Server] SIGINT received, closing server...');

  // Close Socket.IO connections gracefully
  io.close(() => {
    console.log('[Socket.IO] All connections closed');
  });

  // Close HTTP server
  httpServer.close(() => {
    console.log('[Server] Server closed');
    process.exit(0);
  });
});
