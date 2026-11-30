import { database } from '../db.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { processWakeTargets } from '../wake-targets.js';
import { validateAttachmentIds, deleteAttachmentFiles } from './files.js';
import { queueTranscriptions } from './transcription.js';
import { reactionText } from '../utils/reaction-text.js';
import { isHumanRole } from '../wake-policy.js';
import { withButtons, markerOf } from '../utils/answer-buttons.js';

export const MESSAGE_TYPES = ['message', 'question', 'response', 'directive'];
export const MEMBER_ROLES = ['agent', 'human', 'observer', 'manager', 'second'];
export const MAX_NAME_LENGTH = 64;
const RESERVED_NAMES = ['hubwatchdog', 'system', 'transcription'];

// ---------------------------------------------------------------------------
// Realtime fan-out: long-poll waiters + WebSocket clients
// ---------------------------------------------------------------------------

// Long-poll waiting clients: Map<roomId, Set<waiter>>
// waiter = { memberId, timeout, res?, since?, tryDeliver?(force) -> bool, release?(error) }
//   - REST "since" mode: res.json({messages}) with the published messages
//   - cursor mode (REST or MCP): tryDeliver re-reads the member's unread backlog from the DB
//   - release(error): the session is no longer valid (token rotated, member left, room deleted)
export const waitingClients = new Map();

// Hard cap of concurrent waiters per room (REST long-polls + MCP wait_for_messages)
export const MAX_WAITERS_PER_ROOM = 200;

/** Register a waiter on a room; returns false when the room is full. */
export function addWaiter(roomId, waiter) {
  const set = waitingClients.get(roomId);
  if ((set?.size || 0) >= MAX_WAITERS_PER_ROOM) return false;
  if (!set) waitingClients.set(roomId, new Set([waiter]));
  else set.add(waiter);
  return true;
}

export function removeWaiter(roomId, waiter) {
  const set = waitingClients.get(roomId);
  if (!set) return;
  set.delete(waiter);
  if (set.size === 0) waitingClients.delete(roomId);
}

// WebSocket hooks, registered by ws/handler.js (avoids a circular import)
let wsBroadcaster = null;
let wsRevoker = null;
export function setWsBroadcaster(fn) {
  wsBroadcaster = fn;
}
/** fn(roomId, predicate(member) -> bool, code, reason): closes the matching WebSocket clients. */
export function setWsRevoker(fn) {
  wsRevoker = fn;
}

/** Release the waiters matching the predicate with an error (their session is gone). */
function releaseWaiters(roomId, predicate, error) {
  const clients = waitingClients.get(roomId);
  if (!clients) return;
  for (const client of [...clients]) {
    if (!predicate(client)) continue;
    clearTimeout(client.timeout);
    clients.delete(client);
    try { client.release?.(error); } catch (err) {
      logger.warn('Failed to release waiter', { error: err.message });
    }
  }
  if (clients.size === 0) waitingClients.delete(roomId);
}

/**
 * A member's token was rotated (rejoin) or the member left: every live session that used the
 * previous token (WebSocket, long-poll, MCP wait) is closed. Without this, a rejoin "invalidated"
 * the old token for new requests only, while old connections kept receiving the room's messages.
 */
export function revokeMemberSessions(member, reason = 'Token invalidated') {
  releaseWaiters(member.room_id, c => c.memberId === member.id, reason);
  try {
    wsRevoker?.(member.room_id, m => m.id === member.id, 4003, reason);
  } catch (err) {
    logger.warn('WebSocket revoke failed', { error: err.message });
  }
}

/** The room was deleted: close every session on it. */
export function revokeRoomSessions(roomId, reason = 'Room deleted') {
  releaseWaiters(roomId, () => true, reason);
  try {
    wsRevoker?.(roomId, () => true, 4004, reason);
  } catch (err) {
    logger.warn('WebSocket revoke failed', { error: err.message });
  }
}

/**
 * Resolve every long-poll waiting on a room with the given messages.
 */
export function notifyWaiters(roomId, messages) {
  const clients = waitingClients.get(roomId);
  if (!clients || clients.size === 0) return;

  for (const client of [...clients]) {
    try {
      // Cursor-mode waiters (REST without since, MCP) read their own unread backlog from the DB
      // (own messages excluded); they only resolve when something is really unread, or when
      // forced (empty list = shutdown). They unregister themselves.
      if (client.tryDeliver) {
        client.tryDeliver(messages.length === 0);
        continue;
      }
      clearTimeout(client.timeout);
      clients.delete(client);
      if (!client.res.headersSent) client.res.json({ messages });
    } catch (err) {
      logger.warn('Failed to notify long-poll waiter', { error: err.message });
    }
  }
  if (clients.size === 0) waitingClients.delete(roomId);
}

// Reactions: they are not messages, so publishMessage never carries them. A human's reaction on a member's message wakes
// that member's waiting long-poll (MCP or REST), after a short pause so that reactions in quick succession come together.
const reactionWakeTimers = new Map(); // `${roomId}:${memberId}` -> timer

/** Wake the member's waiters in the room that have a reaction pending (each checks the database itself). */
export function notifyReactionWaiters(roomId, memberId) {
  const clients = waitingClients.get(roomId);
  if (!clients) return;
  for (const client of [...clients]) {
    if (client.memberId !== memberId) continue;
    try { client.tryReactions?.(); } catch (err) { logger.warn('Failed to wake a waiter for a reaction', { error: err.message }); }
  }
}

function scheduleReactionWake(roomId, memberId) {
  const delay = config.reactionBatchMs;
  if (!(delay > 0)) return notifyReactionWaiters(roomId, memberId);
  const key = `${roomId}:${memberId}`;
  if (reactionWakeTimers.has(key)) return; // the pending wake will carry this one too
  const timer = setTimeout(() => {
    reactionWakeTimers.delete(key);
    notifyReactionWaiters(roomId, memberId);
  }, delay);
  timer.unref?.();
  reactionWakeTimers.set(key, timer);
}

/** The reactions waiting for the member, as delivered: { id, message_id, by, emoji, at, message_author, message_excerpt, text }. */
export function peekReactions(member) {
  return database.getPendingReactions(member.id, config.maxReactionsPerDelivery).map(r => {
    const entry = {
      id: r.id, message_id: r.message_id, by: r.by_name, emoji: r.emoji, at: r.created_at,
      message_author: r.message_author, ...(r.excerpt ? { message_excerpt: r.excerpt } : {})
    };
    return { ...entry, text: reactionText(entry, config.locale) };
  });
}

export function hasPendingReactions(member) {
  return database.countPendingReactions(member.id) > 0;
}

/**
 * Does this read include the reactions? Asked with `reactions` (true/false); by default only a reader of the server-side cursor
 * that acknowledges on delivery (no since, auto_ack on): a legacy reader (explicit since, or auto_ack=false without ever
 * acknowledging reactions) keeps exactly the answers it always had, and cannot loop on a reaction it never acknowledges.
 */
export function wantsReactions({ since = 0, autoAck = true, reactions } = {}) {
  return parseBool(reactions, !since && autoAck);
}

/**
 * Reactions to add to a delivery: {} when there is none (the response keeps its former shape), else
 * { reactions_received, last_reaction_id, reactions_remaining }. Like the messages: auto ack moves the reaction cursor
 * to the last one delivered; with auto_ack=false it stays until ack (up_to_reaction_id), so they come again.
 */
export function takeReactions(member, { autoAck = true, include = true } = {}) {
  if (!include) return {};
  const rows = peekReactions(member);
  if (rows.length === 0) return {};
  const last = rows[rows.length - 1].id;
  if (autoAck) database.ackReactionsUpTo(member.id, last);
  const pending = database.countPendingReactions(member.id);
  return { reactions_received: rows, last_reaction_id: last, reactions_remaining: autoAck ? pending : Math.max(0, pending - rows.length) };
}

/**
 * Release all pending long-polls (used on shutdown).
 */
export function releaseAllWaiters() {
  for (const roomId of [...waitingClients.keys()]) notifyWaiters(roomId, []);
}

/**
 * Publish a new message to ALL realtime channels (WebSocket + long-poll).
 * Single entry point: every code path that creates a message must call this.
 */
export function publishMessage(roomId, message) {
  try {
    wsBroadcaster?.(roomId, message);
  } catch (err) {
    logger.warn('WebSocket broadcast failed', { error: err.message });
  }
  notifyWaiters(roomId, [message]);
}

/**
 * Push a room event to WebSocket clients only (edits, deletions, reactions, directive changes).
 * Long-poll / MCP readers see the new state on their next read; these are not new messages.
 */
export function broadcastEvent(roomId, event) {
  try {
    wsBroadcaster?.(roomId, event);
  } catch (err) {
    logger.warn('WebSocket broadcast failed', { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Server-side read cursor (per member)
// ---------------------------------------------------------------------------
// Each member has a persistent cursor (members.last_read_id). Without an explicit `since`, reads return
// the member's UNREAD messages (id > cursor, own messages excluded) in id order, paginated.
// Default ack mode "auto": the cursor advances to the last message DELIVERED in a successful response.
// Mode "manual" (auto_ack=false): the cursor only moves on ack_messages(up_to_id) -> at-least-once.
// With an explicit `since`, legacy behaviour (messages after since, own included); the cursor only
// auto-advances if since <= cursor (contiguous: nothing unread can be skipped). It never moves backwards.

export function parseBool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  return !['false', '0', 'no', 'off'].includes(String(v).toLowerCase());
}

/** Unread backlog page for a member (no side effect). */
export function peekUnread(member, limit) {
  const cursor = database.getReadCursor(member.id);
  return database.getUnread(member.room_id, member.id, cursor, limit);
}

/**
 * Finalize a delivery: optionally advance the cursor, and build the cursor info for the response.
 * @param {object} opts { since: number|0 (explicit since), autoAck: boolean }
 */
export function settleDelivery(member, messages, { since = 0, autoAck = true } = {}) {
  let cursor = database.getReadCursor(member.id);
  if (autoAck && messages.length > 0 && (!since || since <= cursor)) {
    cursor = database.ackUpTo(member.id, messages[messages.length - 1].id);
  }
  return {
    last_read_id: cursor,
    unread_remaining: database.countUnread(member.room_id, member.id, cursor)
  };
}

/** Explicit acknowledgement. Returns { last_read_id, unread_remaining }. */
export function ackMessages(member, upToId, upToReactionId) {
  const withReactions = upToReactionId !== undefined && upToReactionId !== null;
  const reactionId = Number(upToReactionId);
  if (withReactions && (!Number.isInteger(reactionId) || reactionId < 0)) throw new Error('up_to_reaction_id must be a non-negative integer');
  // up_to_id may be left out when only reactions are acknowledged
  const n = Number(upToId);
  if (!(withReactions && (upToId === undefined || upToId === null)) && (!Number.isInteger(n) || n < 0)) throw new Error('up_to_id must be a non-negative integer');
  const cursor = Number.isInteger(n) && n >= 0 ? database.ackUpTo(member.id, n) : database.getReadCursor(member.id);
  const out = { acked: true, last_read_id: cursor, unread_remaining: database.countUnread(member.room_id, member.id, cursor) };
  if (withReactions) {
    out.last_reaction_id = database.ackReactionsUpTo(member.id, reactionId);
    out.reactions_remaining = database.countPendingReactions(member.id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * Validate a display name. Returns the trimmed name or null.
 */
export function sanitizeName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) return null;
  if (RESERVED_NAMES.includes(trimmed.toLowerCase())) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Unified message posting (REST, MCP and WebSocket)
// ---------------------------------------------------------------------------

/** A client_id is 8 to 64 characters of letters, digits, _ and - (the page makes one per message). */
export const validClientId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);

/**
 * Validate, store and publish a message.
 * @returns {{ok: true, message: object} | {ok: false, status: number, error: string}}
 */
export function postMessage(member, { content, type = 'message', reply_to, attachments, applyDirective = false, client_id, buttons } = {}) {
  const fail = (status, error) => ({ ok: false, status, error });

  if (!member.permissions.includes('w')) return fail(403, 'Write permission required');

  // Idempotent send: the same client_id from the same member returns the message already posted (no second copy, no new event)
  const clientId = validClientId(client_id) ? client_id : null;
  if (clientId) {
    const earlier = database.findClientSend(member.id, clientId);
    const msg = earlier && database.getMessage(earlier);
    if (msg) return { ok: true, duplicate: true, message: publicMessage(msg) };
  }

  const room = database.getRoomById(member.room_id);
  if (!room) return fail(404, 'Room not found');

  // Secure mode: only coordinators (manager/second) and agents can post
  if (room.settings?.secure_mode) {
    const allowedRoles = ['manager', 'second', 'agent'];
    if (!allowedRoles.includes(member.role) && !member.coordination_role) {
      return fail(403, 'Secure mode: Only coordinators and agents can post messages');
    }
  }

  const files = validateAttachmentIds(member, attachments);
  if (!files.ok) return fail(files.status, files.error);

  // A message carrying files may have no text
  if (files.ids.length > 0 && (content === undefined || content === null)) content = '';
  if (typeof content !== 'string' || (!content && files.ids.length === 0)) return fail(400, 'Content is required');
  // Answer buttons (utils/answer-buttons.js): the text ends with the block the app draws as buttons
  if ((buttons === undefined || buttons === null || buttons === false) && !isHumanRole(member.role)) {
    const marked = markerOf(content); // the last line `[boutons]` of an agent's message that has no field for it (a person's text stays as typed)
    if (marked) { content = marked.content; buttons = marked.buttons; }
  }
  if (buttons !== undefined && buttons !== null && buttons !== false) {
    const b = withButtons(content, buttons);
    if (b.error) return fail(400, b.error);
    content = b.content;
  }
  if (content.length > config.maxMessageSize) return fail(413, 'Message too large');
  if (typeof type !== 'string' || !MESSAGE_TYPES.includes(type)) {
    return fail(400, `Invalid type. Must be one of: ${MESSAGE_TYPES.join(', ')}`);
  }

  let replyTo = null;
  if (reply_to !== undefined && reply_to !== null && reply_to !== '' && reply_to !== 0) {
    replyTo = Number(reply_to);
    if (!Number.isInteger(replyTo) || !database.messageExistsInRoom(replyTo, room.id)) {
      return fail(400, 'reply_to not found');
    }
  }

  if (applyDirective && type === 'directive') {
    database.updateRoomDirective(room.id, content, member.name);
    broadcastEvent(room.id, { type: 'directive_updated', directive: content, author: member.name });
  }

  let messageId;
  try {
    messageId = database.db.transaction(() => {
      const id = Number(database.createMessage(room.id, member.id, type, content, replyTo));
      if (files.ids.length > 0) database.linkAttachments(id, files.ids);
      if (clientId) database.rememberClientSend(member.id, clientId, id);
      return id;
    })();
  } catch (err) {
    if (err.message === 'attachment already used') return fail(400, 'attachment is already attached to a message');
    throw err;
  }
  queueTranscriptions(files.ids, member);
  const attachmentList = files.ids.length > 0
    ? database.getMessageAttachments(messageId)
    : undefined;

  const message = {
    id: messageId,
    type,
    content,
    author: member.name,
    author_role: member.role,
    reply_to: replyTo ?? undefined,
    ...(replyTo ? database.getReplyFields(replyTo) : {}),
    attachments: attachmentList,
    created_at: new Date().toISOString()
  };

  logger.debug('Message posted', { roomId: room.id, messageId, author: member.name });

  publishMessage(room.id, message);

  // Wake targets run asynchronously (don't block the caller)
  processWakeTargets(room.id, messageId, member.id, member.name, content, replyTo).catch(err => {
    logger.error('Error processing wake targets after message', { error: err.message });
  });

  return { ok: true, message };
}

// ---------------------------------------------------------------------------
// Edit / delete / react / directive (REST, MCP and WebSocket share these)
// ---------------------------------------------------------------------------

/** Load a message of the member's room, or a failure. */
function loadRoomMessage(member, messageId) {
  const id = Number(messageId);
  const msg = Number.isInteger(id) ? database.getMessage(id) : undefined;
  if (!msg || msg.room_id !== member.room_id) return { error: { ok: false, status: 404, error: 'Message not found' } };
  return { msg };
}

function publicMessage(msg) {
  const { room_id, member_id, ...rest } = msg;
  return rest;
}

/** Edit one of your own messages. */
export function editMessage(member, messageId, content) {
  const { msg, error } = loadRoomMessage(member, messageId);
  if (error) return error;
  if (msg.member_id !== member.id) return { ok: false, status: 403, error: 'You can only edit your own messages' };
  if (msg.deleted) return { ok: false, status: 400, error: 'Message was deleted' };
  if (typeof content !== 'string' || (!content && !msg.attachments)) return { ok: false, status: 400, error: 'Content is required' };
  // Same answer buttons as a post: an agent's text ending with the line `[boutons]` / `[boutons: a | b]` gets the block
  if (!isHumanRole(member.role)) {
    const marked = markerOf(content);
    if (marked) {
      const b = withButtons(marked.content, marked.buttons);
      if (b.error) return { ok: false, status: 400, error: b.error };
      content = b.content;
    }
  }
  if (content.length > config.maxMessageSize) return { ok: false, status: 413, error: 'Message too large' };

  database.editMessage(msg.id, content);
  const message = publicMessage(database.getMessage(msg.id));
  broadcastEvent(member.room_id, { type: 'message_updated', message });
  return { ok: true, message };
}

/** Delete one of your own messages (its files are removed too). */
export function deleteMessage(member, messageId) {
  const { msg, error } = loadRoomMessage(member, messageId);
  if (error) return error;
  if (msg.member_id !== member.id) return { ok: false, status: 403, error: 'You can only delete your own messages' };
  if (msg.deleted) return { ok: true, id: msg.id };

  deleteAttachmentFiles(database.deleteMessage(msg.id));
  broadcastEvent(member.room_id, { type: 'message_deleted', id: msg.id });
  return { ok: true, id: msg.id };
}

/** Toggle an emoji reaction on any message of the room. */
export function toggleReaction(member, messageId, emoji) {
  const { msg, error } = loadRoomMessage(member, messageId);
  if (error) return error;
  if (msg.deleted) return { ok: false, status: 400, error: 'Message was deleted' };
  // One emoji or a short token like ":+1:" — no spaces, no control characters
  // eslint-disable-next-line no-control-regex
  if (typeof emoji !== 'string' || !emoji || emoji.length > 16 || /[\s\u0000-\u001f\u007f<>]/.test(emoji)) {
    return { ok: false, status: 400, error: 'emoji must be a short string without spaces' };
  }
  const { reactions, added } = database.toggleReactionState(msg.id, member.id, emoji);
  broadcastEvent(member.room_id, { type: 'reaction', message_id: msg.id, reactions });
  // A human's reaction reaches the author of the message through its deliveries, and wakes it if it waits. Nothing for a
  // removal, for an agent's reaction, or for a reaction on one's own message.
  if (added && isHumanRole(member.role) && msg.member_id && msg.member_id !== member.id) scheduleReactionWake(member.room_id, msg.member_id);
  return { ok: true, message_id: msg.id, reactions };
}

/** Set the pinned directive and push it live to the web clients. */
export function setDirective(member, content) {
  if (!member.permissions.includes('w')) return { ok: false, status: 403, error: 'Write permission required' };
  if (typeof content !== 'string' || !content) return { ok: false, status: 400, error: 'Content is required' };
  if (content.length > config.maxMessageSize) return { ok: false, status: 413, error: 'Directive too large' };
  database.updateRoomDirective(member.room_id, content, member.name);
  broadcastEvent(member.room_id, { type: 'directive_updated', directive: content, author: member.name });
  return { ok: true, directive: content };
}
