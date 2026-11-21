# Voice worker: a machine lends its processor to a voice service

`voice_worker.py` runs the Phonon engine (ptts 0.7.1) on a machine of the deployment (a desktop PC, Windows or Linux) for a
voice service that streams speech. The machine keeps **one outgoing WebSocket** to the hub (`/machines/ws`); nothing listens
on the machine. The hub relays between the machine and the service (`/machines/service`) and decides nothing: the service
chooses which source computes each request, and falls back on its own processor when no machine fits or a machine fails.

```
machine ──wss /machines/ws──▶ hub ◀──ws /machines/service── voice service ◀── the app
          (Bearer machine token)          (Bearer service token)
```

## What the machine does

- Connected = available ("it is on, it says so"). It reconnects by itself (2 s, doubling up to 5 min; 5 min after a 401).
- On connection it announces its **rendering**: ptts version, quantisation, language, rewrites, sha256 of the weights, of the
  voice catalog and of each voice file it has, sha256 of `phonon_render.py` (the rendering code, byte-identical in the
  service). The service refuses the machine on any difference and says why (`/health`).
- `warm` loads the model, then a **self-test**: seconds of audio per character within `per_char_bounds`, sound not empty, not
  saturated. The sound is not compared sample by sample: the engine draws, and on some machines the same text differs from
  one call to the next. The model is dropped after `idle_unload_s` without work.
- `speak {id, texts, voice, rate: 24000}`: one job at a time, 16-bit PCM at 24 kHz in binary frames
  `[1 byte n][n bytes id][PCM]`, then `done`. The service resamples and encodes. `cancel {id}` stops it.
- Priority: `idle` by default (Windows `IDLE_PRIORITY_CLASS`, `nice 19` elsewhere), `threads` (2) for ptts.
- Logs (`logs/voice-worker.log`, 1 MB × 4): ids, counts, durations, error kinds. **Never a text**: an engine error is
  logged by its kind only.
- Stop: `python voice_worker.py stop` (or `install.ps1 -Stop`): a computation already started is finished, then it ends,
  and it STAYS stopped, logon included (a `DISABLED` file), until `voice_worker.py start` (`install.ps1 -Start`). From the
  server, revoking the token keeps it out too. `supervise` (what starts at logon) starts `run` again after an update
  (exit 75) or a crash.
- Pieces are joined like the sentences of one text: the engine's own trailing and leading silences between two pieces
  (~0.75 s together) are cut to 0.12 s each (the 0.24 s of a sentence pause, measured); nothing else changes.
- Every piece of a job ends with a `piece {id, i}` marker: the service may hand the pieces left to another source there
  (a machine that became slow), so no sound is heard twice.

## Settings (`voice-worker.json`, next to the program)

See `voice-worker.config.example.json`. `hub_url`, `token`, `model_dir`, `voices_dir` are required; the installer fills them.
Use explicit absolute folders: some applications on Windows redirect `%LOCALAPPDATA%`, a scheduled task would not see it.

## Tokens

The installer makes the machine's token **on the machine** and prints its fingerprint (`python voice_worker.py fingerprint`).
The hub's admin adds the fingerprint, no restart: `node scripts/machines.js add <name> sha256:<hex>`; revokes it the same way
(`revoke <name>`: the live connection is closed within 5 s). The file is `HUB_MACHINES_FILE`; it holds fingerprints only.
The service has its own token, `HUB_MACHINE_SERVICE_TOKEN`.

## Updates (signed)

On the publishing server only:
```
python voice-worker/release.py keygen  --private /path/outside/any/repo/release.key   # prints the public key
python voice-worker/release.py publish --private /path/outside/any/repo/release.key --out $HUB_VOICE_WORKER_DIR
```
The hub serves `release.json`, its detached Ed25519 signature and the files (`GET /api/machines/worker/release`,
`/api/machines/worker/files/<name>`, machine token). The worker checks at start and every `update_check_s`: the signature
must verify with `release_public_key` of its settings, the version must be higher than its own (a version never goes back),
each file must match its sha256 and size, and the new program must pass `--self-check` (run with `-B`). Once no job
runs, the new program is **started for real** (`run --probe`: settings, rendering, connection, hello) and must be
welcomed by the hub; only then is it installed: the files the release lists, `release.json` last, the previous files
put back if a copy fails, and the previous version kept in `update/previous` (the trial marker is written before the
first file is replaced). The new version is **on trial** until it has held its connection `update_trial_s` (30 s)
**and** one of its own update checks has read and verified the published release: a version whose updater is broken
is never kept. If it ends in error twice before that, or is still unconfirmed after `update_trial_max_s` (30 min) while
the supervisor (still on the code it started with) reads and verifies the release itself, and has done so long enough
for the new version to confirm after an outage (`update_trial_grace_s`), the previous version is put back and this one
is never installed again (`update/refused.json`; a higher version will be). So a signed
release with a bug can always be replaced from the server. A release that fails its checks or its install is held
5 min, then 10, 20... up to a day (tried again when its hold ends), while the worker goes on serving. A release read
while it is being published is tried again within 5 min. The settings file is never part of a release. `ed25519.py` is pure Python (RFC 8032).

## Install on Windows without administrator rights

`install.ps1` (next to the three program files): makes a venv (Python 3.12, `ptts==0.7.1`, numpy, `websockets==15.0.1`),
copies the weights, writes the settings with a new token, prints the token's fingerprint, and registers a logon start
(scheduled task of the user, or a shortcut in the user's Startup folder if the task is refused), then starts it **through
that same path** (`Start-ScheduledTask`: Windows starts it, not the application that runs the script, which may redirect
AppData) and fails unless the program's own log says `worker N started` within 60 s; it prints `LastTaskResult`.
`install.ps1 -Stop`, `install.ps1 -Uninstall`.

## Tests

`python3 tests/voice_worker_unit.py` (signatures, versions, update, settings, release tool); the hub side:
`node --test tests/machines.test.js tests/machines-hub.test.js`.
