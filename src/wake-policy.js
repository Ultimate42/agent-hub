// Wake policy: which messages should wake which member. Pure functions (no DB, no I/O) shared by the
// watchdog, the wake targets, the REST endpoint used by the watcher kit and the tests.
// Nothing here knows a room or an agent by name: only roles, mentions and each member's own policy.
import { isMentioned } from './utils/mentions.js';

export const WAKE_POLICIES = ['all', 'humans+mentions', 'mentions'];
export const DEFAULT_WAKE_POLICY = 'humans+mentions';
export const DEFAULT_LOOP_LIMIT = 6;
// Listening after a question: a member who asked a question hears the next `messages` chat messages of the
// room (mention or not) for `minutes` at most. `chain` bounds an agent-only exchange (no human message,
// no mention of the member) in which listening may keep waking the member.
export const DEFAULT_LISTEN = Object.freeze({ messages: 6, minutes: 120, chain: 12 });
// Roles whose messages count as "a human spoke" (resets the anti-loop counter, wakes humans+mentions)
export const HUMAN_ROLES = ['human'];
// Hub-internal authors: never wake anybody
const SYSTEM_NAMES = new Set(['system', 'hubwatchdog', 'transcription']);
const WAKE_TYPES = new Set(['message', 'question', 'response', 'directive']);

export function normalizePolicy(p) {
  const v = typeof p === 'string' ? p.trim().toLowerCase() : '';
  return WAKE_POLICIES.includes(v) ? v : null;
}
export const effectivePolicy = (p) => normalizePolicy(p) || DEFAULT_WAKE_POLICY;

export const isHumanRole = (role) => HUMAN_ROLES.includes(String(role || '').toLowerCase());
export function isSystemAuthor(name) {
  const n = String(name || '').trim().toLowerCase();
  return !n || SYSTEM_NAMES.has(n) || n.startsWith('auto-');
}

/**
 * Is `message` addressed to `member`? @Name in the content, or a reply to one of their messages
 * (unless the reply names other members only: then it is addressed to them).
 */
export function isAddressed(message, member, memberNames = []) {
  if (isMentioned(message.content, member.name)) return true;
  if (message.reply_to_member_id != null && message.reply_to_member_id === member.id) {
    return !memberNames.some(n => n !== member.name && isMentioned(message.content, n));
  }
  return false;
}

/**
 * Number of consecutive non-human messages ending with `message` (included), stopping at the last human
 * message or at the last message that mentions `member` (not counted: the conversation restarted there).
 * `recent` = messages posted before `message`, NEWEST FIRST, shape {author, author_role, content}.
 */
export function agentStreak(message, member, recent = [], limit = DEFAULT_LOOP_LIMIT) {
  let n = 1;
  for (const m of recent) {
    if (n > limit) break; // already past the limit: no need to look further
    if (isSystemAuthor(m.author) || !WAKE_TYPES.has(m.type || 'message')) continue;
    if (isHumanRole(m.author_role)) break;
    if (isMentioned(m.content, member.name)) break;
    n++;
  }
  return n;
}

/**
 * Does `content` ask something? A "?" that is really punctuation: outside code (fences, `inline`), outside a
 * URL, outside a quoted line ("> ..." is somebody else's text) and not glued to the next character
 * (`a?b`, `?id=3`, `x ?? y`). Also the full-width "？". Imperative requests without a "?" are not detected.
 */
export function isQuestion(content) {
  if (typeof content !== 'string' || !content) return false;
  const text = content
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  return /(?<![?？])[?？](?=$|[\s)\]}"'»”’*_~.,;:!])/m.test(text);
}

const timeOf = (m) => (Number.isFinite(m?.t) ? m.t : NaN);
const isChat = (m) => !isSystemAuthor(m.author) && WAKE_TYPES.has(m.type || 'message');
const isOwn = (m, member) => (m.author_id != null && m.author_id === member.id)
  || (m.author && String(m.author).trim().toLowerCase() === String(member.name).trim().toLowerCase());

/**
 * Is `member` still listening for `message` because of a question of their own? True when, going back from
 * `message`, the member's latest question is followed by fewer than `listen.messages` other chat messages
 * (the member's own messages and system ones do not count) and is at most `listen.minutes` old.
 * `recent` = messages before `message`, NEWEST FIRST ({id, author_id, author, content, type, t = epoch ms}).
 * Returns the question's id (or true when the history carries no ids), else false.
 */
export function listeningTo({ message, member, recent = [], listen = DEFAULT_LISTEN }) {
  const max = Number.isFinite(listen?.messages) ? listen.messages : DEFAULT_LISTEN.messages;
  const minutes = Number.isFinite(listen?.minutes) ? listen.minutes : DEFAULT_LISTEN.minutes;
  if (max <= 0 || minutes <= 0) return false;
  let others = 0;
  for (const m of recent) {
    if (!isChat(m)) continue;
    if (isOwn(m, member)) {
      if (!isQuestion(m.content)) continue; // a later remark of mine does not close an open question
      const age = timeOf(message) - timeOf(m);
      if (Number.isFinite(age) && age > minutes * 60000) return false;
      return m.id ?? true;
    }
    if (++others >= max) return false; // `message` would be the (max+1)th since the question
  }
  return false;
}

/**
 * Decide whether `message` wakes `member`.
 *  policy   : 'all' | 'humans+mentions' | 'mentions' (null = default)
 *  member   : {id, name}
 *  message  : {author_id, author, author_role, content, type, reply_to_member_id}
 *  recent   : earlier messages, newest first (only used for the anti-loop guard)
 *  memberNames : names of the room members (reply-naming-others rule)
 *  listen   : {messages, minutes, chain}: listening after the member's own question (see listeningTo); messages 0 = off.
 *             `recent` should then reach back to the member's last question (entries carry id, author_id and t).
 *             The 'mentions' policy is the strict opt-out: it never listens.
 * Returns {wake, reason, streak?, question_id?}.
 * reason: own | system | not-chat | mention | human | all | listening | policy | loop-suspended
 */
export function decideWake({ policy, member, message, recent = [], memberNames = [], loopLimit = DEFAULT_LOOP_LIMIT, listen = DEFAULT_LISTEN }) {
  const p = effectivePolicy(policy);
  if (message.author_id != null && message.author_id === member.id) return { wake: false, reason: 'own' };
  if (message.author && String(message.author).trim().toLowerCase() === String(member.name).trim().toLowerCase()) return { wake: false, reason: 'own' };
  if (isSystemAuthor(message.author)) return { wake: false, reason: 'system' };
  if (message.type && !WAKE_TYPES.has(message.type)) return { wake: false, reason: 'not-chat' };

  if (isAddressed(message, member, memberNames)) return { wake: true, reason: 'mention' };
  const human = isHumanRole(message.author_role);
  if (p === 'mentions') return { wake: false, reason: 'policy' };
  if (human) return { wake: true, reason: 'human' };
  if (p === 'humans+mentions') return listened({ wake: false, reason: 'policy' });

  // p === 'all', author is an agent, not addressed: anti-loop guard
  const limit = Number.isFinite(loopLimit) && loopLimit > 0 ? loopLimit : DEFAULT_LOOP_LIMIT;
  const streak = agentStreak(message, member, recent, limit);
  if (streak > limit) return listened({ wake: false, reason: 'loop-suspended', streak });
  return { wake: true, reason: 'all', streak };

  // An agent message that does not wake the member by policy still does while they wait for an answer to
  // their own question, unless the agent-only exchange has gone on too long without a human or a mention.
  function listened(refusal) {
    const q = listeningTo({ message, member, recent, listen });
    if (!q) return refusal;
    const chain = Number.isFinite(listen?.chain) && listen.chain > 0 ? listen.chain : DEFAULT_LISTEN.chain;
    const streak = agentStreak(message, member, recent, chain);
    if (streak > chain) return { ...refusal, reason: 'loop-suspended', streak };
    return { wake: true, reason: 'listening', ...(q === true ? {} : { question_id: q }) };
  }
}

/**
 * Did `message` genuinely wait for an answer from `member`? (watchdog: "no reply" alerts)
 * A wake-up is not enough: with humans+mentions every human message wakes every member, which is no
 * request for a reply. A reply is expected only when
 *  - the member is explicitly mentioned or the message replies directly to one of their messages, or
 *  - a human posts in a room where the member is the only possible non-human recipient.
 * Hub-internal members (system, HubWatchdog, Transcription, auto-*) and observers never owe a reply.
 * `members` = room members {id, name, role}; `message` as for decideWake.
 */
export function expectsReply({ message, member, members = [] }) {
  if (isSystemAuthor(member.name) || String(member.role || '').toLowerCase() === 'observer') return false;
  if (isSystemAuthor(message.author)) return false;
  if (isAddressed(message, member, members.map(m => m.name))) return true;
  if (!isHumanRole(message.author_role)) return false;
  const recipients = members.filter(m => m.id !== message.author_id && !isHumanRole(m.role)
    && String(m.role || '').toLowerCase() !== 'observer' && !isSystemAuthor(m.name));
  return recipients.length === 1 && recipients[0].id === member.id;
}

/** Old enough to be worth an alert, but not so old that it is history (e.g. after a restart). */
export function inAlertWindow(elapsedSeconds, minSeconds, maxSeconds) {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < minSeconds) return false;
  return !(Number.isFinite(maxSeconds) && maxSeconds > 0 && elapsedSeconds > maxSeconds);
}
