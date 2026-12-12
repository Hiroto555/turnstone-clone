import { describe, expect, test, vi } from 'vitest';
import { AuthStatusSchema } from '../../packages/shared/dist/index.js';
import type { AuthIO, AuthTarget, Diagnose, Grant, Sink } from './auth.js';
import { barrier } from './harness.js';

function fixture(rotate: AuthIO['rotate']) {
  const vault = new Map<string, Grant>();
  const save = vi.fn((account: string, grant: Grant) => { vault.set(account, grant); });
  return {
    read: (id: string): Grant => vault.get(id) ?? { generation: 1, state: 'expired' },
    save, rotate: vi.fn(rotate),
  };
}

export function authContracts(open: (io: AuthIO) => AuthTarget, diagnose: Diagnose) {
  describe('Track 4 / OAuth ownership', () => {
    test('Open WebUI #30426: 20 callers, one rotation and durable save, independent account progresses', async () => {
      const held = barrier();
      const started = barrier();
      const io = fixture(async account => {
        if (account === 'A') { started.release(); await held.reached; }
      });
      const auth = open(io);
      const requests = Array.from({ length: 20 }, (_, i) =>
        auth.refresh('A', ['parent', 'child', 'routine'][i % 3]!, 1).then(value => {
          expect(io.read('A')).toEqual({ generation: 2, state: 'ready' });
          return AuthStatusSchema.parse(value);
        }));
      await started.reached;
      expect((await auth.refresh('B', 'child', 1)).status).toBe('ready');
      expect(io.read('A')).toEqual({ generation: 1, state: 'refreshing' });
      held.release();
      expect(await Promise.all(requests)).toEqual(Array(20).fill({ provider: 'chatgpt', status: 'ready' }));
      expect((await auth.refresh('A', 'late', 1)).status).toBe('ready');
      expect(io.rotate.mock.calls).toEqual([['A', 1], ['B', 1]]);
      expect(io.save.mock.calls.filter(([account, g]) => account === 'A' && g.state === 'ready'))
        .toEqual([['A', { generation: 2, state: 'ready' }]]);
    });

    test.each(['lost response', 'save failure'] as const)(
      'Lobe #14928: %s cannot replay a consumed generation even after restart', async fault => {
        const io = fixture(async () => {
          if (fault === 'lost response') throw new Error('connection dropped after consumption');
        });
        if (fault === 'save failure') {
          const save = io.save.getMockImplementation()!;
          io.save.mockImplementation((id, grant) => {
            if (grant.generation === 2 && grant.state === 'ready') throw new Error('vault unavailable');
            save(id, grant);
          });
        }
        const auth = open(io);
        const retry = (owner: AuthTarget) => owner.refresh('A', 'child', 1);
        const first = await Promise.all([retry(auth), retry(auth)]);
        const restarted = open(io);
        const results = [...first, await retry(auth), await retry(restarted)];
        expect(results.map(r => r.status)).toEqual(Array(4).fill('reauth_required'));
        expect(io.rotate.mock.calls).toEqual([['A', 1]]);
        expect(io.save.mock.calls[0]).toEqual(['A', { generation: 1, state: 'refreshing' }]);
        expect(io.save.mock.invocationCallOrder[0]).toBeLessThan(io.rotate.mock.invocationCallOrder[0]!);
        if (fault === 'save failure') {
          expect(io.save).toHaveBeenCalledWith('A', { generation: 2, state: 'ready' });
        }
        expect(io.read('A')).toEqual({ generation: 1, state: 'refreshing' });
        io.save('A', { generation: 3, state: 'expired' }); // new interactive grant
        io.rotate.mockImplementation(async () => {});
        expect((await restarted.refresh('A', 'parent', 3)).status).toBe('ready');
        expect(io.rotate.mock.calls).toEqual([['A', 1], ['A', 3]]);
      },
    );

    test('late success cannot resurrect a logged-out session', async () => {
      const reply = barrier();
      const started = barrier();
      const io = fixture(async () => { started.release(); await reply.reached; });
      const auth = open(io);
      const late = auth.refresh('A', 'child', 1);
      await started.reached;
      await auth.logout('A');
      reply.release();
      expect((await late).status).toBe('signed_out');
      expect(io.read('A')).toEqual({ generation: 2, state: 'signed_out' });
      expect(io.save.mock.calls.filter(([, g]) => g.state === 'ready')).toEqual([]);
    });
  });

  test('Cherry Studio #18650/#18670: secrets absent after serialization across all sinks', async () => {
    const markers = ['API', 'ACCESS', 'REFRESH', 'BEARER', 'COOKIE', 'CODE', 'ENV', 'CAUSE', 'BROKEN', 'PATH']
      .map(name => 'fixture-' + name + '-canary');
    const [api, access, refresh, bearer, cookie, code, env, cause, broken, path] = markers;
    const detail = { durationMs: 7, headers: { authorization: 'Bearer ' + bearer, cookie },
      nested: [{ access_token: access, refresh_token: refresh, apiKey: 'sk-' + api }] };
    const record = {
      operationId: 418, code: 'auth_required', details: [detail, detail], env: { UNKNOWN: env },
      url: 'https://example.invalid/' + path + '?code=' + code, serverKey: '{bad-json:' + broken,
      error: new Error('Bearer ' + bearer, { cause: new Error(cause) }),
    };
    Object.assign(record, { cycle: record });
    const outputs = new Map<Sink, string[]>();
    await diagnose(record, (sink, data) => {
      const text = typeof data === 'string' ? data : JSON.stringify(data);
      outputs.set(sink, [...outputs.get(sink) ?? [], text]);
    });
    for (const sink of ['structured log', 'UI', 'history', 'SSE replay'] as const) {
      const text = outputs.get(sink)?.join('\n');
      expect(text, sink).toContain('418');
      expect(text, sink).toContain('auth_required');
      for (const marker of markers) expect(text, sink).not.toContain(marker);
    }
    const log = JSON.parse(outputs.get('structured log')![0]!);
    expect(log.details).toEqual([{ durationMs: 7 }, { durationMs: 7 }]);
  });
}
