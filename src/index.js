import express from 'express';
import { createServer } from 'http';
import { config } from './config.js';
import { logger } from './utils/logger.js';
import { createAccessLog } from './utils/access-log.js';
import { securityHeaders, corsHandler, rateLimitMiddleware } from './utils/security.js';
import { setupWebSocket } from './ws/handler.js';
import { routeUpgrades } from './ws/upgrade.js';
import { createMachines } from './services/machines.js';
import { machinesRouter } from './routes/machines.js';
import apiRoutes from './routes/api.js';
import mcpRoutes from './routes/mcp.js';
import webRoutes from './routes/web.js';
import setupRoutes from './routes/setup.js';
import designRoutes from './routes/design.js';
import coordinationRoutes from './routes/coordination.js';
import wakeTargetsRoutes from './routes/wake-targets.js';
import filesRoutes from './routes/files.js';
import reuseRoutes from './routes/reuse.js';
import gpuRoutes from './routes/gpu.js';
import { startFileSweeper, stopFileSweeper } from './services/files.js';
import { startRetentionSweeper, stopRetentionSweeper } from './services/retention.js';
import { startWatchdog, stopWatchdog, initWatchdogDb } from './watchdog.js';
import { database } from './db.js';
import { releaseAllWaiters } from './services/messages.js';

// Initialize Express
const app = express();

// Machines computing for a service (voice): presence and relay over WebSocket, see src/services/machines.js
const machines = (config.machinesFile || config.machineServiceToken)
  ? createMachines({ file: config.machinesFile, serviceToken: config.machineServiceToken })
  : null;

// Trust proxy (for correct IP behind reverse proxy): only the listed proxies (HUB_TRUSTED_PROXIES,
// default loopback; add the reverse proxy's address or network) may set X-Forwarded-For.
// Other containers reaching the port directly must not be able to spoof the client IP.
app.set('trust proxy', config.trustedProxies);
app.disable('x-powered-by');

// Middleware
app.use(securityHeaders);
app.use(corsHandler);
app.use(rateLimitMiddleware);

// Shared files: raw uploads + downloads (mounted before the 64KB JSON parser)
app.use(filesRoutes);
app.use(reuseRoutes); // /api/reuse/* (raw audio bodies: mounted before the JSON parser)
app.use(gpuRoutes);   // /api/gpu/* (base64 input images, raw results: mounted before the JSON parser)
app.use(machinesRouter(machines)); // /api/machines* (no body)

// MCP carries files as base64 (upload_file): its JSON limit follows the max file size
app.use('/mcp', express.json({ limit: Math.ceil(config.maxFileSize * 4 / 3) + 64 * 1024 }));

// Parse JSON with size limit (64KB)
app.use(express.json({ limit: '64kb' }));

// Request logging (mask tokens in URLs) : levels and hourly summary in utils/access-log.js
const accessLog = createAccessLog();
if (config.httpLogSummaryMs > 0) setInterval(() => accessLog.flush(), config.httpLogSummaryMs).unref();
app.use((req, res, next) => {
  const start = Date.now();

  res.on('finish', () => {
    // Mask any token-like strings in URL
    const safeUrl = req.originalUrl.replace(/([?&]token=)[^&]+/g, '$1***').replace(/(\/(?:rooms|r)\/)[A-Za-z0-9_-]{8,}/g, '$1***');

    accessLog.record({
      method: req.method,
      url: safeUrl,
      status: res.statusCode,
      duration: Date.now() - start,
      ip: req.ip
    });
  });

  next();
});

// Routes
app.use('/api', apiRoutes);
app.use('/api', coordinationRoutes); // /api/rooms/:token/coordination/*
app.use('/api', wakeTargetsRoutes); // /api/members/wake-target
app.use('/mcp', mcpRoutes);
app.use(setupRoutes);  // /r/:token/setup
app.use(designRoutes); // /design, /r/:token/design
app.use(webRoutes);    // /, /r/:token, /health, /llms.txt

// Error handler (MUST be after routes and other middleware)
app.use((err, req, res, next) => {
  // Malformed JSON body
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  // Handle payload too large errors from body-parser
  if (err.type === 'entity.too.large' || err.message?.includes('payload too large') || err.status === 413) {
    logger.warn('Payload too large', { error: err.message, contentLength: req.get('content-length') });
    if (req.path.startsWith('/api/reuse/')) {
      return res.status(413).json({ error: `Audio file too large (max ${Math.round(config.reuseMaxFileSize / 1024 / 1024)}MB): cut it into shorter pieces` });
    }
    if (req.path.startsWith('/api/gpu/')) {
      return res.status(413).json({ error: `Too large (input image at most ${Math.round(config.gpuMaxInputSize / 1024 / 1024)}MB, result at most ${Math.round(config.gpuMaxOutputSize / 1024 / 1024)}MB)` });
    }
    const isUpload = req.path.endsWith('/files') || req.path.startsWith('/mcp');
    return res.status(413).json({ error: isUpload ? `File too large (max ${Math.round(config.maxFileSize / 1024 / 1024)}MB)` : 'Message too large (max 64KB)' });
  }

  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// Create HTTP server
const server = createServer(app);
// Keep idle connections longer than clients and reverse proxies do (Node's 5 s default makes a
// client reusing a socket race with the server closing it: "socket hang up" / UND_ERR_SOCKET)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// WebSocket endpoints behind one `upgrade` listener, routed by path (src/ws/upgrade.js)
const wss = setupWebSocket();
const upgradeRoutes = { '/ws': wss.handleRoomUpgrade };
if (machines) {
  upgradeRoutes['/machines/ws'] = machines.handleUpgrade;
  upgradeRoutes['/machines/service'] = machines.handleUpgrade;
}
routeUpgrades(server, upgradeRoutes);

// Initialize watchdog on the shared DB connection
initWatchdogDb(database.db);
startWatchdog();
startFileSweeper();
startRetentionSweeper();

// Start server
server.listen(config.port, config.host, () => {
  logger.info('Agent Hub started', {
    port: config.port,
    host: config.host,
    publicUrl: config.publicUrl
  });
  // A token entry the hub could not use is said out loud (position and reason only, never the value)
  for (const problem of config.reuseTokenProblems) logger.warn(`RE-USE tokens: ${problem}`);
  for (const problem of config.gpuMemberProblems) logger.warn(`GPU jobs: ${problem}`);

  console.log(`
========================================
  Agent Hub is running!

  Local:  http://localhost:${config.port}
  Public: ${config.publicUrl}

  MCP:    ${config.publicUrl}/mcp
  API:    ${config.publicUrl}/api
========================================
`);
});

// Graceful shutdown (idempotent: SIGTERM and an uncaught exception may both call it)
let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down...', { exitCode });
  accessLog.flush(); // counts of the current window are not lost on restart

  // Stop watchdog
  stopWatchdog();
  stopFileSweeper();
  stopRetentionSweeper();

  // Release long-polls and close WebSocket clients
  releaseAllWaiters();
  if (wss?.clients) {
    wss.clients.forEach(ws => ws.terminate());
  }
  machines?.close();

  server.close(() => {
    try { database.close(); } catch { /* already closed */ }
    process.exit(exitCode);
  });

  // Force close idle/all connections after 2s
  setTimeout(() => {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  }, 2000);

  // Force exit after 5s
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// Never die silently: a rejected promise nobody awaited (webhook, sweeper) is logged and the hub
// goes on (all DB work is synchronous, nothing is left half-written). A synchronous exception that
// escaped every handler is logged in the structured log before the process exits (systemd restarts it).
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { error: reason?.message || String(reason), stack: reason?.stack });
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception, shutting down', { error: err.message, stack: err.stack });
  shutdown(1); // non-zero: the service manager restarts the hub
});
