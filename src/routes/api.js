import { Router } from 'express';
import { database } from '../db.js';
import { generateToken } from '../utils/tokens.js';
import { requireMember, requireRoomMember, requireRoomAdmin, clampInt } from '../utils/auth.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { checkMemberContext } from '../utils/security-check.js';
import { deduplicateAndAddPresence, countPendingUnreplied } from '../utils/members.js';
import {
  postMessage, addWaiter, removeWaiter, sanitizeName, MEMBER_ROLES,
  parseBool, peekUnread, settleDelivery, ackMessages,
  editMessage, deleteMessage, toggleReaction, setDirective,
  revokeMemberSessions, revokeRoomSessions, takeReactions, hasPendingReactions, wantsReactions
} from '../services/messages.js';
import { exportMessages, exportJson, exportMarkdown } from '../services/export.js';
import { setRoomRetention, roomRetentionDays } from '../services/retention.js';
import { checkRoomCreationLimit } from '../utils/security.js';
import { wakeCheck } from '../services/wake.js';
import { deleteRoomFiles } from '../services/files.js';

const router = Router();

// Re-exported for backward compatibility (implementation lives in services/messages.js)

/**
 * POST /api/rooms - Create a new room
 */
router.post('/rooms', (req, res) => {
  try {
    if (!checkRoomCreationLimit(req.ip)) {
      return res.status(429).json({ error: `Rate limit exceeded: max ${config.maxRoomsPerHour} rooms per hour` });
    }

    let { name } = req.body || {};
    if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 200)) {
      return res.status(400).json({ error: 'name must be a string of at most 200 characters' });
    }
    name = (typeof name === 'string' && name.trim()) ? name.trim() : null;

    const roomToken = generateToken(config.tokenLength);
    const adminToken = generateToken(config.adminTokenLength);

    const roomId = database.createRoom(roomToken, adminToken, name || 'Untitled Room');

    logger.info('Room created', { roomId });

    res.status(201).json({
      room_token: roomToken,
      admin_token: adminToken,
      name: name || 'Untitled Room',
      url: `${config.publicUrl}/r/${roomToken}`,
      setup_url: `${config.publicUrl}/r/${roomToken}/setup`
    });
  } catch (error) {
    logger.error('Failed to create room', { error: error.message });
    res.status(500).json({ error: 'Failed to create room' });
  }
});

/**
 * GET /api/rooms/:token - Get room info
 */
router.get('/rooms/:token', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  // Verify member belongs to this room
  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  res.json({
    name: room.name,
    directive: room.directive,
    created_at: room.created_at,
    member_count: database.countMembersByRoom(room.id),
    retention_days: roomRetentionDays(room.settings)
  });
});

/**
 * DELETE /api/rooms/:token - Delete a room (requires admin token)
 */
router.delete('/rooms/:token', (req, res) => {
  const room = requireRoomAdmin(req, res);
  if (!room) return;

  database.deleteRoom(room.id);
  deleteRoomFiles(room.id);
  revokeRoomSessions(room.id);
  logger.info('Room deleted', { roomId: room.id });

  res.json({ success: true });
});

/**
 * POST /api/rooms/:token/join - Join a room (idempotent)
 * If a member with same name exists, update their token and return 200
 * If no member exists, create new and return 201
 */
router.post('/rooms/:token/join', (req, res) => {
  try {
    const body = req.body || {};
    const name = sanitizeName(body.name);
    const role = body.role === undefined || body.role === null ? 'agent' : body.role;

    if (!name) {
      return res.status(400).json({ error: `Name is required (string, max 64 chars, no control characters)` });
    }
    if (typeof role !== 'string' || !MEMBER_ROLES.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Must be one of: ${MEMBER_ROLES.join(', ')}` });
    }

    const room = database.getRoomByToken(req.params.token);
    if (!room) {
      return res.status(404).json({ error: 'Room not found' });
    }

    // Check if member with same name already exists (case-insensitive, trimmed)
    const existingMember = database.getMemberByNameAndRoom(room.id, name);

    if (existingMember) {
      // Member exists: update token and role, invalidate old token
      const newToken = generateToken(config.tokenLength);
      database.updateMemberToken(existingMember.id, newToken);
      revokeMemberSessions({ id: existingMember.id, room_id: room.id }, 'Token rotated by a new join');

      // Update role if provided
      if (role && role !== 'agent') {
        database.updateMemberRole(existingMember.id, role);
      }

      logger.info('Member rejoined (token refreshed)', { roomId: room.id, memberId: existingMember.id, name, role });

      // No system message for rejoin to avoid noise
      return res.status(200).json({
        member_token: newToken,
        room_name: room.name,
        directive: room.directive,
        is_rejoin: true,
        unread_count: database.countUnread(room.id, existingMember.id),
        last_read_id: database.getReadCursor(existingMember.id)
      });
    }

    // New member: check limit and create
    const memberCount = database.countMembersByRoom(room.id);
    if (memberCount >= config.maxMembersPerRoom) {
      return res.status(429).json({ error: 'Room is full' });
    }

    const memberToken = generateToken(config.tokenLength);
    const memberId = database.createMember(room.id, memberToken, name, role);

    // Secure mode: check member context
    if (room.settings.secure_mode) {
      const status = checkMemberContext(name);
      if (status !== 'normal') {
        database.updateMemberStatus(memberId, status);
        logger.warn('Member flagged in secure mode', { roomId: room.id, name, status });
      }
    }

    logger.info('Member joined', { roomId: room.id, memberId, name, role });

    // Joins are announced on the WebSocket (member_joined); the message stream only carries
    // persisted messages, so long-polls are not woken with an id-less synthetic entry.

    res.status(201).json({
      member_token: memberToken,
      room_name: room.name,
      directive: room.directive,
      is_rejoin: false,
      unread_count: 0,
      last_read_id: database.getReadCursor(memberId)
    });
  } catch (error) {
    logger.error('Failed to join room', { error: error.message });
    res.status(500).json({ error: 'Failed to join room' });
  }
});

/**
 * GET /api/rooms/:token/members - List members
 */
router.get('/rooms/:token/members', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const allMembers = database.getMembersByRoom(room.id);
  const dedupedMembers = deduplicateAndAddPresence(allMembers);
  const pending = countPendingUnreplied(
    database.getAllMessages(room.id),
    dedupedMembers.map(m => ({ id: m._id, name: m.name })),
    database.getRoomReactionPairs(room.id)
  );

  res.json({
    members: dedupedMembers.map(m => {
      const obj = {
        name: m.name,
        role: m.role,
        last_seen: m.last_seen,
        presence: m.presence,
        is_you: m.name === member.name,
        unread_count: database.countUnread(room.id, m._id),
        pending_unreplied: pending.get(m._id) || 0
      };
      return obj;
    })
  });
});

/**
 * POST /api/rooms/:token/messages - Post a message. Optional client_id (8-64 of A-Za-z0-9_-): a repeat from the same member
 * returns the first message (200) instead of posting twice, so a client may re-send safely. The content is not compared: a
 * different text under a used client_id is ignored and the first message comes back.
 * Optional buttons (true, or a list of labels): answer buttons for the person who reads, at the right of the message in Central
 * (utils/answer-buttons.js); a tap comes back as a reply to this message.
 */
router.post('/rooms/:token/messages', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const { content, type, reply_to, attachments, client_id, buttons } = req.body || {};
  const result = postMessage(member, { content, type, reply_to, attachments, client_id, buttons });
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }

  // a repeated client_id answers 200 with the message posted the first time
  res.status(result.duplicate ? 200 : 201).json(result.message);
});

/**
 * GET /api/rooms/:token/messages - Read messages
 * Query params:
 *   since: return messages after this ID (legacy; omit it to use the server-side read cursor)
 *   limit: max messages (default 50, max 100)
 *   exclude_self: if true, exclude messages from the calling member
 *   auto_ack: default true (cursor advances on delivery); false = only POST /ack moves it
 *   mode=recent: last N messages (history view), never touches the cursor
 * Without since: returns the member's UNREAD messages (own excluded, id order, paginated);
 * if nothing is unread, returns recent history (history: true).
 * Reactions that humans put on YOUR messages come in reactions_received [{id, message_id, by, emoji, at, message_author,
 * message_excerpt, text}] (+ last_reaction_id, reactions_remaining) only when asked with reactions=true (never with mode=recent): a
 * plain read (a script, a curl) must not consume what another reader of the same member waits for. GET /messages/wait and MCP
 * include them by default for a cursor reader with auto_ack on. Like the messages they are acknowledged on delivery, or with
 * auto_ack=false by POST /ack {up_to_reaction_id}.
 */
router.get('/rooms/:token/messages', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const since = Math.max(parseInt(req.query.since, 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), config.maxMessagesPerRequest);
  const excludeSelf = req.query.exclude_self === 'true';
  const autoAck = parseBool(req.query.auto_ack, true);
  const recentOnly = req.query.mode === 'recent';

  let messages;
  let history = false;
  if (since > 0) {
    messages = database.getMessagesSince(room.id, since, limit);
  } else if (recentOnly) {
    history = true;
    messages = database.getMessages(room.id, limit);
  } else {
    messages = peekUnread(member, limit);
    if (messages.length === 0) {
      history = true;
      messages = database.getMessages(room.id, limit);
    }
  }

  // Filter out self messages if exclude_self is true
  if (excludeSelf) {
    messages = messages.filter(msg => msg.author !== member.name);
  }

  const info = settleDelivery(member, history ? [] : messages, { since, autoAck });
  // mode=recent is a plain history view: it touches no cursor, reactions included
  const reactions = recentOnly ? {} : takeReactions(member, { autoAck, include: parseBool(req.query.reactions, false) });
  res.json({
    messages,
    last_id: messages.length > 0 ? messages[messages.length - 1].id : (since || info.last_read_id),
    ...info,
    ...reactions,
    history
  });
});

/**
 * PATCH /api/rooms/:token/messages/:id {content} - Edit one of your messages
 */
router.patch('/rooms/:token/messages/:id', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const result = editMessage(ctx.member, req.params.id, (req.body || {}).content);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json(result.message);
});

/**
 * DELETE /api/rooms/:token/messages/:id - Delete one of your messages (and its files)
 */
router.delete('/rooms/:token/messages/:id', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const result = deleteMessage(ctx.member, req.params.id);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ success: true, id: result.id });
});

/**
 * POST /api/rooms/:token/messages/:id/reactions {emoji} - Toggle an emoji reaction
 */
router.post('/rooms/:token/messages/:id/reactions', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const result = toggleReaction(ctx.member, req.params.id, (req.body || {}).emoji);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ message_id: result.message_id, reactions: result.reactions });
});

/**
 * GET /api/rooms/:token/messages/search?q=text&limit=50 - Search content, authors, file names, transcripts
 */
router.get('/rooms/:token/messages/search', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q || q.length > 200) return res.status(400).json({ error: 'q is required (max 200 characters)' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), config.maxMessagesPerRequest);
  res.json({ query: q, messages: database.searchMessages(ctx.room.id, q, limit) });
});

/**
 * GET /api/rooms/:token/files?type=image&before_id=N&limit=60 - Files shared in the room (gallery), newest first
 */
router.get('/rooms/:token/files', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const type = typeof req.query.type === 'string' && /^[a-z]+$/.test(req.query.type) ? `${req.query.type}/` : '';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 1), 200);
  const beforeId = parseInt(req.query.before_id, 10) > 0 ? parseInt(req.query.before_id, 10) : undefined;
  const files = database.listRoomAttachments(ctx.room.id, { mimePrefix: type, beforeId, limit });
  res.json({ files, has_more: files.length === limit });
});

/**
 * POST /api/rooms/:token/retention {retention_days} - Delete the room after N days without messages (0 / "never")
 */
router.post('/rooms/:token/retention', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const result = setRoomRetention(ctx.member, (req.body || {}).retention_days);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ success: true, retention_days: result.retention_days });
});

/**
 * GET /api/rooms/:token/export?format=md|json - Download the whole conversation
 */
router.get('/rooms/:token/export', (req, res) => {
  const ctx = requireRoomMember(req, res);
  if (!ctx) return;
  const messages = exportMessages(ctx.room.id);
  const base = (ctx.room.name || 'room').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'room';
  if (req.query.format === 'json') {
    res.set('Content-Disposition', `attachment; filename="${base}.json"`);
    return res.json(exportJson(ctx.room, messages));
  }
  res.set('Content-Disposition', `attachment; filename="${base}.md"`);
  res.type('text/markdown; charset=utf-8').send(exportMarkdown(ctx.room, messages));
});

/**
 * GET /api/rooms/:token/messages/history?before_id=N&limit=50 - older messages, never touches the cursor
 */
router.get('/rooms/:token/messages/history', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;
  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), config.maxMessagesPerRequest);
  const before = parseInt(req.query.before_id, 10) > 0 ? parseInt(req.query.before_id, 10) : Number.MAX_SAFE_INTEGER;
  const messages = database.getMessagesBefore(room.id, before, limit);
  res.json({
    messages,
    oldest_id: messages.length ? messages[0].id : null,
    has_more: messages.length === limit && database.messageExistsBefore(room.id, messages[0].id),
    last_read_id: database.getReadCursor(member.id)
  });
});

/**
 * POST /api/rooms/:token/ack {up_to_id, up_to_reaction_id?} - explicit read receipt (cursors never move backwards; up_to_id may be left out
 * when only reactions are acknowledged)
 */
router.post('/rooms/:token/ack', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;
  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  try {
    res.json(ackMessages(member, (req.body || {}).up_to_id, (req.body || {}).up_to_reaction_id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/rooms/:token/wake-check {message_ids:[...]} - for each message: does it wake ME under my wake
 * policy (and the anti-loop guard)? Used by the watcher kit so it applies the hub's rule, not its own.
 */
router.post('/rooms/:token/wake-check', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;
  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const ids = (req.body || {}).message_ids;
  if (!Array.isArray(ids) || ids.length > 200) return res.status(400).json({ error: 'message_ids must be an array (max 200)' });
  res.json(wakeCheck(member, ids.map(Number)));
});

/**
 * GET /api/rooms/:token/messages/wait - Long-poll for new messages
 * Without since: cursor mode (first returns the whole unread backlog; see GET /messages).
 */
router.get('/rooms/:token/messages/wait', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const since = Math.max(parseInt(req.query.since, 10) || 0, 0);
  const autoAck = parseBool(req.query.auto_ack, true);
  const timeout = Math.min(
    parseInt(req.query.timeout, 10) || config.longPollTimeout,
    config.longPollTimeout
  );
  database.updateMemberLastSeen(member.id);

  const withReactions = wantsReactions({ since, autoAck, reactions: req.query.reactions });
  const reactionsPending = () => withReactions && hasPendingReactions(member);

  const respond = (messages) => {
    const info = settleDelivery(member, messages, { since, autoAck });
    res.json({
      messages,
      last_id: messages.length > 0 ? messages[messages.length - 1].id : (since || info.last_read_id),
      ...info,
      ...takeReactions(member, { autoAck, include: withReactions })
    });
  };

  // Check for existing messages (or reactions put by humans on this member's messages) first
  const existing = since
    ? database.getMessagesSince(room.id, since, config.maxMessagesPerRequest)
    : peekUnread(member, config.maxMessagesPerRequest);
  if (existing.length > 0 || reactionsPending()) {
    return respond(existing);
  }

  // Set up long-poll waiting
  const client = {
    res,
    since,
    memberId: member.id,
    timeout: setTimeout(() => {
      removeWaiter(room.id, client);
      if (!res.headersSent) respond([]);
    }, timeout),
    // Session revoked while waiting (token rotated, member left, room deleted)
    release: (error) => {
      if (!res.headersSent) res.status(403).json({ error });
    }
  };
  if (!since) {
    // Cursor mode: re-read the unread backlog from the DB when something is published
    // (own messages are not unread, so they do not wake the waiter).
    client.tryDeliver = (force) => {
      if (res.headersSent) { removeWaiter(room.id, client); return true; }
      const msgs = peekUnread(member, config.maxMessagesPerRequest);
      if (msgs.length === 0 && !force && !reactionsPending()) return false;
      clearTimeout(client.timeout);
      removeWaiter(room.id, client);
      respond(msgs);
      return true;
    };
    client.tryReactions = () => { client.tryDeliver(false); };
  } else {
    // since mode: the published messages answer it (see notifyWaiters); a reaction answers it with no message
    client.tryReactions = () => {
      if (res.headersSent) { removeWaiter(room.id, client); return; }
      if (!reactionsPending()) return;
      clearTimeout(client.timeout);
      removeWaiter(room.id, client);
      respond([]);
    };
  }

  if (!addWaiter(room.id, client)) {
    clearTimeout(client.timeout);
    return res.status(429).json({ error: 'Too many concurrent long-polls for this room' });
  }

  // Clean up on disconnect
  req.on('close', () => {
    clearTimeout(client.timeout);
    removeWaiter(room.id, client);
  });
});

/**
 * POST /api/rooms/:token/directive - Set room directive (archives old directive)
 */
router.post('/rooms/:token/directive', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  if (!member.permissions.includes('w')) {
    return res.status(403).json({ error: 'Write permission required' });
  }

  const result = setDirective(member, (req.body || {}).content);
  if (!result.ok) return res.status(result.status).json({ error: result.error });

  logger.info('Directive updated', { roomId: room.id, by: member.name });

  res.json({ success: true, directive: result.directive });
});

/**
 * GET /api/rooms/:token/directive/history - Get directive history (read-only)
 */
router.get('/rooms/:token/directive/history', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  const limit = clampInt(req.query.limit, 20, 1, 100);
  const history = database.getDirectiveHistory(room.id, limit);

  res.json({ history });
});

/**
 * DELETE /api/rooms/:token/leave - Leave a room
 */
router.delete('/rooms/:token/leave', (req, res) => {
  const member = requireMember(req, res);
  if (!member) return;

  const room = database.getRoomByToken(req.params.token);
  if (!room || room.id !== member.room_id) {
    return res.status(403).json({ error: 'Access denied' });
  }

  database.deleteMember(member.id);
  revokeMemberSessions(member, 'Member left the room');

  logger.info('Member left', { roomId: room.id, name: member.name });

  res.json({ success: true });
});

/**
 * POST /api/rooms/:token/settings - Update room settings (admin only)
 */
router.post('/rooms/:token/settings', (req, res) => {
  const room = requireRoomAdmin(req, res);
  if (!room) return;

  const { secure_mode } = req.body || {};

  if (typeof secure_mode !== 'boolean') {
    return res.status(400).json({ error: 'secure_mode must be a boolean' });
  }

  const newSettings = { ...room.settings, secure_mode };
  database.updateRoomSettings(room.id, newSettings);

  logger.info('Room settings updated', { roomId: room.id, secure_mode });

  res.json({ success: true, settings: newSettings });
});

/**
 * POST /api/rooms/:token/members/:memberId/status - Update member status (admin only)
 */
router.post('/rooms/:token/members/:memberId/status', (req, res) => {
  const room = requireRoomAdmin(req, res);
  if (!room) return;

  const { status } = req.body || {};

  if (!['normal', 'suspect', 'quarantine'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status. Must be: normal, suspect, or quarantine' });
  }

  const memberId = parseInt(req.params.memberId, 10);
  const target = database.getMembersByRoom(room.id).find(m => m.id === memberId);
  if (!target) {
    return res.status(404).json({ error: 'Member not found in this room' });
  }
  database.updateMemberStatus(memberId, status);

  logger.info('Member status updated', { roomId: room.id, memberId, status });

  res.json({ success: true, member_id: memberId, status });
});

export default router;
