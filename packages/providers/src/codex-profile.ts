import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { ProviderError } from './stream.js';

const windows = process.platform === 'win32';

// Never signal a persisted PID beyond a probe: it may now belong to someone else.
function requireExited(pid: unknown) {
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff) {
    try {
      process.kill(windows ? pid : -pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  throw new ProviderError('unavailable');
}

// The shell becomes the CLI in the same detached group. EOF before commit
// must exit without executing anything, even if the caller died during spawn.
const gate = 'IFS= read -r permit <&3 && [ "$permit" = start ] && exec "$@" 3<&-';

export function launchInProfile(home: string, executable: string, args: string[], env: NodeJS.ProcessEnv) {
  const db = new DatabaseSync(join(home, '.turnstone-codex.sqlite'));
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    // Replace the previous owner atomically. No late unlink from a previous
    // caller can release a successor, and a crash needs no time-based expiry.
    db.exec(`PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot=1), pid INTEGER NOT NULL) STRICT`);
    const owner = db.prepare('SELECT pid FROM owner').get();
    if (owner) requireExited(owner.pid);
    const publish = db.prepare('INSERT OR REPLACE INTO owner VALUES (1, ?)');
    if (windows) {
      // No POSIX exec gate: reserve before direct launch. A crash in the
      // spawn/publication gap leaves ownership unknown, never free.
      publish.run(0);
      db.exec('COMMIT');
      try {
        child = spawn(executable, args, { cwd: home, env, windowsHide: true });
      } finally {
        if (!child?.pid) db.exec('DELETE FROM owner WHERE pid=0');
      }
      if (child.pid) publish.run(child.pid);
    } else {
      child = spawn('/bin/sh', ['-c', gate, 'codex-launch', executable, ...args], {
        cwd: home, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      if (!child.pid) return child; // Deliver spawn errors through CodexRpc.
      const permit = child.stdio[3];
      if (!(permit instanceof Writable)) throw new ProviderError('unavailable');
      permit.on('error', () => permit.destroy());
      publish.run(child.pid);
      db.exec('COMMIT');
      permit.end('start\n');
    }
    return child;
  } catch {
    child?.stdio[3]?.destroy();
    child?.on('error', () => {});
    child?.kill();
    throw new ProviderError('unavailable');
  } finally {
    db.close();
  }
}
