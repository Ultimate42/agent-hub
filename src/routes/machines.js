import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import { config } from '../config.js';

// ---------------------------------------------------------------------------
// Machines (src/services/machines.js) over HTTP. 404 when the machines endpoint is not configured.
//   GET /api/machines                        presence: who is connected, since when, free or busy, what it announces
//                                            (the service token, or the RE-USE admin token)
//   GET /api/machines/worker/release         {release: "<release.json as published>", signature: "<base64>"}
//   GET /api/machines/worker/files/:name     one file listed in that release (a machine token)
// The release is signed on the server that publishes it (voice-worker/release.py); the hub serves it as it is and
// signs nothing: a machine checks the signature with the public key of its own installation.
// ---------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function machinesRouter(machines) {
  const router = Router();
  const bearer = (req) => { const a = req.get('Authorization') || ''; return a.startsWith('Bearer ') ? a.slice(7).trim() : ''; };
  const isAdmin = (token) => !!(token && config.reuseAdminDigest &&
    crypto.timingSafeEqual(crypto.createHash('sha256').update(token, 'utf8').digest(), config.reuseAdminDigest));

  const guard = (roles) => (req, res, next) => {
    if (!machines?.enabled()) return res.status(404).json({ error: 'Machines are not enabled (set HUB_MACHINES_FILE / HUB_MACHINE_SERVICE_TOKEN)' });
    const token = bearer(req);
    const who = machines.caller(token) || (isAdmin(token) ? { role: 'admin' } : null);
    if (!who || !roles.includes(who.role)) return res.status(401).json({ error: 'Invalid token for this route' });
    req.machineCaller = who;
    next();
  };

  router.get('/api/machines', guard(['service', 'admin']), (req, res) => {
    res.set('Cache-Control', 'no-store').json(machines.presence());
  });

  function release() {
    if (!config.voiceWorkerDir) return null;
    try {
      const text = fs.readFileSync(path.join(config.voiceWorkerDir, 'release.json'), 'utf8');
      const signature = fs.readFileSync(path.join(config.voiceWorkerDir, 'release.json.sig'), 'utf8').trim();
      return { text, signature, data: JSON.parse(text) };
    } catch { return null; }
  }

  router.get('/api/machines/worker/release', guard(['machine', 'service', 'admin']), (req, res) => {
    const r = release();
    if (!r) return res.status(404).json({ error: 'No release published' });
    res.set('Cache-Control', 'no-store').json({ release: r.text, signature: r.signature });
  });

  router.get('/api/machines/worker/files/:name', guard(['machine', 'service', 'admin']), (req, res) => {
    const r = release();
    const name = req.params.name;
    if (!r || !NAME_RE.test(name) || !Array.isArray(r.data?.files) || !r.data.files.some((f) => f?.name === name)) {
      return res.status(404).json({ error: 'Not in the published release' });
    }
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream' });
    res.sendFile(path.resolve(config.voiceWorkerDir, name), { dotfiles: 'deny' }, (e) => { if (e && !res.headersSent) res.status(404).end(); });
  });

  return router;
}
