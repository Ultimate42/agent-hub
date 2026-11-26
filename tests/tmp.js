// Temporary directories of the tests.
// tmpDir() creates the directory and removes it when the test process exits (passed, failed, timed out or interrupted),
// whatever the test did with it: a test cannot leak by omission. /tmp is a tmpfs on many hosts (RAM + swap), where
// forgotten directories pile up with every run of the suite.
// Each test file runs in its own process (node --test), so the exit of that process is the end of the file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = new Set();
let armed = false;

/**
 * Removes a directory tree, retrying a few times. On Windows a file that was open a moment ago (the database of a hub
 * that has just been stopped, a log still being flushed, an antivirus scan) stays locked for a short while and
 * the removal fails with EBUSY / EPERM / ENOTEMPTY; Node retries these when maxRetries is set.
 */
export function rmDir(d) {
  fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * Stops a child process and waits until it has really exited, so that its files (database, logs) are released
 * before a test removes them. A process that ignores the signal for `graceMs` is killed.
 * Safe on a missing, already-exited or never-started process.
 */
export function stopProc(p, signal = 'SIGTERM', graceMs = 5000) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } }, graceMs);
    p.once('exit', () => { clearTimeout(timer); resolve(); });
    try { p.kill(signal); } catch { clearTimeout(timer); resolve(); }
  });
}

function sweep() {
  for (const d of made) { try { rmDir(d); } catch { /* still locked: the OS temp cleaner will take it */ } }
  made.clear();
}

/** A new empty directory under os.tmpdir(), removed at process exit. */
export function tmpDir(prefix = 'test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(d);
  if (!armed) {
    armed = true;
    process.on('exit', sweep);
    for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(sig, () => { sweep(); process.exit(code); });
  }
  return d;
}
