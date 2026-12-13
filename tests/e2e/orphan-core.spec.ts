import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, type ElectronApplication } from '@playwright/test';
import { addBot, answers, approve, button, launch, newThread, send, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

test.skip(!['linux', 'darwin'].includes(process.platform), 'Requires Linux /proc or macOS ps to verify fork state');

function inspect(pid: number) {
  if (process.platform === 'darwin') {
    const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,state=,lstart='],
      { encoding: 'utf8', env: { LC_ALL: 'C' } });
    if (ps.error) throw ps.error;
    if (ps.status === 1 && !ps.stdout && !ps.stderr) {
      // Only ESRCH confirms exit. A failed ps or a zombie is not a successful reap.
      try { process.kill(pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
        throw error;
      }
    }
    // macOS can report ?E briefly while the orphan is exiting. Keep polling through it.
    const row = ps.stdout.trim().match(/^(\d+)\s+(\d+)\s+([A-Z?])\S*\s+(.+)$/);
    if (ps.status !== 0 || ps.stderr || !row || Number(row[1]) !== pid) throw new Error('Cannot verify Core PID');
    return { parent: Number(row[2]), state: row[3], started: row[4] };
  }
  try {
    const status = readFileSync('/proc/' + pid + '/status', 'utf8');
    return { parent: Number(status.match(/^PPid:\s+(\d+)/m)?.[1]),
      state: status.match(/^State:\s+(\w)/m)?.[1], started: undefined };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function observe(app: ElectronApplication) {
  return app.evaluate(() => {
    const main = globalThis as typeof globalThis & {
      observed: { pids: number[] };
      coreRequests: { type: string; runId: string; attempt: number; pid: number }[];
    };
    return { pids: main.observed.pids, requests: main.coreRequests };
  });
}

function core(app: ElectronApplication, pid: number) {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) throw new Error('Invalid Core PID');
  const original = inspect(pid);
  if (!original || original.parent !== app.process().pid) throw new Error('Not a child of this test app');
  // The old Core is reparented after SIGKILL. Keep checking its original start time on macOS.
  const state = () => {
    const current = inspect(pid);
    if (!current) return 'gone';
    if (current.started !== original.started) throw new Error('Core PID was reused');
    return current.state;
  };
  return {
    state,
    async stop() {
      process.kill(pid, 'SIGSTOP');
      await expect.poll(state, { intervals: [10] }).toBe('T');
    },
    resume: () => state() === 'T' && process.kill(pid, 'SIGCONT'),
  };
}

const prompt = (runId: string, attempt: number) => '実行 ' + runId + ' · 試行 ' + attempt;

for (const allow of [true, false]) {
  test('orphan wakes first at lease expiry: ' + (allow ? 'allow' : 'deny'), async ({ profile }) => {
    let app = await launch(profile);
    let suspended: ReturnType<typeof core> | undefined;
    let db: DatabaseSync | undefined;
    try {
      const initial = await services(app);
      const first = await app.firstWindow();
      await expect(first.getByRole('navigation').getByRole('status')).toHaveText('接続済み');
      expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
      await importKey(first, initial, 'openai');
      await importKey(first, initial, 'github');
      for (const bot of ['Probe', 'Child', 'Parent']) await addBot(first, bot, 'openai');
      const threadId = await newThread(first);
      await button(first, '定期実行').click();
      await first.getByLabel('リポジトリ').fill('acme/demo');
      await first.getByLabel('委任先').selectOption({ label: 'Child' });
      await first.getByLabel('間隔（分）').fill('15');
      await button(first, '監視を設定').click();
      await approve(first);
      await expect.poll(() => initial.evaluate(s => s.prompt)).toContain('試行 1');
      const snapshot = await first.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
      const { parentRunId: parent, childRunId: child } = snapshot.delegations[0]!;
      expect(await initial.evaluate(s => s.prompt)).toContain(prompt(child, 1));
      expect(await initial.evaluate(s => [s.inputs.length, s.unexpected])).toEqual([0, 0]);
      const old = (await observe(app)).pids[0]!;
      expect(await observe(app)).toEqual({
        pids: [old], requests: [{ type: 'approve', runId: child, attempt: 1, pid: old }],
      });
      db = new DatabaseSync(join(profile, 'runtime/runtime.sqlite'), { readOnly: true });
      const lease = db.prepare(`SELECT p.pid, p.generation, l.owner, l.attempt, l.expires_at
        FROM leases l LEFT JOIN lease_processes p USING(run_id) WHERE run_id=?`);
      expect(lease.get(child)).toMatchObject({ pid: old, attempt: 1 });
      const orphan = core(app, old);
      suspended = orphan;
      await orphan.stop();
      const original = lease.get(child)!;
      expect(original).toMatchObject({ pid: old, attempt: 1 });
      const exited = once(app.process(), 'exit');
      app.process().kill('SIGKILL');
      expect((await exited)[1]).toBe('SIGKILL');

      app = await launch(profile);
      const native = await services(app, {
        openai: readFileSync(join(profile, 'vault/openai.bin'), 'utf8'),
        github: readFileSync(join(profile, 'vault/github.bin'), 'utf8'),
      });
      const page = await app.firstWindow();
      await expect(page.getByRole('navigation').getByRole('status')).toHaveText('接続済み');
      expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
      const pid = (await observe(app)).pids[0]!;
      expect(pid).not.toBe(old);
      await button(page, 'Probe').click();
      const otherThread = await newThread(page);
      await send(page, 'Independent control');
      const other = (await page.evaluate(threadId => window.turnstone!.getThread({ threadId }), otherThread)).runs[0]!.id;
      const pending = () => native.evaluate(s => s.prompt);
      await expect.poll(pending).toContain(prompt(other, 1));
      const { generation, owner } = lease.get(other)!;
      expect(lease.get(other)).toMatchObject({ pid, attempt: 1 });
      expect(generation).not.toBe(original.generation);
      expect(owner).not.toBe(original.owner);
      await decide(native, other, true);
      await expect(answers(page)).toHaveText(['Answer 1']);
      await button(page, 'Parent').click();
      await expect(page.getByText('waiting_for_child')).toBeVisible();
      expect(orphan.state()).toBe('T');
      expect(lease.get(child)).toEqual(original);
      expect(await pending()).toBe('');

      // Give the orphan the first sweep without racing a 1s timer or changing the real lease.
      const expiry = Number(original.expires_at);
      await delay(expiry - Date.now() - 300);
      let crashEvidence;
      const replacement = core(app, pid);
      try {
        await replacement.stop();
        await delay(expiry - Date.now() + 10);
        expect(Date.now()).toBeGreaterThan(expiry);
        expect(lease.get(child)).toEqual(original);
        expect(orphan.resume()).toBe(true);
        suspended = undefined;
        await expect.poll(orphan.state, { intervals: [10, 25, 50] }).toBe('gone');
        // A clean close deletes only the process evidence, not the expired lease.
        const retired = lease.get(child)!;
        crashEvidence = retired.pid !== null;
        expect(retired).toEqual(crashEvidence ? original : { ...original, pid: null, generation: null });
      } finally {
        replacement.resume();
      }

      await expect.poll(pending).toContain(prompt(child, 2));
      expect(lease.get(child)).toMatchObject({ pid, generation, owner, attempt: 2 });
      expect(await native.evaluate(s => s.inputs.length)).toBe(1);
      await decide(native, prompt(child, 2), allow);
      if (allow) {
        await expect.poll(pending).toContain(prompt(parent, 2));
        expect(lease.get(parent)).toMatchObject({ pid, generation, owner, attempt: 2 });
        await expect(answers(page)).toHaveCount(0);
        await decide(native, parent, true);
        await expect(answers(page)).toHaveText(['Answer 3']);
      } else {
        await expect(page.getByText('approval_denied')).toBeVisible();
        await expect(page.getByText('child_failed')).toBeVisible();
        await expect(answers(page)).toHaveCount(0);
      }
      const result = await page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
      expect(result.delegations).toMatchObject([{ parentRunId: parent, childRunId: child, resolvedAt: expect.any(Number) }]);
      expect(result.messages.filter(m => m.role === 'assistant').map(m => m.runId)).toEqual(allow ? [parent] : []);
      expect(result.runs.find(r => r.id === child)).toMatchObject({ attempt: 2, status: allow ? 'succeeded' : 'failed' });
      expect(result.runs.find(r => r.id === parent)).toMatchObject({
        attempt: allow ? 2 : 1, status: allow ? 'succeeded' : 'failed',
      });
      const request = (type: string, runId: string, attempt = 2) => ({ pid, type, runId, attempt });
      expect(await observe(app)).toEqual({ pids: [pid], requests: [
        request('approve', other, 1), request('model', other, 1), request('approve', child),
        ...(allow ? [request('model', child), request('approve', parent), request('model', parent)] : []),
      ] });
      expect(await native.evaluate(s => [s.inputs.length, s.unexpected, s.prompt])).toEqual([allow ? 3 : 1, 0, '']);
      expect(db.prepare("SELECT * FROM events WHERE type='delegation.resolved'").all()).toHaveLength(1);
      const history = db.prepare(`SELECT json_extract(payload, '$.status') AS status FROM events
        WHERE run_id=? AND type='run.status' ORDER BY id`).all(child);
      expect(history.map(row => row.status)).toEqual([
        'queued', 'running', 'queued', 'running', allow ? 'succeeded' : 'failed',
      ]);
      const crashes = db.prepare('SELECT run_id, generation, owner, attempt FROM crash_recoveries').all();
      expect(crashes).toEqual(crashEvidence ? [
        { run_id: child, generation: original.generation, owner: original.owner, attempt: 1 },
      ] : []);
      expect(db.prepare('SELECT * FROM leases').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM lease_processes').all()).toEqual([]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      db?.close();
      suspended?.resume();
      if (app.process().signalCode !== 'SIGKILL') await app.close();
    }
  });
}
