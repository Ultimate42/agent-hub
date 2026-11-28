// Logique pure du hub-session-runner (sans E/S réseau ni SDK) : config, filtre, anti-boucle, étiquetage.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isQuestion, DEFAULT_LISTEN } from '../src/wake-policy.js';

const HUB_POST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hub-post.mjs');

// Seuls Sonnet 5.5 et Opus 5.5 sont autorisés (jamais de 4.x).
export const ALLOWED_MODELS = Object.freeze(['claude-sonnet-5-5', 'claude-opus-5-5']);
export const CHAT_TYPES = new Set(['message', 'question', 'response', 'directive']);

export function assertModel(model) {
  if (!ALLOWED_MODELS.includes(model)) {
    throw new Error(`modèle non autorisé "${model}" (autorisés : ${ALLOWED_MODELS.join(', ')})`);
  }
  return model;
}

/** Lit un secret depuis un fichier : "member_token=xxx", "KEY=xxx" ou simplement la 1re ligne. Ne jamais logger le résultat. */
export function readSecretFile(file) {
  const first = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const m = first.match(/^[A-Za-z_]+=(.+)$/);
  return (m ? m[1] : first).trim();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const isMentioned = (content, name) => new RegExp(`@${esc(name)}(?![\\w-])`, 'i').test(content || '');
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/**
 * Écoute après une question (même règle que le hub, voir listeningTo dans src/wake-policy.js) : une fois que l'agent a
 * posé une question dans le salon, il entend les `messages` messages suivants des autres, mentionnés ou non, pendant
 * `minutes` au plus. État en mémoire : un redémarrage du runner referme la fenêtre.
 */
export class ListenWindow {
  constructor({ messages = DEFAULT_LISTEN.messages, minutes = DEFAULT_LISTEN.minutes, now = Date.now } = {}) {
    Object.assign(this, { messages, minutes, now });
    this.at = null; this.heard = 0;
  }
  /** Un message de l'agent lui-même : une question (re)ouvre la fenêtre, un autre message ne la ferme pas. */
  noteOwn(content) { if (this.messages > 0 && this.minutes > 0 && isQuestion(content)) { this.at = this.now(); this.heard = 0; } }
  /** Un message d'un autre arrive : le compte, et dit s'il est dans la fenêtre. */
  hear() {
    if (this.at === null) return false;
    if (this.heard >= this.messages || this.now() - this.at > this.minutes * 60000) { this.at = null; return false; }
    this.heard++;
    return true;
  }
}

/**
 * Décide si un message du salon doit être poussé dans la session de `agent`.
 * ctx.listen (ListenWindow, facultatif) : un message d'un pair non mentionné est quand même poussé pendant l'écoute.
 * @returns {{push:boolean, reason:string}}
 */
export function decide(msg, agent, ctx) {
  const { peers = [], ownIds = new Set(), ignoreAuthors = ['system', 'HubWatchdog'] } = ctx || {};
  if (!msg || !Number.isFinite(msg.id)) return { push: false, reason: 'no-id' };
  if (msg.type && !CHAT_TYPES.has(msg.type)) return { push: false, reason: 'type' };
  if (!msg.content) return { push: false, reason: 'empty' };
  const author = msg.author || '';
  if (same(author, agent.name)) return { push: false, reason: 'self' };
  if (/^auto-/i.test(author)) return { push: false, reason: 'auto' };
  if (ignoreAuthors.some((a) => same(a, author))) return { push: false, reason: 'ignored-author' };
  const fromPeer = peers.some((p) => same(p, author));
  const listening = ctx?.listen ? ctx.listen.hear() : false;
  if (fromPeer) {
    const addressed = isMentioned(msg.content, agent.name) || (msg.reply_to && ownIds.has(msg.reply_to));
    if (!addressed) return listening ? { push: true, reason: 'listening' } : { push: false, reason: 'peer-not-mentioned' };
  }
  return { push: true, reason: fromPeer ? 'peer-mentioned' : 'ok' };
}

export function formatMessage(msg, roomLabel, extra = '') {
  // the hub names the author and first words of the quoted message; a text that already opens with a quote says the same
  const quoted = typeof msg.content === 'string' && msg.content.startsWith('>');
  const cited = msg.reply_to ? ` (réponse à #${msg.reply_to}${!quoted && msg.reply_to_author ? ` de ${msg.reply_to_author}` : ''}${!quoted && msg.reply_to_excerpt ? ` : « ${msg.reply_to_excerpt} »` : ''})` : '';
  const head = `[Hub ${roomLabel} #${msg.id} de ${msg.author}${cited}]`;
  return `${extra ? extra + '\n' : ''}${head} ${msg.content}`;
}

/** Fenêtre glissante : au plus `limit` messages par `windowMs`. limit<=0 : illimité. */
export class RateLimiter {
  constructor(limit, windowMs = 60_000, now = Date.now) { this.limit = limit; this.windowMs = windowMs; this.now = now; this.hits = []; }
  tryTake() {
    if (!(this.limit > 0)) return true;
    const t = this.now();
    this.hits = this.hits.filter((h) => t - h < this.windowMs);
    if (this.hits.length >= this.limit) return false;
    this.hits.push(t);
    return true;
  }
}

/** Valide et normalise la config. Les chemins relatifs sont résolus par rapport au fichier de config. */
export function loadConfig(file) {
  const base = path.dirname(path.resolve(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeConfig(raw, base);
}

export function normalizeConfig(raw, base = process.cwd()) {
  const abs = (p) => (p ? path.resolve(base, p) : p);
  const list = Array.isArray(raw) ? raw : raw.agents;
  if (!Array.isArray(list) || !list.length) throw new Error('config : "agents" doit être une liste non vide');
  const d = Array.isArray(raw) ? {} : raw;
  const agents = list.map((a, i) => {
    if (!a.name) throw new Error(`agent #${i} : "name" requis`);
    if (!a.memberTokenFile) throw new Error(`${a.name} : "memberTokenFile" requis`);
    if (!a.roomToken && !a.roomTokenFile) throw new Error(`${a.name} : "roomToken" ou "roomTokenFile" requis`);
    return {
      name: a.name,
      memberTokenFile: abs(a.memberTokenFile),
      roomToken: a.roomToken,
      roomTokenFile: abs(a.roomTokenFile),
      roomLabel: a.roomLabel,
      model: assertModel(a.model || d.defaultModel || 'claude-sonnet-5-5'),
      systemPrompt: a.systemPrompt || '',
      systemPromptFile: abs(a.systemPromptFile),
      cwd: abs(a.cwd) || base,
      maxTurns: a.maxTurns ?? d.maxTurns ?? 40,
      maxMessagesPerMinute: a.maxMessagesPerMinute ?? d.maxMessagesPerMinute ?? 6,
      // Défaut sûr : 'dontAsk' refuse tout outil non autorisé explicitement ; seul hub-post.mjs est autorisé par défaut.
      permissionMode: a.permissionMode || d.permissionMode || 'dontAsk',
      allowedTools: a.allowedTools || d.allowedTools || [`Bash(node ${HUB_POST}:*)`],
      settingSources: a.settingSources || d.settingSources || ['project'],
      oauthTokenFile: abs(a.oauthTokenFile || d.oauthTokenFile),
      settingsId: a.settingsId || null, // clé de l'agent dans settingsModule (absent : pas de réglage externe)
    };
  });
  const names = new Set();
  for (const a of agents) { const k = a.name.toLowerCase(); if (names.has(k)) throw new Error(`agent en double : ${a.name}`); names.add(k); }
  return {
    hubUrl: (d.hubUrl || 'http://localhost:4030').replace(/\/$/, ''),
    transport: d.transport || 'auto', // auto | ws | poll
    claudeExecutable: d.claudeExecutable,
    sdkModule: d.sdkModule, // chemin d'un module @anthropic-ai/claude-agent-sdk si non installé ici
    logFile: abs(d.logFile),
    // Module ES optionnel exportant getAgentSetting(id) -> {model, effort} (null = défaut de la config), relu à chaque session
    settingsModule: abs(d.settingsModule),
    agents,
  };
}
