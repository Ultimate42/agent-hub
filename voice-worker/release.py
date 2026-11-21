#!/usr/bin/env python3
"""Sign and publish a release of the voice worker, on the server that hosts the hub (never on a machine).

    python release.py keygen  --private <file>                  a new Ed25519 key pair; the private key goes to <file>
                                                                (mode 600, never overwritten), the public key is printed:
                                                                it goes in each machine's settings (release_public_key)
    python release.py public  --private <file>                  print the public key again
    python release.py publish --private <file> --out <dir> [--version N]
                                                                copy the program into <dir> (HUB_VOICE_WORKER_DIR of the
                                                                hub) with release.json and its detached signature
                                                                release.json.sig. N defaults to the published version + 1;
                                                                a version never goes back (refused)
The private key stays out of any repository. Machines install a release only if the signature verifies with the public
key of their settings and the version is higher than theirs.
"""

import argparse
import base64
import hashlib
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ed25519  # noqa: E402

PROGRAM = ("voice_worker.py", "phonon_render.py", "ed25519.py")


def read_private(path: str) -> bytes:
    with open(path, encoding="ascii") as f:
        key = base64.b64decode(f.read().strip(), validate=True)
    if len(key) != 32:
        raise SystemExit("private key: 32 bytes expected")
    return key


def published_version(out: str) -> int:
    try:
        with open(os.path.join(out, "release.json"), encoding="utf-8") as f:
            return int(json.load(f)["version"])
    except (OSError, ValueError, KeyError):
        return 0


def write_atomic(path: str, data: bytes):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["keygen", "public", "publish"])
    ap.add_argument("--private", required=True)
    ap.add_argument("--out")
    ap.add_argument("--src", default=HERE)
    ap.add_argument("--version", type=int)
    a = ap.parse_args(argv)
    if a.command == "keygen":
        if os.path.exists(a.private):
            raise SystemExit(f"{a.private} exists: not overwritten")
        os.makedirs(os.path.dirname(os.path.abspath(a.private)), exist_ok=True)
        fd = os.open(a.private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        secret = os.urandom(32)
        with os.fdopen(fd, "w", encoding="ascii") as f:
            f.write(base64.b64encode(secret).decode() + "\n")
        print(base64.b64encode(ed25519.public_key(secret)).decode())
        return 0
    secret = read_private(a.private)
    if a.command == "public":
        print(base64.b64encode(ed25519.public_key(secret)).decode())
        return 0
    if not a.out:
        raise SystemExit("publish: --out <dir> is required")
    current = published_version(a.out)
    version = a.version if a.version is not None else current + 1
    if version <= current:
        raise SystemExit(f"version {version} refused: the published version is {current} (a version never goes back)")
    os.makedirs(a.out, exist_ok=True)
    files = []
    for name in PROGRAM:
        data = open(os.path.join(a.src, name), "rb").read()
        write_atomic(os.path.join(a.out, name), data)
        files.append({"name": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
    text = json.dumps({"version": version, "files": files}, sort_keys=True, separators=(",", ":"))
    signature = base64.b64encode(ed25519.sign(secret, text.encode("utf-8"))).decode()
    # The signature first: a machine reading between the two writes sees a mismatch and simply tries again later
    write_atomic(os.path.join(a.out, "release.json.sig"), (signature + "\n").encode())
    write_atomic(os.path.join(a.out, "release.json"), text.encode("utf-8"))
    print(f"version {version} published in {a.out} ({len(files)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
