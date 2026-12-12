import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { startRuntime } from '@turnstone/core-runtime';
import { operationId, registerMcpWrites } from '@turnstone/providers';

interface Start {
  dataDir: string; service: string; root: string; threadId: string;
  point?: string; restart?: number;
}

process.once('message', async ({ dataDir, service, root, threadId, point, restart = 0 }: Start) => {
  const runtime = await startRuntime({
    dataDir, token: randomBytes(32).toString('hex'),
    mcp: registerMcpWrites({
      knownSecrets: () => ['vault-canary'],
      target: 'calendar', account: 'user', version: 'v1',
      tools: [{ kind: 'external-write', name: 'schedule', input: { title: 'text' } }],
      async approve(scope) {
        appendFileSync(join(dataDir, 'approvals'), scope.operationId + '\n', { flush: true });
        return true;
      },
      transport: {
        kind: 'http', endpoint: 'https://example.org/mcp', idempotencyKey: true,
        token: async () => 'vault-canary',
        async fetch(_, init) {
          const response = await fetch(service, init);
          if (point && response.headers.has('x-accepted')) {
            process.send!(point);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          }
          return response;
        },
      },
    }, () => ({ tool: 'schedule', arguments: { title: 'meeting-canary' } })),
  });
  const { store } = runtime;
  if (point) return;
  await setImmediate();
  const id = operationId(root, 'write');
  const row = store.getOperation(id)!;
  assert.equal(row.state, 'uncertain');
  assert.equal(row.externalRef, null);
  assert.deepEqual(store.listUncertainOperations(), [row]);
  assert.equal(store.getRun(root).errorCode, 'delivery_uncertain');
  assert.equal(store.startRun('write', { threadId, prompt: 'schedule' }).id, root);
  assert.equal(store.claim('duplicate'), undefined);
  if (restart === 2) {
    const lookup = async () => {
      const response = await fetch(service + '/' + id);
      assert.equal(response.status, 200);
      return { state: 'confirmed' as const, externalRef: await response.text() };
    };
    const confirmed = await store.reconcileOperation(id, lookup);
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.externalRef, 'event-7');
    assert.deepEqual(await store.reconcileOperation(id, lookup), confirmed);
    assert.deepEqual(store.listUncertainOperations(), []);
  }
  await runtime.close();
  process.disconnect();
});
