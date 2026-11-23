import { WebSocketServer } from 'ws';
import { database } from '../db.js';
import { compareTokens, maskToken } from '../utils/tokens.js';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';
import { postMessage, setWsBroadcaster, setWsRevoker } from '../services/messages.js';
import { checkRateLimit } from '../utils/security.js';

// Track connected clients by room
const roomClients = new Map(); // roomId -> Set<{ws, member, token, alive}>

// Hard cap of live sockets per room (a room has at most config.maxMembersPerRoom members)
const MAX_WS_PER_ROOM = 200;

/** Close the sockets of a room whose member matches the predicate (token rotated, member left, room deleted). */
function closeRoomClients(roomId, predicate, code, reason) {
  const clients = roomClients.get(roomId);
  if (!clients) return;
  for (const client of [...clients]) {
    if (!predicate(client.member)) continue;
    clients.delete(client);
    client.revoked = true; // the member did not leave: no member_left on close
    try { client.ws.close(code, reason); } catch { /* already closed */ }
  }
  if (clients.size === 0) roomClients.delete(roomId);
}

/**
 * Set up WebSocket server on existing HTTP server
 */
export function setupWebSocket() {
  // noServer: the hub has one `upgrade` listener that routes by path (src/ws/upgrade.js); a server attached with
  // {server, path} would answer 400 to the upgrades of every other endpoint
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxMessageSize + 4096 // reject oversized frames before parsing
  });
  wss.handleRoomUpgrade = (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));

  // Make REST / MCP / watchdog messages reach WebSocket clients too
  setWsBroadcaster((roomId, message) => broadcastToRoom(roomId, message));
  // Let token rotation / leave / room deletion close the sockets they invalidate
  setWsRevoker(closeRoomClients);

  wss.on('connection', (ws, req) => {
    // Extract token from query string
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      ws.close(4001, 'Bad request');
      return;
    }
    const token = url.searchParams.get('token');

    if (!token) {
      ws.close(4001, 'Token required');
      return;
    }

    // Validate token
    const member = database.getMemberByToken(token);
    if (!member) {
      ws.close(4003, 'Invalid token');
      return;
    }

    // Update last seen
    database.updateMemberLastSeen(member.id);

    // Add to room clients
    if (!roomClients.has(member.room_id)) {
      roomClients.set(member.room_id, new Set());
    }
    if (roomClients.get(member.room_id).size >= MAX_WS_PER_ROOM) {
      ws.close(4029, 'Too many connections for this room');
      return;
    }
    const client = { ws, member, token, alive: true };
    ws.on('pong', () => { client.alive = true; });
    roomClients.get(member.room_id).add(client);

    logger.info('WebSocket connected', {
      roomId: member.room_id,
      memberName: member.name,
      token: maskToken(token)
    });

    // Notify others of join
    broadcastToRoom(member.room_id, {
      type: 'member_joined',
      name: member.name,
      role: member.role
    }, ws);

    // Handle incoming messages
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        handleMessage(client, msg);
      } catch (err) {
        safeSend(ws, { type: 'error', message: 'Invalid JSON' });
      }
    });

    // Handle disconnect
    ws.on('close', () => {
      const set = roomClients.get(member.room_id);
      set?.delete(client);
      if (set && set.size === 0) roomClients.delete(member.room_id);

      logger.info('WebSocket disconnected', {
        roomId: member.room_id,
        memberName: member.name
      });

      // Notify others of leave (not when the socket was revoked: a rejoin or a deleted room
      // is not a departure, and the member is usually back already on a fresh socket)
      if (client.revoked) return;
      broadcastToRoom(member.room_id, {
        type: 'member_left',
        name: member.name
      });
    });

    // Handle errors
    ws.on('error', (err) => {
      logger.error('WebSocket error', { error: err.message });
    });

    // Send welcome message
    safeSend(ws, {
      type: 'connected',
      room_name: database.getRoomById(member.room_id)?.name,
      your_name: member.name,
      unread_count: database.countUnread(member.room_id, member.id)
    });
  });

  // Ping clients periodically; terminate the ones that never answered the last ping
  const pingTimer = setInterval(() => {
    for (const [roomId, clients] of roomClients.entries()) {
      for (const client of clients) {
        if (client.ws.readyState !== client.ws.OPEN || !client.alive) {
          clients.delete(client);
          client.ws.terminate();
          continue;
        }
        client.alive = false;
        client.ws.ping();
      }
      if (clients.size === 0) roomClients.delete(roomId);
    }
  }, 30000);
  pingTimer.unref();
  wss.on('close', () => clearInterval(pingTimer));

  logger.info('WebSocket server started');

  return wss;
}

/**
 * Handle incoming WebSocket message
 */
function handleMessage(client, msg) {
  const { ws } = client;

  // Re-validate on every frame: the token may have been rotated (rejoin) or the member removed
  const member = database.getMemberByToken(client.token);
  if (!member) {
    ws.close(4003, 'Invalid token');
    return;
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    safeSend(ws, { type: 'error', message: 'Invalid message' });
    return;
  }

  // Update last seen
  database.updateMemberLastSeen(member.id);

  switch (msg.type) {
    case 'message':
    case 'question':
    case 'response':
    case 'directive': {
      // Per-member flood control (same budget as REST)
      if (!checkRateLimit(`ws:${member.id}`, config.rateLimitPerMinute * 2).allowed) {
        safeSend(ws, { type: 'error', message: 'Too many messages, slow down' });
        return;
      }

      // postMessage validates, stores and broadcasts to WS + long-poll (sender included)
      const result = postMessage(member, {
        content: msg.content,
        type: msg.type,
        reply_to: msg.reply_to,
        attachments: msg.attachments,
        buttons: msg.buttons,
        applyDirective: true
      });
      if (!result.ok) {
        safeSend(ws, { type: 'error', message: result.error });
      }
      break;
    }

    case 'ping':
      safeSend(ws, { type: 'pong' });
      break;

    default:
      safeSend(ws, { type: 'error', message: 'Unknown message type' });
  }
}

function safeSend(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch { /* socket closing */ }
  }
}

/**
 * Broadcast a message to all clients in a room
 */
function broadcastToRoom(roomId, message, excludeWs = null) {
  const clients = roomClients.get(roomId);
  if (!clients) return;

  const data = JSON.stringify(message);

  for (const client of clients) {
    if (client.ws !== excludeWs && client.ws.readyState === client.ws.OPEN) {
      try { client.ws.send(data); } catch { /* socket closing */ }
    }
  }
}

/**
 * Get connected clients count for a room
 */
export function getConnectedCount(roomId) {
  return roomClients.get(roomId)?.size || 0;
}

/**
 * Broadcast a message to all clients in a room (public export)
 */
export function broadcast(roomId, message) {
  broadcastToRoom(roomId, message);
}
