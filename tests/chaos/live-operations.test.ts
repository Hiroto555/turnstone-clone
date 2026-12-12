import { once } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import { RuntimeStore } from '@turnstone/core-runtime';
import { operationId } from '@turnstone/providers';
import { boot, killAt, profile } from './harness.js';
import { inspect } from './probe.js';

const worker = new URL('./core-mcp-child.ts', import.meta.url);

test('Nod: SIGKILL after external acceptance, two Core restarts, one write and explicit reconciliation', async () => {
  const dataDir = profile();
  const path = join(dataDir, 'runtime.sqlite');
  const store = new RuntimeStore(path);
  const { id: botId } = store.createBot('bot', { name: 'bot', provider: 'mock', model: 'test', instructions: '' });
  const { id: threadId } = store.createThread('thread', { botId });
  const { id: root } = store.startRun('write', { threadId, prompt: 'schedule' });
  store.close();
  const id = operationId(root, 'write');
  const log = join(dataDir, 'accepted');
  const calls: unknown[] = [];
  const lookups: string[] = [];
  // Deliberately non-idempotent, outside the killed process, and live throughout both restarts.
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      lookups.push(req.url!);
      if (req.url === '/' + id && readFileSync(log, 'utf8') === id + '\n') res.end('event-7');
      else res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const frame = JSON.parse(body);
    if (frame.method === 'notifications/initialized') return void res.writeHead(202).end();
    if (frame.method === 'tools/call') {
      calls.push(frame.params);
      appendFileSync(log, req.headers['idempotency-key'] + '\n', { flush: true });
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Accepted': 'yes' });
      res.flushHeaders(); // No receipt body: Core cannot confirm this request before SIGKILL.
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no_address');
  const init = { dataDir, root, threadId, service: 'http://127.0.0.1:' + address.port };
  const db = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => db.close());
  const rows = () => db.prepare('SELECT operation_id,run_id,attempt,state,external_ref FROM external_operations').all();
  const owner = { operation_id: id, run_id: root, attempt: 1 };
  await killAt(worker, init, 'accepted', async () => {
    expect(readFileSync(log, 'utf8')).toBe(id + '\n');
    expect(rows()).toEqual([{ ...owner, state: 'dispatched', external_ref: null }]);
    expect(inspect(dataDir).runs).toMatchObject([{ id: root, status: 'running' }]);
  });
  for (const restart of [1, 2]) {
    await boot(worker, { ...init, restart });
    expect(calls).toEqual([{ name: 'schedule', arguments: { title: 'meeting-canary' } }]);
    expect(readFileSync(log, 'utf8')).toBe(id + '\n');
    expect(readFileSync(join(dataDir, 'approvals'), 'utf8')).toBe(id + '\n');
    expect(lookups).toEqual(restart === 1 ? [] : ['/' + id]);
    expect(rows()).toEqual([{ ...owner, state: restart === 1 ? 'uncertain' : 'confirmed',
      external_ref: restart === 1 ? null : 'event-7' }]);
    const state = inspect(dataDir);
    expect(state.runs).toMatchObject([{ id: root, status: 'failed', attempt: 1, error: 'delivery_uncertain' }]);
    expect(state.messages.map(m => m.role)).toEqual(['user']);
    expect(state.leases).toEqual([]);
    expect(state.integrity).toEqual([{ integrity_check: 'ok' }]);
    for (const suffix of ['', '-wal']) {
      const bytes = readFileSync(path + suffix);
      for (const canary of ['vault-canary', 'meeting-canary']) expect(bytes.includes(canary)).toBe(false);
    }
  }
});
