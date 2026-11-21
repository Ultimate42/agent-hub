#!/usr/bin/env python3
"""Voice worker: lends a machine's processor to a voice service (Phonon, through ptts), over one outgoing WebSocket.

    python voice_worker.py supervise   what the machine starts at logon: runs `run`, starts it again after an update
                                       (exit 75) or a crash (with a growing delay), ends on the STOP file
    python voice_worker.py run         the worker itself
    python voice_worker.py stop        asks both to end (a computation already started is finished first) and to STAY
                                       stopped, logon included, until `start` (a DISABLED file in its folder)
    python voice_worker.py start       allows it to run again (removes DISABLED); the logon task or `supervise` starts it
    python voice_worker.py fingerprint prints sha256:<hex> of the token in the settings (to give to the hub's admin)
    python voice_worker.py --self-check  imports and settings only (first check of a downloaded release)
    python voice_worker.py run --probe   starts for real, connects to the hub, waits for its welcome, exits 0 (second
                                       check of a downloaded release, before it replaces anything)

The connection to the hub (`hub_url`, e.g. wss://hub.example.com/machines/ws) carries `Authorization: Bearer <token>`.
It is the machine's presence: connected = on and available. Orders (JSON): speak {id, texts, voice, rate}, cancel {id},
warm, ping {n}, hb {at}, hello_again. Answers: hello / state (rendering, loaded, self-test), binary audio frames
[1 byte n][n bytes id][16-bit PCM at 24 kHz], done {id, ...}, error {id, kind}, pong {n}, hb {at}.

What it never does: write a text it was given anywhere (logs carry ids, counts and error kinds only), keep anything on
disk but its log, accept a release whose signature does not verify with the public key of its settings, or install a
release whose version is not higher than the installed one. Settings: voice-worker.json next to this file (example in
voice-worker.config.example.json), or --config. VOICE_WORKER_TOKEN in the environment overrides the token (tests).
Dependencies: Python 3.12+, ptts 0.7.1 (with numpy), websockets 15 (pure Python).
"""

import argparse
import gc
import hashlib
import json
import logging
import logging.handlers
import os
import random
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import ed25519  # noqa: E402
import phonon_render  # noqa: E402

EXIT_UPDATED = 75
SELFTEST_TEXT = "Bonjour, ceci est un court essai de la voix, pour vérifier que le rendu reste correct."
RECONNECT_MAX_S = 300.0  # the wait between two connection attempts doubles from 2 s up to this...
RECONNECT_JITTER = 0.2   # ...times a factor between 1 - this and 1 + this
TRIAL_FAILURES = 2  # a new version that fails this many times before it held its connection is replaced by the previous
DEFAULTS = {
    "hub_url": None, "token": None, "model_dir": None, "voices_dir": None,
    "quant": "q8_0", "lang": "fr", "rewrites": "all",
    "threads": 2, "priority": "idle",          # idle | below_normal | normal
    "idle_unload_s": 600, "update_check_s": 3600,
    "update_trial_s": 30,                      # a new version is kept once connected this long AND one of its update
                                               # checks verified the published release (its own updater works)
    "update_trial_max_s": 1800,                # still unconfirmed after this, while the supervisor reads and verifies
                                               # the published release itself: the new version is put back
    "update_trial_grace_s": 60,                # ...and the hub has answered long enough for it to confirm (after an
                                               # outage: update_trial_s + one update check + this)
    "release_public_key": None,                # base64 of the 32-byte Ed25519 public key of the publishing server
    "log_dir": None,                           # default: <install>/logs
    "selftest_voice": None,                    # default: the first voice file of voices_dir
    "per_char_bounds": [0.03, 0.10],           # seconds of audio per character accepted by the self-test
}
log = logging.getLogger("voice-worker")


# --- settings, logs, priority ---------------------------------------------------------------------------------------

def config_path(arg: str | None) -> str:
    return arg or os.environ.get("VOICE_WORKER_CONFIG") or os.path.join(HERE, "voice-worker.json")


def load_config(path: str) -> dict:
    with open(path, encoding="utf-8-sig") as f:  # a byte order mark (Windows editors) is accepted
        cfg = {**DEFAULTS, **json.load(f)}
    if os.environ.get("VOICE_WORKER_TOKEN"):
        cfg["token"] = os.environ["VOICE_WORKER_TOKEN"]
    missing = [k for k in ("hub_url", "token", "model_dir", "voices_dir") if not cfg.get(k)]
    if missing:
        raise ValueError(f"settings: missing {', '.join(missing)}")
    if not str(cfg["hub_url"]).startswith(("ws://", "wss://")):
        raise ValueError("settings: hub_url must start with ws:// or wss://")
    cfg["log_dir"] = cfg["log_dir"] or os.path.join(HERE, "logs")
    return cfg


def setup_logs(cfg: dict, name: str):
    os.makedirs(cfg["log_dir"], exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(os.path.join(cfg["log_dir"], f"{name}.log"), maxBytes=1 << 20,
                                                   backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.addHandler(handler)
    if sys.stderr is not None:  # None under pythonw.exe
        root.addHandler(logging.StreamHandler(sys.stderr))
    logging.getLogger("websockets").setLevel(logging.WARNING)


def lower_priority(level: str):
    """The whole process (and the ptts threads it starts afterwards) below the machine's own work."""
    if level == "normal":
        return
    try:
        if sys.platform == "win32":
            import ctypes

            klass = {"idle": 0x40, "below_normal": 0x4000}[level]
            ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), klass)
        else:
            target, current = {"idle": 19, "below_normal": 10}[level], os.nice(0)
            if current < target:
                os.nice(target - current)
    except Exception as e:
        log.warning("priority not lowered (%s)", type(e).__name__)


def installed_version() -> int:
    try:
        with open(os.path.join(HERE, "release.json"), encoding="utf-8") as f:
            return int(json.load(f)["version"])
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def stop_file() -> str:
    return os.path.join(HERE, "STOP")


def disabled_file() -> str:
    return os.path.join(HERE, "DISABLED")


def update_file(name: str) -> str:
    return os.path.join(HERE, "update", name)


def read_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path: str, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def confirm_trial():
    """The version installed last held its connection: it is kept (the previous one stays in update/previous)."""
    trial = read_json(update_file("trial.json"), None)
    if trial is not None:
        try:
            os.remove(update_file("trial.json"))
            log.info("version %s confirmed", trial.get("version"))
        except OSError:
            pass


def http_base(hub_url: str) -> str:
    base = hub_url.split("/", 3)
    return ("https://" if hub_url.startswith("wss://") else "http://") + base[2]


def token_fingerprint(token: str) -> str:
    return "sha256:" + hashlib.sha256(token.encode("utf-8")).hexdigest()


# --- the engine -----------------------------------------------------------------------------------------------------

class Engine:
    """ptts loaded on demand (warm or first job), dropped after `idle_unload_s` without work. A self-test runs after
    each load: audio length per character within bounds, sound not empty, not saturated (the sound itself differs from
    one call to the next on some machines, so it is not compared sample by sample)."""

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.tts = None
        self.selftest = None
        self.lock = threading.Lock()
        self.voices = self._voices()

    def _voices(self) -> dict:
        folder = os.path.join(self.cfg["voices_dir"], "voices")
        try:
            names = sorted(n for n in os.listdir(folder) if n.endswith(".safetensors"))
        except OSError:
            return {}
        return {n[:-len(".safetensors")]: phonon_render.file_sha256(os.path.join(folder, n)) for n in names}

    def rendering(self) -> dict:
        c = self.cfg
        return {**phonon_render.rendering(c["model_dir"], c["voices_dir"], c["quant"], c["lang"], c["rewrites"]),
                "voices": self.voices}

    @property
    def loaded(self) -> bool:
        return self.tts is not None

    def load(self):
        with self.lock:
            if self.tts is not None:
                return
            c = self.cfg
            t0 = time.monotonic()
            self.tts = phonon_render.open_tts(c["model_dir"], c["voices_dir"], c["quant"], c["lang"], c["rewrites"],
                                              int(c["threads"]))
            log.info("model loaded in %.1f s", time.monotonic() - t0)
            self.selftest = self._selftest()
            log.info("self-test %s", json.dumps(self.selftest))

    def unload(self):
        with self.lock:
            self.tts = None
            gc.collect()
        log.info("model unloaded (idle)")

    def _selftest(self) -> dict:
        import numpy as np

        voice = self.cfg["selftest_voice"] or next(iter(self.voices), None)
        if not voice:
            return {"ok": False, "why": "no voice"}
        # Twice: the first call after a load is slower (cold), the service judges the machine on the second one
        for _ in range(2):
            t0 = time.monotonic()
            first, n, peak, clipped = None, 0, 0.0, 0
            try:
                with phonon_render.stream(self.tts, SELFTEST_TEXT, voice) as s:
                    for chunk in s:
                        if first is None:
                            first = time.monotonic() - t0
                        a = np.abs(np.asarray(chunk, dtype=np.float32))
                        n += len(a)
                        if len(a):
                            peak = max(peak, float(a.max()))
                            clipped += int((a >= 0.999).sum())
            except Exception as e:
                return {"ok": False, "why": type(e).__name__}
        compute = time.monotonic() - t0
        audio_s = n / self.tts.sample_rate
        per_char = audio_s / len(SELFTEST_TEXT)
        lo, hi = self.cfg["per_char_bounds"]
        ok = n > 0 and lo <= per_char <= hi and peak > 0.01 and clipped / max(n, 1) < 0.01
        return {"ok": ok, "s_per_char": round(per_char, 4), "peak": round(peak, 3), "clipped": clipped,
                "first_ms": round((first or 0) * 1000), "compute_per_audio_s": round(compute / audio_s, 3) if audio_s else None}


# --- the connection -------------------------------------------------------------------------------------------------

class Joiner:
    """Joins the pieces of a job like sentences of one text: between two pieces, the engine's own trailing and leading
    silences (~0.75 s together, measured) are cut down to `keep_s` each (0.12 + 0.12 s: the median pause between two
    sentences of a whole text, measured 0.24 s). Inside a piece nothing changes, and nothing is held before the first
    speech of a piece: the first sound of a job is never delayed. Only a silence after speech is held until speech
    resumes (sent then, untouched) or the piece ends (cut)."""

    def __init__(self, pieces: int, rate: int, keep_s: float = 0.12, threshold: float = 0.01):
        import numpy as np

        self.np, self.last, self.keep, self.thr = np, pieces - 1, int(keep_s * rate), threshold
        self.frame = max(1, rate // 50)  # 20 ms
        self.index, self.lead, self.spoke = 0, False, False
        self.held = np.zeros(0, dtype=np.float32)

    def _loud(self, x):
        np, n = self.np, len(x) // self.frame
        if not n:
            return np.zeros(0, dtype=bool)
        return np.sqrt(np.mean(x[: n * self.frame].reshape(n, self.frame) ** 2, axis=1)) >= self.thr

    def start(self, index: int):
        self.index, self.lead, self.spoke = index, index > 0, False
        self.held = self.np.zeros(0, dtype=self.np.float32)

    def feed(self, chunk):
        np = self.np
        x = np.concatenate([self.held, np.asarray(chunk, dtype=np.float32)])
        self.held = np.zeros(0, dtype=np.float32)
        loud = self._loud(x)
        if self.lead:  # leading silence of a piece after the first: keep at most `keep` of it
            if not loud.any():
                self.held = x[-self.keep:]
                return np.zeros(0, dtype=np.float32)
            x = x[max(0, int(np.argmax(loud)) * self.frame - self.keep):]
            loud = self._loud(x)
            self.lead = False
        if self.index < self.last and loud.any():
            self.spoke = True
            end = (int(np.nonzero(loud)[0][-1]) + 1) * self.frame
            self.held, x = x[end:], x[:end]
        elif self.index < self.last and self.spoke:
            self.held, x = x, x[:0]  # silence after speech: maybe the end of the piece
        return x

    def end(self):
        """End of a piece: what is held, cut to `keep` unless it is the last piece."""
        held, self.held = self.held, self.np.zeros(0, dtype=self.np.float32)
        return held[: self.keep] if self.index < self.last else held


class Gone(Exception):
    """The connection to the hub is closed."""


class Worker:
    def __init__(self, cfg: dict, stop: threading.Event):
        self.cfg, self.stop = cfg, stop
        self.engine = Engine(cfg)
        self.ws = None
        self.send_lock = threading.Lock()
        self.job = None              # {"id", "cancel": Event, "thread"}
        self.loading = None          # thread loading the model
        self.last_work = time.monotonic()
        self.pending_update = None   # (folder, release) of a verified release, installed once idle
        self.version = installed_version()
        self.update_ok = False       # one update check of this version read and verified the published release
        self.rendering = self.engine.rendering()

    # sending (from the main thread and the job thread)
    def send_json(self, obj: dict):
        self._send(json.dumps(obj))

    def _send(self, data):
        ws = self.ws
        if ws is None:
            raise Gone()
        try:
            with self.send_lock:
                ws.send(data)
        except Exception as e:
            raise Gone() from e

    def settle(self):
        """Wait for a model load under way (a thread stopped inside the engine at exit aborts the process)."""
        loading = self.loading
        if loading is not None:
            loading.join()

    def state(self) -> dict:
        return {"loaded": self.engine.loaded, "selftest": self.engine.selftest, "busy": self.job is not None,
                "stopping": self.stop.is_set()}

    def hello(self):
        self.send_json({"t": "hello", "version": self.version, "rendering": self.rendering,
                        "threads": int(self.cfg["threads"]), "priority": self.cfg["priority"], "platform": sys.platform,
                        "python": "%d.%d" % sys.version_info[:2], **self.state()})

    def send_state(self):
        try:
            self.send_json({"t": "state", **self.state()})
        except Gone:
            pass

    # the session
    def session(self, ws, probe: bool = False) -> bool:
        """Serve one connection. probe: return True as soon as the hub has welcomed this program (nothing else)."""
        self.ws = ws
        self.hello()
        next_unload_check = time.monotonic()
        connected_at = time.monotonic()
        confirmed = False
        try:
            told_stopping = False
            while True:
                if self.stop.is_set() and not told_stopping:
                    told_stopping = True
                    self.send_state()  # the service stops choosing this machine; a job under way is finished
                # never leave while the model loads: a thread stopped inside the engine aborts the process at exit
                if self.stop.is_set() and self.job is None and self.loading is None:
                    return
                if self.pending_update and self.job is None and self.loading is None:
                    return
                try:
                    raw = ws.recv(timeout=1.0)
                except TimeoutError:
                    raw = None
                if raw is not None and not isinstance(raw, bytes):
                    try:
                        msg = json.loads(raw)
                        if probe and isinstance(msg, dict) and msg.get("t") == "welcome":
                            return True
                        if isinstance(msg, dict):
                            self.handle(msg)
                    except Gone:
                        raise
                    except Exception as e:  # an order of an unexpected shape never ends the program
                        log.warning("unreadable order ignored (%s)", type(e).__name__)
                now = time.monotonic()
                if probe and now - connected_at > 15:
                    return False
                # kept only if it holds its connection AND its own updater works (else it could never be replaced)
                if not confirmed and self.update_ok and now - connected_at >= float(self.cfg["update_trial_s"]):
                    confirmed = True
                    confirm_trial()
                if now >= next_unload_check:
                    next_unload_check = now + 5
                    if (self.engine.loaded and self.job is None and self.loading is None
                            and now - self.last_work > float(self.cfg["idle_unload_s"])):
                        self.engine.unload()
                        self.send_state()
        finally:
            self.ws = None
            job = self.job
            if job:  # the connection is gone: nobody can receive what is left
                job["cancel"].set()

    def handle(self, msg: dict):
        t = msg.get("t")
        if t == "speak":
            self.speak(msg)
        elif t == "cancel":
            job = self.job
            if job and job["id"] == msg.get("id"):
                job["cancel"].set()
                log.info("job %s cancelled", job["id"])
        elif t == "warm":
            self.warm()
        elif t == "ping":
            self.send_json({"t": "pong", "n": msg.get("n")})
        elif t == "hb":
            self.send_json({"t": "hb", "at": msg.get("at")})
        elif t == "hello_again":
            self.hello()

    def warm(self):
        self.last_work = time.monotonic()
        if self.engine.loaded or self.loading is not None or self.stop.is_set():
            return

        def load():
            try:
                self.engine.load()
            except Exception as e:
                log.warning("model load failed (%s)", type(e).__name__)
            finally:
                self.loading = None
            self.send_state()

        self.loading = threading.Thread(target=load, daemon=True, name="load")
        self.loading.start()

    def speak(self, msg: dict):
        job_id = str(msg.get("id") or "")[:64]
        refuse = None
        if not job_id or not isinstance(msg.get("texts"), list) or not msg["texts"]:
            refuse = "bad_order"
        elif self.stop.is_set() or self.pending_update:
            refuse = "stopping"
        elif self.job is not None:
            refuse = "busy"
        elif msg.get("voice") not in self.engine.voices:
            refuse = "unknown_voice"
        elif int(msg.get("rate") or 24000) != 24000:
            refuse = "bad_rate"
        if refuse:
            log.info("job %s refused (%s)", job_id or "?", refuse)
            self.send_json({"t": "error", "id": job_id, "kind": refuse, "refused": True})
            return
        job = {"id": job_id, "cancel": threading.Event()}
        job["thread"] = threading.Thread(target=self.run_job, args=(job, msg["texts"], msg["voice"]), daemon=True,
                                         name="job")
        self.job = job
        self.last_work = time.monotonic()
        job["thread"].start()

    def run_job(self, job: dict, texts: list, voice: str):
        prefix = bytes([len(job["id"])]) + job["id"].encode("latin-1")
        t0 = time.monotonic()
        first, samples, outcome = None, 0, "done"
        chars = sum(len(t) for t in texts)
        try:
            if not self.engine.loaded:
                self.engine.load()  # under the engine's lock: waits for a load already under way
            joiner = Joiner(len(texts), self.engine.tts.sample_rate)

            def send(x):
                nonlocal first, samples
                if not len(x):
                    return
                pcm = phonon_render.pcm16(x)
                if first is None:
                    first = time.monotonic() - t0
                samples += len(pcm) // 2
                self._send(prefix + pcm)

            for index, text in enumerate(texts):
                joiner.start(index)
                with phonon_render.stream(self.engine.tts, text, voice) as s:
                    for chunk in s:
                        if job["cancel"].is_set():
                            break
                        send(joiner.feed(chunk))
                if job["cancel"].is_set():
                    outcome = "cancelled"
                    break
                send(joiner.end())
                # end of a piece: the service may hand what is left to another source here (no sound twice)
                self.send_json({"t": "piece", "id": job["id"], "i": index})
            compute = time.monotonic() - t0
            if outcome == "done":
                audio_s = samples / 24000
                self.send_json({"t": "done", "id": job["id"], "audio_s": round(audio_s, 3), "compute_s": round(compute, 3),
                                "first_ms": round((first or 0) * 1000)})
            log.info("job %s %s: %d characters, %.1f s of audio, %.2f s of computation, first chunk %d ms", job["id"],
                     outcome, chars, samples / 24000, compute, round((first or 0) * 1000))
        except Gone:
            log.info("job %s stopped: connection lost", job["id"])
        except Exception as e:  # the engine's message may quote the text: only its kind is kept
            nothing = "nothing to synthesize" in str(e)
            log.warning("job %s failed (%s%s)", job["id"], type(e).__name__, ", nothing to say" if nothing else "")
            try:
                self.send_json({"t": "error", "id": job["id"], "kind": type(e).__name__, "nothing": nothing})
            except Gone:
                pass
        finally:
            self.last_work = time.monotonic()
            self.job = None
            self.send_state()


def _connect(cfg: dict):
    from websockets.sync.client import connect

    return connect(cfg["hub_url"], additional_headers={"Authorization": f"Bearer {cfg['token']}"}, open_timeout=15,
                   max_size=1 << 20, ping_interval=20, ping_timeout=20, compression=None, user_agent_header="voice-worker")


def probe(cfg: dict) -> int:
    """`run --probe`: the real start (settings, rendering, connection, hello) up to the hub's welcome. 0 = it works."""
    worker = Worker(cfg, threading.Event())
    for attempt in range(3):
        try:
            with _connect(cfg) as ws:
                if worker.session(ws, probe=True):
                    log.info("probe: version %s started and was welcomed by the hub", worker.version)
                    return 0
        except Exception as e:
            log.info("probe: connection failed (%s)", type(e).__name__)
        time.sleep(3)
    return 4


def serve(cfg: dict, stop: threading.Event) -> int:
    """Connect, serve, reconnect; returns EXIT_UPDATED after installing a release, 0 when asked to stop."""
    from websockets.exceptions import InvalidStatus

    worker = Worker(cfg, stop)
    updater = Updater(cfg, worker, stop)
    updater.start()
    log.info("worker %s started (rendering: ptts %s, %d voices, %d threads, priority %s)", worker.version,
             worker.rendering.get("ptts"), len(worker.engine.voices), int(cfg["threads"]), cfg["priority"])
    delay = 2.0
    while not stop.is_set():
        if worker.pending_update:
            if worker.job is not None:
                worker.job["thread"].join()
            worker.settle()
            staging, release = worker.pending_update
            if updater.probe(staging, release) and updater.install(staging, release):
                return EXIT_UPDATED
            updater.failed(release["version"])  # tried again later, with a growing delay; meanwhile it serves
            worker.pending_update = None
        began = time.monotonic()
        try:
            with _connect(cfg) as ws:
                log.info("connected to the hub")
                delay = 2.0
                worker.session(ws)
        except InvalidStatus as e:
            status = e.response.status_code
            log.warning("hub refused the connection (HTTP %s%s)", status,
                        ": token unknown or revoked" if status in (401, 403) else "")
            delay = RECONNECT_MAX_S if status in (401, 403) else delay
        except Exception as e:
            log.info("connection to the hub lost or impossible (%s)", type(e).__name__)
        if stop.is_set():
            break
        if worker.pending_update:
            continue
        if time.monotonic() - began > 60:
            delay = 2.0
        wait = min(delay, RECONNECT_MAX_S) * (1 - RECONNECT_JITTER + 2 * RECONNECT_JITTER * random.random())
        stop.wait(wait)
        delay = min(delay * 2, RECONNECT_MAX_S)
    job = worker.job
    if job:  # a computation already started is finished (its connection is gone: nothing more to do)
        job["thread"].join()
    worker.settle()
    log.info("worker stopped")
    return 0


# --- updates --------------------------------------------------------------------------------------------------------

class Updater(threading.Thread):
    """At start, then every `update_check_s`: the release published by the hub. Installed only when its Ed25519
    signature verifies with the public key of the settings and its version is higher than the installed one; every
    file is checked against its sha256, and the new program must pass --self-check before it replaces this one."""

    NAME_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-")

    def __init__(self, cfg: dict, worker: Worker, stop: threading.Event):
        super().__init__(daemon=True, name="updater")
        self.cfg, self.worker, self.stop = cfg, worker, stop
        self.held: dict[int, tuple[float, float]] = {}  # version that failed to install -> (next try, delay)

    def failed(self, version: int):
        """An install that failed is tried again after 5 min, then 10, 20... up to a day: never a tight loop."""
        _, delay = self.held.get(version, (0.0, 150.0))
        delay = min(delay * 2, 86400.0)
        self.held[version] = (time.monotonic() + delay, delay)
        log.warning("update %s held for %.0f min", version, delay / 60)

    def run(self):
        if not self.cfg.get("release_public_key"):
            log.info("updates off: no release_public_key in the settings")
            return
        self.stop.wait(5)
        while not self.stop.is_set():
            if self.worker.pending_update:  # being installed: wait for the outcome
                self.stop.wait(5)
                continue
            wait = float(self.cfg["update_check_s"])
            try:
                staged = self.check()
                if staged:
                    self.worker.pending_update = staged
                    continue
            except Exception as e:  # hub unreachable, token not added yet, release read mid-publication: sooner
                log.warning("update check failed (%s)", type(e).__name__)
                wait = min(wait, 300.0)
            if self.held:  # a held version is tried again when its hold ends, not at the next hourly check
                wait = min(wait, max(5.0, min(t for t, _ in self.held.values()) - time.monotonic()))
            self.stop.wait(wait)

    def _get(self, path: str) -> bytes:
        req = urllib.request.Request(http_base(self.cfg["hub_url"]) + path,
                                     headers={"Authorization": f"Bearer {self.cfg['token']}", "User-Agent": "voice-worker"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()

    def check(self) -> tuple[str, dict] | None:
        try:
            published = json.loads(self._get("/api/machines/worker/release"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        release = verify_release(published, self.cfg["release_public_key"], installed_version())
        if (release is not None or _refusal in ("same", "older")) and self.worker is not None:
            self.worker.update_ok = True  # this program's update path works: the published release was read and verified
        if release is None:
            if _refusal in ("signature", "malformed"):  # possibly read while it was being published
                raise RuntimeError("release refused: " + _refusal)
            return None
        held = self.held.get(release["version"])
        if held and time.monotonic() < held[0]:
            return None
        if release["version"] in read_json(update_file("refused.json"), []):
            return None  # it was installed and failed at start: only a higher version is tried
        staging = os.path.join(HERE, "update", str(release["version"]))
        shutil.rmtree(staging, ignore_errors=True)
        os.makedirs(staging)
        for f in release["files"]:
            data = self._get("/api/machines/worker/files/" + f["name"])
            if hashlib.sha256(data).hexdigest() != f["sha256"] or len(data) != f["size"]:
                shutil.rmtree(staging, ignore_errors=True)
                raise RuntimeError(f"update {release['version']}: {f['name']} differs from the signed release")
            with open(os.path.join(staging, f["name"]), "wb") as out:
                out.write(data)
        with open(os.path.join(staging, "release.json"), "w", encoding="utf-8") as out:
            out.write(published["release"])
        # -B: the check writes no __pycache__ in the staging folder (only the signed files are ever installed anyway)
        check = subprocess.run([sys.executable, "-B", os.path.join(staging, "voice_worker.py"), "--self-check",
                                "--config", self.cfg["_path"]], cwd=staging, capture_output=True, timeout=120,
                               env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        if check.returncode != 0:
            log.warning("update %s refused: its self-check failed (exit %s)", release["version"], check.returncode)
            shutil.rmtree(staging, ignore_errors=True)
            self.failed(release["version"])
            return None
        log.info("update %s verified, installed once idle", release["version"])
        return staging, release

    def probe(self, staging: str, release: dict) -> bool:
        """The staged program starts for real and is welcomed by the hub (this program is disconnected meanwhile)."""
        try:
            r = subprocess.run([sys.executable, "-B", os.path.join(staging, "voice_worker.py"), "run", "--probe",
                                "--config", self.cfg["_path"]], cwd=staging, capture_output=True, timeout=120,
                               env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
            code = r.returncode
        except subprocess.TimeoutExpired:
            code = "timeout"
        if code != 0:
            log.warning("update %s refused: it did not start and reach the hub (exit %s)", release["version"], code)
            return False
        return True

    def install(self, staging: str, release: dict) -> bool:
        """Put the files of the signed release in place, release.json last (the installed version changes only once
        every file is there). Only the files the release lists: nothing else from the staging folder. A failure puts
        the previous files back. The settings file is never part of a release."""
        names = [f["name"] for f in release["files"]]
        backup = os.path.join(HERE, "update", "previous")
        replaced = []
        # The trial marker first: a power cut in the middle of the replacements leaves a trial the supervisor can undo
        write_json(update_file("trial.json"), {"version": release["version"], "failures": 0, "since": time.time()})
        try:
            shutil.rmtree(backup, ignore_errors=True)
            os.makedirs(backup)
            for name in [*names, "release.json"]:  # the previous version, whole: what a roll back puts back
                if os.path.exists(os.path.join(HERE, name)):
                    shutil.copy2(os.path.join(HERE, name), os.path.join(backup, name))
            for name in names:
                dst = os.path.join(HERE, name)
                os.replace(os.path.join(staging, name), dst)
                replaced.append(name)
            os.replace(os.path.join(staging, "release.json"), os.path.join(HERE, "release.json"))
        except OSError as e:
            for name in replaced:
                try:
                    if os.path.exists(os.path.join(backup, name)):
                        os.replace(os.path.join(backup, name), os.path.join(HERE, name))
                    else:
                        os.remove(os.path.join(HERE, name))
                except OSError:
                    pass
            log.warning("update %s not installed (%s): previous files kept", release["version"], type(e).__name__)
            try:
                os.remove(update_file("trial.json"))
            except OSError:
                pass
            return False
        shutil.rmtree(staging, ignore_errors=True)
        # On trial until it held its connection and its own update check worked; the supervisor puts it back otherwise
        log.info("update installed: version %s (on trial)", installed_version())
        return True


_refusal = None  # why verify_release refused the last release: signature, malformed, older, same


def verify_release(published: dict, public_key_b64: str, current: int) -> dict | None:
    """The release (dict) if its signature verifies and its version is higher than `current`, else None (logged)."""
    import base64

    global _refusal
    _refusal = "malformed"
    try:
        text = published["release"]
        signature = base64.b64decode(published["signature"], validate=True)
        key = base64.b64decode(public_key_b64, validate=True)
    except (KeyError, TypeError, ValueError):
        log.warning("release refused: malformed")
        return None
    if not isinstance(text, str) or not ed25519.verify(key, text.encode("utf-8"), signature):
        log.warning("release refused: the signature does not verify")
        _refusal = "signature"
        return None
    try:
        release = json.loads(text)
        version = int(release["version"])
        files = release["files"]
        assert isinstance(files, list) and files
        for f in files:
            assert set(f["name"]) <= Updater.NAME_CHARS and not f["name"].startswith(".")
            assert f["name"] not in ("voice-worker.json", "release.json", "STOP") and isinstance(f["size"], int)
            assert len(f["sha256"]) == 64
        assert any(f["name"] == "voice_worker.py" for f in files)
    except (ValueError, KeyError, TypeError, AssertionError):
        log.warning("release refused: signed but malformed")
        return None
    if version <= current:
        _refusal = "same" if version == current else "older"
        if version < current:
            log.warning("release %s refused: older than the installed %s", version, current)
        return None
    _refusal = None
    return release


# --- commands -------------------------------------------------------------------------------------------------------

def watch_stop(stop: threading.Event):
    def loop():
        while not stop.is_set():
            if os.path.exists(stop_file()):
                log.info("STOP file: finishing")
                stop.set()
            stop.wait(1.0)

    threading.Thread(target=loop, daemon=True, name="stop-file").start()
    for sig in (signal.SIGINT, signal.SIGTERM, getattr(signal, "SIGBREAK", None)):
        if sig is not None:
            try:
                signal.signal(sig, lambda *_: stop.set())
            except (ValueError, OSError):
                pass


def run(cfg: dict) -> int:
    setup_logs(cfg, "voice-worker")
    lower_priority(cfg["priority"])
    stop = threading.Event()
    watch_stop(stop)
    try:
        return serve(cfg, stop)
    except Exception:
        log.exception("worker failed")
        return 1


def _single_instance(path: str):
    """A lock held while the supervisor lives: a second one (logon task and Startup folder both) exits at once."""
    f = open(path, "a+")
    try:
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def roll_back_if_failing() -> bool:
    """The version on trial ended in error before holding its connection: after TRIAL_FAILURES such ends, the previous
    version is put back and this one is never installed again (a higher version will be). True if it rolled back."""
    trial = read_json(update_file("trial.json"), None)
    if not isinstance(trial, dict):
        return False
    trial["failures"] = int(trial.get("failures", 0)) + 1
    if trial["failures"] < TRIAL_FAILURES:
        write_json(update_file("trial.json"), trial)
        return False
    return roll_back(trial, f"failed {trial['failures']} times at start")


_hub_ok_since = None  # when the supervisor's own release checks started to succeed without a break


def trial_overdue(cfg: dict) -> bool:
    """A version on trial for more than `update_trial_max_s` that never confirmed, while THIS program (the supervisor,
    still on the code it started with) can read and verify the published release: the new version's connection or
    update path is broken. True: put it back. Hub unreachable: False (an outage must not refuse a sound version)."""
    global _hub_ok_since
    trial = read_json(update_file("trial.json"), None)
    if not isinstance(trial, dict) or not isinstance(trial.get("since"), (int, float)):
        return False
    if time.time() - trial["since"] < float(cfg["update_trial_max_s"]):
        return False
    try:
        published = json.loads(Updater(cfg, None, threading.Event())._get("/api/machines/worker/release"))
        ok = verify_release(published, cfg["release_public_key"], -1) is not None
    except Exception as e:
        log.info("trial overdue but the hub's release cannot be read (%s): waiting", type(e).__name__)
        ok = False
    if not ok:
        _hub_ok_since = None
        return False
    now = time.monotonic()
    if _hub_ok_since is None:
        _hub_ok_since = now
    # After an outage the new version gets the time to come back (its longest wait between two connection attempts), hold
    # its connection and run one update check
    grace = (RECONNECT_MAX_S * (1 + RECONNECT_JITTER) + float(cfg["update_trial_s"])
             + min(float(cfg["update_check_s"]), 300.0) + float(cfg["update_trial_grace_s"]))
    return now - _hub_ok_since >= grace


def roll_back(trial: dict, why: str) -> bool:
    if not os.path.exists(update_file("trial.json")):  # confirmed meanwhile: it is kept, nothing to put back
        log.info("version %s confirmed before its roll back: kept", trial.get("version"))
        return False
    previous = update_file("previous")
    if not os.path.isfile(os.path.join(previous, "voice_worker.py")):
        log.warning("version %s fails at start and no previous version is kept", trial.get("version"))
        return False
    for name in os.listdir(previous):
        shutil.copy2(os.path.join(previous, name), os.path.join(HERE, name))
    refused = read_json(update_file("refused.json"), [])
    write_json(update_file("refused.json"), sorted(set(refused) | {trial.get("version")}))
    os.remove(update_file("trial.json"))
    log.warning("version %s %s: version %s put back", trial.get("version"), why, installed_version())
    return True


def supervise(cfg: dict) -> int:
    setup_logs(cfg, "supervisor")
    lock = _single_instance(os.path.join(HERE, "supervisor.lock"))
    if lock is None:
        log.info("another supervisor is running")
        return 0
    delay = 10.0
    flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
    if os.path.exists(disabled_file()):
        log.info("not started: stopped on request (voice_worker.py start, or install.ps1 -Start, allows it again)")
        return 0
    if os.path.exists(stop_file()):  # a transient STOP left while nothing ran: it was not meant for this start
        os.remove(stop_file())
    while True:
        if os.path.exists(stop_file()):
            os.remove(stop_file())
            log.info("stopped (STOP file)")
            return 0
        began = time.monotonic()
        child = subprocess.Popen([sys.executable, os.path.join(HERE, "voice_worker.py"), "run", "--config", cfg["_path"]],
                                 cwd=HERE, creationflags=flags)
        look_every = min(60.0, max(1.0, float(cfg["update_trial_max_s"]) / 4))
        overdue, next_look = False, time.monotonic() + look_every
        while True:
            try:
                code = child.wait(timeout=5)
                break
            except subprocess.TimeoutExpired:
                pass
            if time.monotonic() >= next_look:
                next_look = time.monotonic() + look_every
                if trial_overdue(cfg):
                    overdue = True
                    child.terminate()
                    try:
                        code = child.wait(timeout=60)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        code = child.wait()
                    break
        if overdue:
            trial = read_json(update_file("trial.json"), {})
            roll_back(trial, "never confirmed (its connection or its update check never worked) though the hub answers")
            continue
        if code == EXIT_UPDATED:
            log.info("restarting after an update")
            continue
        if os.path.exists(stop_file()):
            continue
        if code != 0 and roll_back_if_failing():
            continue
        if time.monotonic() - began > 300:
            delay = 10.0
        log.warning("worker ended (exit %s): started again in %.0f s", code, delay)
        end = time.monotonic() + delay
        while time.monotonic() < end and not os.path.exists(stop_file()):
            time.sleep(1.0)
        delay = min(delay * 2, 300.0)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Voice worker of a machine (see the module documentation)")
    ap.add_argument("command", nargs="?", default="run", choices=["run", "supervise", "stop", "start", "fingerprint"])
    ap.add_argument("--config")
    ap.add_argument("--self-check", action="store_true")
    ap.add_argument("--probe", action="store_true")
    a = ap.parse_args(argv)
    path = config_path(a.config)
    if a.command == "stop":
        open(disabled_file(), "w").close()
        open(stop_file(), "w").close()
        print("asked to stop, and to stay stopped until `start` (a computation already started is finished first)")
        return 0
    if a.command == "start":
        if os.path.exists(disabled_file()):
            os.remove(disabled_file())
        print("allowed to run again (started at the next logon, or now by the scheduled task)")
        return 0
    try:
        cfg = load_config(path)
    except (OSError, ValueError) as e:
        print(f"settings unusable: {e}", file=sys.stderr)
        return 2
    cfg["_path"] = os.path.abspath(path)
    if a.self_check:
        import websockets.sync.client  # noqa: F401  (the dependencies are there)

        assert ed25519.verify(ed25519.public_key(bytes(32)), b"", ed25519.sign(bytes(32), b""))
        print("ok")
        return 0
    if a.command == "fingerprint":
        print(token_fingerprint(cfg["token"]))
        return 0
    if a.probe:
        cfg["log_dir"] = os.path.join(HERE, "logs")  # the staging folder's: nothing mixed with the running version
        setup_logs(cfg, "probe")
        try:
            return probe(cfg)
        except Exception as e:
            log.warning("probe: failed (%s)", type(e).__name__)
            return 3
    return supervise(cfg) if a.command == "supervise" else run(cfg)


if __name__ == "__main__":
    sys.exit(main())
