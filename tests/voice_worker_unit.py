"""Unit tests of the voice worker (voice-worker/): signed releases, versions that never go back, the update itself,
settings, the signing tool. No engine, no hub: a small local HTTP server stands for the hub's release routes.

    python3 tests/voice_worker_unit.py

Run it as a machine runs Python: WITHOUT PYTHONDONTWRITEBYTECODE (the install must cope with __pycache__ folders).
"""

import base64
import hashlib
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
WORKER_DIR = os.path.join(os.path.dirname(HERE), "voice-worker")
sys.path.insert(0, WORKER_DIR)

import ed25519  # noqa: E402
import voice_worker  # noqa: E402

SECRET = bytes(range(32))
PUBLIC = base64.b64encode(ed25519.public_key(SECRET)).decode()
OTHER_SECRET = bytes(range(1, 33))


def signed(version: int, files: list, secret: bytes = SECRET) -> dict:
    text = json.dumps({"version": version, "files": files}, sort_keys=True, separators=(",", ":"))
    return {"release": text, "signature": base64.b64encode(ed25519.sign(secret, text.encode())).decode()}


def entry(name: str, data: bytes) -> dict:
    return {"name": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


class Ed25519Tests(unittest.TestCase):
    def test_rfc8032_vector_and_tampering(self):
        sk = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        self.assertEqual(ed25519.public_key(sk).hex(), "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        sig = ed25519.sign(sk, b"")
        s = int.from_bytes(sig[32:], "little")
        self.assertFalse(ed25519.verify(ed25519.public_key(sk), b"", sig[:32] + (s + ed25519.q).to_bytes(32, "little")),
                         "S + q (same point, non-canonical S) is refused (RFC 8032 5.1.7)")
        bad_point = ((ed25519.p - 1) | (1 << 255)).to_bytes(32, "little")  # x = 0 with the sign bit set
        self.assertIsNone(ed25519._decompress(bad_point), "RFC 8032 5.1.3 step 4")
        self.assertTrue(sig.hex().startswith("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"))
        self.assertTrue(ed25519.verify(ed25519.public_key(sk), b"", sig))
        self.assertFalse(ed25519.verify(ed25519.public_key(sk), b"x", sig))
        self.assertFalse(ed25519.verify(ed25519.public_key(sk), b"", sig[:-1] + bytes([sig[-1] ^ 1])))
        self.assertFalse(ed25519.verify(b"short", b"", sig))


class ReleaseTests(unittest.TestCase):
    files = [entry("voice_worker.py", b"x")]

    def test_a_newer_signed_release_is_accepted(self):
        self.assertEqual(voice_worker.verify_release(signed(3, self.files), PUBLIC, 2)["version"], 3)

    def test_wrong_signature_is_refused(self):
        self.assertIsNone(voice_worker.verify_release(signed(3, self.files, OTHER_SECRET), PUBLIC, 2))
        r = signed(3, self.files)
        r["release"] = r["release"].replace('"version":3', '"version":9')   # tampered after signing
        self.assertIsNone(voice_worker.verify_release(r, PUBLIC, 2))
        self.assertIsNone(voice_worker.verify_release({"release": "{}", "signature": "!!"}, PUBLIC, 0))

    def test_a_version_never_goes_back(self):
        self.assertIsNone(voice_worker.verify_release(signed(2, self.files), PUBLIC, 2))
        self.assertIsNone(voice_worker.verify_release(signed(1, self.files), PUBLIC, 2))

    def test_signed_but_unsafe_names_are_refused(self):
        for bad in ("../x.py", "voice-worker.json", ".hidden", "a/b.py", "release.json"):
            files = [entry("voice_worker.py", b"x"), entry(bad, b"y")]
            self.assertIsNone(voice_worker.verify_release(signed(5, files), PUBLIC, 0), bad)
        self.assertIsNone(voice_worker.verify_release(signed(5, [entry("other.py", b"x")]), PUBLIC, 0))


class FakeHub(http.server.ThreadingHTTPServer):
    pass


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        hub = self.server
        if self.headers.get("Authorization") != f"Bearer {hub.token}":
            self.send_response(401)
            self.end_headers()
            return
        if self.path == "/api/machines/worker/release":
            body = json.dumps(hub.published).encode()
        elif self.path.startswith("/api/machines/worker/files/"):
            body = hub.files.get(self.path.rsplit("/", 1)[1])
        else:
            body = None
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.install = tempfile.mkdtemp(prefix="voice-worker-install-")
        self.addCleanup(shutil.rmtree, self.install, True)
        for n in ("voice_worker.py", "phonon_render.py", "ed25519.py"):
            shutil.copy(os.path.join(WORKER_DIR, n), self.install)
        with open(os.path.join(self.install, "release.json"), "w") as f:
            json.dump({"version": 2, "files": []}, f)
        self.hub = FakeHub(("127.0.0.1", 0), Handler)
        self.hub.token = "machine-token-" + "x" * 20
        threading.Thread(target=self.hub.serve_forever, daemon=True).start()
        self.addCleanup(self.hub.server_close)
        self.addCleanup(self.hub.shutdown)
        self.config = os.path.join(self.install, "voice-worker.json")
        with open(self.config, "w") as f:
            json.dump({"hub_url": f"ws://127.0.0.1:{self.hub.server_address[1]}/machines/ws", "token": self.hub.token,
                       "model_dir": self.install, "voices_dir": self.install, "release_public_key": PUBLIC}, f)

    def run_check(self) -> subprocess.CompletedProcess:
        """Updater.check() of the INSTALLED copy (its HERE is the install folder), in a child process."""
        code = ("import json, sys, threading; sys.path.insert(0, sys.argv[1]); import voice_worker as v;"
                "cfg = v.load_config(sys.argv[2]); cfg['_path'] = sys.argv[2];"
                "w = type('W', (), {'pending_update': None})();"
                "u = v.Updater(cfg, w, threading.Event())\n"
                "try:\n staged = u.check()\nexcept Exception as e:\n staged = None\n"
                "print(json.dumps({'staged': staged and staged[0], 'installed': bool(staged) and u.install(*staged), 'version': v.installed_version(),"
                " 'held': {k: round(d) for k, (_, d) in u.held.items()}}))")
        env = {k: v for k, v in os.environ.items() if k != "PYTHONDONTWRITEBYTECODE"}  # as on a real machine
        return subprocess.run([sys.executable, "-c", code, self.install, self.config], capture_output=True, text=True,
                              timeout=120, env=env)

    def publish(self, version, secret=SECRET, tamper=False):
        new = open(os.path.join(WORKER_DIR, "voice_worker.py"), "rb").read() + f"\n# release {version}\n".encode()
        files = {"voice_worker.py": new,
                 "phonon_render.py": open(os.path.join(WORKER_DIR, "phonon_render.py"), "rb").read(),
                 "ed25519.py": open(os.path.join(WORKER_DIR, "ed25519.py"), "rb").read()}
        self.hub.published = signed(version, [entry(n, d) for n, d in files.items()], secret)
        self.hub.files = {**files, **({"voice_worker.py": new + b"# changed on the way\n"} if tamper else {})}
        return new

    def result(self):
        r = self.run_check()
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_a_good_release_is_installed(self):
        new = self.publish(3)
        out = self.result()
        self.assertTrue(out["installed"])
        self.assertEqual(open(os.path.join(self.install, "voice_worker.py"), "rb").read(), new)
        with open(os.path.join(self.install, "release.json")) as f:
            self.assertEqual(json.load(f)["version"], 3)
        self.assertTrue(os.path.exists(self.config))   # the settings are never part of a release

    def test_installed_next_to_pycache_folders_only_the_signed_files(self):
        # A running program has imported its modules: __pycache__ exists where it is installed
        subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); import ed25519, phonon_render",
                        self.install], check=True, env={k: v for k, v in os.environ.items() if k != "PYTHONDONTWRITEBYTECODE"})
        self.assertTrue(os.path.isdir(os.path.join(self.install, "__pycache__")))
        self.publish(3)
        self.hub.files["extra.py"] = b"not listed"
        out = self.result()
        self.assertTrue(out["installed"], out)
        self.assertEqual(out["version"], 3)
        self.assertFalse(os.path.exists(os.path.join(self.install, "extra.py")))
        self.assertFalse(os.path.exists(os.path.join(self.install, "update", "3")))

    def test_a_failed_install_keeps_the_previous_files_and_version_and_is_held(self):
        before = open(os.path.join(self.install, "voice_worker.py"), "rb").read()
        self.publish(3)
        notes = b"notes"
        data = json.loads(self.hub.published["release"])
        data["files"].append(entry("notes.txt", notes))   # listed after voice_worker.py
        self.hub.published = signed(3, data["files"])
        self.hub.files["notes.txt"] = notes
        os.makedirs(os.path.join(self.install, "notes.txt", "x"))  # cannot be replaced: the install fails midway
        out = self.result()
        self.assertFalse(out["installed"])
        self.assertEqual(out["version"], 2, "release.json goes last: the version did not move")
        self.assertEqual(open(os.path.join(self.install, "voice_worker.py"), "rb").read(), before, "put back")

    def test_held_versions_wait_longer_each_time(self):
        u = voice_worker.Updater({"release_public_key": None}, None, threading.Event())
        delays = []
        for _ in range(12):
            u.failed(7)
            delays.append(u.held[7][1])
        self.assertEqual(delays[:3], [300.0, 600.0, 1200.0])
        self.assertEqual(delays[-1], 86400.0)

    def test_a_version_rolled_back_is_never_installed_again(self):
        os.makedirs(os.path.join(self.install, "update"), exist_ok=True)
        with open(os.path.join(self.install, "update", "refused.json"), "w") as f:
            json.dump([3], f)
        self.publish(3)
        self.assertIsNone(self.result()["staged"])
        self.publish(4)
        self.assertEqual(self.result()["version"], 4)

    def test_a_release_signed_by_another_key_is_refused(self):
        self.publish(3, secret=OTHER_SECRET)
        self.assertIsNone(self.result()["staged"])
        self.assertNotIn(b"# release 3", open(os.path.join(self.install, "voice_worker.py"), "rb").read())

    def test_an_older_or_same_version_is_refused(self):
        for v in (1, 2):
            self.publish(v)
            self.assertIsNone(self.result()["staged"])

    def test_a_file_changed_on_the_way_is_refused(self):
        self.publish(3, tamper=True)
        self.assertIsNone(self.result()["staged"])
        self.assertFalse(os.path.exists(os.path.join(self.install, "update", "3")))

    def test_a_release_that_fails_its_self_check_is_refused(self):
        broken = b"raise SystemExit(3)\n"
        self.hub.files = {"voice_worker.py": broken}
        self.hub.published = signed(3, [entry("voice_worker.py", broken)])
        self.assertIsNone(self.result()["staged"])


class TrialTests(unittest.TestCase):
    """A new version is on trial until it held its connection; failing at start twice puts the previous one back."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="voice-worker-trial-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for n in ("voice_worker.py", "phonon_render.py", "ed25519.py"):
            shutil.copy(os.path.join(WORKER_DIR, n), self.d)
        self.cfg = os.path.join(self.d, "voice-worker.json")
        with open(self.cfg, "w") as f:
            json.dump({"hub_url": "ws://127.0.0.1:9/machines/ws", "token": "t" * 30, "model_dir": self.d,
                       "voices_dir": self.d, "update_trial_s": 30}, f)

    def py(self, code):
        r = subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); import voice_worker as v\n" + code,
                            self.d], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_two_failures_at_start_put_the_previous_version_back_and_refuse_this_one(self):
        os.makedirs(os.path.join(self.d, "update", "previous"))
        with open(os.path.join(self.d, "update", "previous", "voice_worker.py"), "w") as f:
            f.write("# version 3\n")
        with open(os.path.join(self.d, "update", "previous", "release.json"), "w") as f:
            json.dump({"version": 3, "files": []}, f)
        with open(os.path.join(self.d, "release.json"), "w") as f:
            json.dump({"version": 4, "files": []}, f)
        with open(os.path.join(self.d, "update", "trial.json"), "w") as f:
            json.dump({"version": 4, "failures": 0}, f)
        self.assertEqual(self.py("print(v.roll_back_if_failing())"), "False")   # one failure: tried again
        self.assertEqual(json.load(open(os.path.join(self.d, "update", "trial.json")))["failures"], 1)
        self.assertEqual(self.py("print(v.roll_back_if_failing())"), "True")    # second: rolled back
        self.assertEqual(open(os.path.join(self.d, "voice_worker.py")).read(), "# version 3\n")
        self.assertEqual(json.load(open(os.path.join(self.d, "release.json")))["version"], 3)
        self.assertEqual(json.load(open(os.path.join(self.d, "update", "refused.json"))), [4])
        self.assertFalse(os.path.exists(os.path.join(self.d, "update", "trial.json")))

    def test_no_trial_no_roll_back_and_confirmation_ends_the_trial(self):
        self.assertEqual(self.py("print(v.roll_back_if_failing())"), "False")
        os.makedirs(os.path.join(self.d, "update"))
        with open(os.path.join(self.d, "update", "trial.json"), "w") as f:
            json.dump({"version": 4, "failures": 1}, f)
        self.py("v.confirm_trial()")
        self.assertFalse(os.path.exists(os.path.join(self.d, "update", "trial.json")))

    def test_a_version_that_does_not_start_fails_its_probe(self):
        staging = os.path.join(self.d, "update", "5")
        os.makedirs(staging)
        for n in ("phonon_render.py", "ed25519.py"):
            shutil.copy(os.path.join(WORKER_DIR, n), staging)
        src = open(os.path.join(WORKER_DIR, "voice_worker.py")).read()
        broken = src.replace("    worker = Worker(cfg, threading.Event())\n", "    raise RuntimeError('a bug')\n", 1)
        self.assertNotEqual(src, broken)
        with open(os.path.join(staging, "voice_worker.py"), "w") as f:
            f.write(broken)
        out = self.py("import threading\ncfg = v.load_config(sys.argv[1] + '/voice-worker.json'); cfg['_path'] = sys.argv[1] + '/voice-worker.json'\n"
                      "print(v.Updater(cfg, None, threading.Event()).probe(sys.argv[1] + '/update/5', {'version': 5}))")
        self.assertEqual(out, "False")
        # a version that starts but cannot reach any hub fails too (nothing listens on port 9)
        shutil.copy(os.path.join(WORKER_DIR, "voice_worker.py"), staging)
        out = self.py("import threading\ncfg = v.load_config(sys.argv[1] + '/voice-worker.json'); cfg['_path'] = sys.argv[1] + '/voice-worker.json'\n"
                      "print(v.Updater(cfg, None, threading.Event()).probe(sys.argv[1] + '/update/5', {'version': 5}))")
        self.assertEqual(out, "False")

    def test_stop_holds_across_logons_until_start(self):
        run = lambda *a: subprocess.run([sys.executable, os.path.join(self.d, "voice_worker.py"), *a, "--config", self.cfg],
                                        capture_output=True, text=True, timeout=60)
        self.assertEqual(run("stop").returncode, 0)
        self.assertTrue(os.path.exists(os.path.join(self.d, "DISABLED")))
        r = run("supervise")   # what the logon starts
        self.assertEqual(r.returncode, 0)
        self.assertIn("stopped on request", open(os.path.join(self.d, "logs", "supervisor.log")).read())
        self.assertEqual(run("start").returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.d, "DISABLED")))


class LiveHub:
    """A hub for the real program: WebSocket /machines/ws (welcome, then listens) and the release route over HTTP on
    the same port. mode: 'ok' serves `published`, 'broken' answers 500."""

    def __init__(self):
        from websockets.sync.server import serve

        self.mode, self.published, self.connections = "ok", None, 0
        hub = self

        def process_request(connection, request):
            if request.path.startswith("/api/machines/worker/release"):
                if hub.mode != "ok" or hub.published is None:
                    return connection.respond(500, "broken\n")
                return connection.respond(200, json.dumps(hub.published))
            return None

        def handler(ws):
            hub.connections += 1
            ws.send(json.dumps({"t": "welcome", "name": "bench"}))
            try:
                for _ in ws:
                    pass
            except Exception:
                pass

        self.server = serve(handler, "127.0.0.1", 0, process_request=process_request)
        self.port = self.server.socket.getsockname()[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()


BROKEN_UPDATER = (
    "    def _get(self, path: str) -> bytes:\n",
    "    def _get(self, path: str) -> bytes:\n"
    "        if \"run\" in sys.argv:\n"
    "            raise RuntimeError(\"a bug of this release in its updater\")\n",
)


class ConfirmationTests(unittest.TestCase):
    """R1: a new version is confirmed only once ITS OWN update check worked; one that connects but whose updater is
    broken is never kept, and the supervisor (still on the old code) puts it back."""

    def setUp(self):
        self.hub = LiveHub()
        self.addCleanup(self.hub.close)
        self.d = tempfile.mkdtemp(prefix="voice-worker-confirm-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for n in ("voice_worker.py", "phonon_render.py", "ed25519.py"):
            shutil.copy(os.path.join(WORKER_DIR, n), self.d)
        os.makedirs(os.path.join(self.d, "update"))
        with open(os.path.join(self.d, "release.json"), "w") as f:
            json.dump({"version": 2, "files": []}, f)
        self.hub.published = signed(2, [entry("voice_worker.py", b"x")])
        self.cfg = os.path.join(self.d, "voice-worker.json")
        with open(self.cfg, "w") as f:
            json.dump({"hub_url": f"ws://127.0.0.1:{self.hub.port}/machines/ws", "token": "t" * 30, "model_dir": self.d,
                       "voices_dir": self.d, "release_public_key": PUBLIC, "update_check_s": 1, "update_trial_s": 1,
                       "update_trial_max_s": 3, "update_trial_grace_s": 0, "priority": "normal"}, f)
        self.trial = os.path.join(self.d, "update", "trial.json")
        with open(self.trial, "w") as f:
            json.dump({"version": 2, "failures": 0, "since": time.time()}, f)

    def run_worker(self, seconds):
        p = subprocess.Popen([sys.executable, os.path.join(self.d, "voice_worker.py"), "run", "--config", self.cfg],
                             cwd=self.d, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(seconds)
        p.terminate()
        p.wait(30)

    def test_connected_but_updater_broken_is_not_confirmed(self):
        self.hub.mode = "broken"
        self.run_worker(12)   # connected all along, the trial delay passed many times
        self.assertGreater(self.hub.connections, 0)
        self.assertTrue(os.path.exists(self.trial), "not confirmed: its update check never worked")

    def test_confirmed_once_its_update_check_verified_the_release(self):
        self.run_worker(12)
        self.assertFalse(os.path.exists(self.trial))
        self.assertIn("version 2 confirmed", open(os.path.join(self.d, "logs", "voice-worker.log")).read())

    def test_supervisor_puts_back_a_version_never_confirmed_while_the_hub_answers(self):
        os.makedirs(os.path.join(self.d, "update", "previous"))
        shutil.copy(os.path.join(WORKER_DIR, "voice_worker.py"), os.path.join(self.d, "update", "previous", "voice_worker.py"))
        with open(os.path.join(self.d, "update", "previous", "release.json"), "w") as f:
            json.dump({"version": 1, "files": []}, f)
        # the installed version 2: connects fine, but its update check fails whenever it runs as the worker
        code = open(os.path.join(WORKER_DIR, "voice_worker.py")).read()
        broken = code.replace(*BROKEN_UPDATER, 1)
        self.assertNotEqual(code, broken)
        # this test's hub never goes away: a short reconnection wait (the grace is derived from it) keeps the test short
        broken = broken.replace("RECONNECT_MAX_S = 300.0", "RECONNECT_MAX_S = 1.0", 1)
        self.assertIn("RECONNECT_MAX_S = 1.0", broken)
        with open(os.path.join(self.d, "voice_worker.py"), "w") as f:
            f.write(broken)
        with open(self.trial, "w") as f:
            json.dump({"version": 2, "failures": 0, "since": time.time() - 10}, f)
        sup = subprocess.Popen([sys.executable, os.path.join(self.d, "voice_worker.py"), "supervise", "--config", self.cfg],
                               cwd=self.d, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            end = time.monotonic() + 60
            while time.monotonic() < end and os.path.exists(self.trial):
                time.sleep(0.5)
            self.assertFalse(os.path.exists(self.trial))
            self.assertEqual(json.load(open(os.path.join(self.d, "release.json")))["version"], 1)
            self.assertEqual(json.load(open(os.path.join(self.d, "update", "refused.json"))), [2])
            self.assertIn("never confirmed", open(os.path.join(self.d, "logs", "supervisor.log")).read())
        finally:
            open(os.path.join(self.d, "STOP"), "w").close()
            try:
                sup.wait(60)
            except subprocess.TimeoutExpired:
                sup.kill()
                sup.wait()


    def test_grace_includes_the_longest_reconnection_wait(self):
        # C1: a sound version back from a hub outage may wait up to RECONNECT_MAX_S x (1 + jitter) before it reconnects;
        # the supervisor must not judge it before that (else it is put back and refused for good)
        with open(self.trial, "w") as f:
            json.dump({"version": 2, "failures": 0, "since": time.time() - 10}, f)
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); import voice_worker as v\n"
                "cfg = v.load_config(sys.argv[2]); cfg['_path'] = sys.argv[2]\n"
                "print(v.trial_overdue(cfg)); time.sleep(2.5); print(v.trial_overdue(cfg))\n"
                "v._hub_ok_since = time.monotonic() - (v.RECONNECT_MAX_S * (1 + v.RECONNECT_JITTER) + 2 + 1)\n"
                "print(v.trial_overdue(cfg))\n")
        r = subprocess.run([sys.executable, "-c", code, self.d, self.cfg], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.split(), ["False", "False", "True"],
                         "not overdue before the reconnection wait, overdue once it is over")

    def test_roll_back_does_nothing_once_the_version_confirmed(self):
        # C2: the version confirms between the supervisor's decision and its roll back: kept, nothing put back
        os.makedirs(os.path.join(self.d, "update", "previous"))
        with open(os.path.join(self.d, "update", "previous", "voice_worker.py"), "w") as f:
            f.write("# version 1\n")
        with open(os.path.join(self.d, "update", "previous", "release.json"), "w") as f:
            json.dump({"version": 1, "files": []}, f)
        os.remove(self.trial)   # confirmed
        before = open(os.path.join(self.d, "voice_worker.py")).read()
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import voice_worker as v\n"
                "print(v.roll_back({'version': 2}, 'never confirmed'))\n")
        r = subprocess.run([sys.executable, "-c", code, self.d], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "False")
        self.assertEqual(open(os.path.join(self.d, "voice_worker.py")).read(), before, "nothing put back")
        self.assertEqual(json.load(open(os.path.join(self.d, "release.json")))["version"], 2)
        self.assertFalse(os.path.exists(os.path.join(self.d, "update", "refused.json")))


class JoinerTests(unittest.TestCase):
    """Pieces joined with the pause of a sentence end, nothing else changed."""

    def test_joins_cut_to_a_sentence_pause_and_nothing_else(self):
        import numpy as np

        sr = 24000
        sil = lambda s: np.zeros(int(s * sr), dtype=np.float32)  # noqa: E731
        tone = lambda s: (0.3 * np.sin(np.arange(int(s * sr)) * 2 * np.pi * 220 / sr)).astype(np.float32)  # noqa: E731
        pieces = [np.concatenate([sil(0.1), tone(1), sil(0.6), tone(0.5), sil(0.5)]),   # a pause inside: kept
                  np.concatenate([sil(0.3), tone(1), sil(0.5)]),
                  np.concatenate([sil(0.25), tone(1), sil(0.4)])]                        # the last: tail kept
        j = voice_worker.Joiner(len(pieces), sr)
        out, first_out = [], None
        for i, p in enumerate(pieces):
            j.start(i)
            for k in range(0, len(p), 1920):
                y = j.feed(p[k:k + 1920])
                if first_out is None:
                    first_out = len(y)
                out.append(y)
            out.append(j.end())
        x = np.concatenate(out)
        self.assertEqual(first_out, 1920, "the first chunk (silence before speech) is sent at once")
        loud = np.abs(x) > 0.01
        runs, run = [], 0
        for v in loud:
            if v:
                if run:
                    runs.append(run / sr)
                run = 0
            else:
                run += 1
        tail = run / sr
        gaps = [g for g in runs if g > 0.05]
        self.assertAlmostEqual(gaps.pop(0), 0.1, delta=0.03)  # the silence before the first speech: untouched
        self.assertEqual(len(gaps), 3, gaps)               # inner pause, then the two joins
        self.assertAlmostEqual(gaps[0], 0.6, delta=0.03)   # inside a piece: untouched
        self.assertAlmostEqual(gaps[1], 0.24, delta=0.03)  # joins: 0.12 + 0.12
        self.assertAlmostEqual(gaps[2], 0.24, delta=0.03)
        self.assertAlmostEqual(tail, 0.4, delta=0.03)      # the end of the last piece: untouched
        self.assertEqual(int(loud.sum()), int(sum((np.abs(p) > 0.01).sum() for p in pieces)), "no speech lost")


class SettingsTests(unittest.TestCase):
    def test_bom_and_missing_fields(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        p = os.path.join(d, "c.json")
        with open(p, "w", encoding="utf-8-sig") as f:
            json.dump({"hub_url": "wss://hub.example.com/machines/ws", "token": "t" * 30, "model_dir": "m", "voices_dir": "v"}, f)
        cfg = voice_worker.load_config(p)
        self.assertEqual(cfg["threads"], 2)
        self.assertEqual(voice_worker.http_base(cfg["hub_url"]), "https://hub.example.com")
        with open(p, "w") as f:
            json.dump({"hub_url": "https://x"}, f)
        with self.assertRaises(ValueError):
            voice_worker.load_config(p)

    def test_fingerprint(self):
        self.assertEqual(voice_worker.token_fingerprint("abc"), "sha256:" + hashlib.sha256(b"abc").hexdigest())


class ReleaseToolTests(unittest.TestCase):
    def test_keygen_publish_and_no_going_back(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        key, out = os.path.join(d, "keys", "release.key"), os.path.join(d, "out")
        tool = [sys.executable, os.path.join(WORKER_DIR, "release.py")]
        pub = subprocess.run(tool + ["keygen", "--private", key], capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(oct(os.stat(key).st_mode & 0o777), "0o600")
        self.assertNotEqual(subprocess.run(tool + ["keygen", "--private", key], capture_output=True).returncode, 0)
        subprocess.run(tool + ["publish", "--private", key, "--out", out], capture_output=True, check=True)
        published = {"release": open(os.path.join(out, "release.json")).read(),
                     "signature": open(os.path.join(out, "release.json.sig")).read().strip()}
        release = voice_worker.verify_release(published, pub, 0)
        self.assertEqual(release["version"], 1)
        self.assertEqual(sorted(f["name"] for f in release["files"]), ["ed25519.py", "phonon_render.py", "voice_worker.py"])
        r = subprocess.run(tool + ["publish", "--private", key, "--out", out, "--version", "1"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("never goes back", r.stderr)
        subprocess.run(tool + ["publish", "--private", key, "--out", out], capture_output=True, check=True)
        self.assertEqual(json.load(open(os.path.join(out, "release.json")))["version"], 2)


if __name__ == "__main__":
    unittest.main()
