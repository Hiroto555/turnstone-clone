import { expect } from '@playwright/test';
import { addBot, approve, button, newThread, test } from './desktop.js';
import { importKey, services } from './providers.js';

test('stale listRoutines responses, stale failures, and out-of-order overlap do not clobber routines', async ({
  app, page,
}) => {
  const native = await services(app);
  await importKey(page, native, 'github');
  await addBot(page, 'Child');
  await addBot(page, 'Parent');
  await newThread(page);
  await page.clock.install();

  const gate = await app.evaluateHandle(() => {
    const local = globalThis.fetch;
    const pending: Array<(mode: 'ok' | 'fail') => void> = [];
    let holdNext = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      const isList = url.origin.startsWith('http://127.0.0.1:') &&
        url.pathname === '/v1/routines' && (!options?.method || options.method === 'GET');
      if (!isList || holdNext <= 0) return local(input, options);
      holdNext--;
      const response = await local(input, options);
      const mode = await new Promise<'ok' | 'fail'>(resolve => { pending.push(resolve); });
      if (mode === 'fail') {
        return new Response(JSON.stringify({ code: 'internal' }), {
          status: 500, headers: { 'Content-Type': 'application/json' },
        });
      }
      return response;
    };
    return {
      hold(count = 1) { holdNext += count; },
      pendingCount: () => pending.length,
      release(index: number, mode: 'ok' | 'fail' = 'ok') {
        const resolve = pending[index];
        if (!resolve) throw new Error('Missing held request ' + index);
        resolve(mode);
      },
      restore() {
        globalThis.fetch = local;
        for (const resolve of pending) resolve('ok');
      },
    };
  });

  try {
    // 1. Hold initial listRoutines ([]) while user creates a routine; stale response must not wipe it.
    await gate.evaluate(g => g.hold(1));
    await button(page, '定期実行').click();
    await expect.poll(() => gate.evaluate(g => g.pendingCount())).toBe(1);
    await page.getByLabel('リポジトリ').fill('acme/demo');
    await page.getByLabel('委任先').selectOption({ label: 'Child' });
    await page.getByLabel('間隔（分）').fill('15');
    await button(page, '監視を設定').click();
    await approve(page);
    await expect(page.getByText(/15 分ごと · 次回/)).toBeVisible();
    await gate.evaluate(g => g.release(0, 'ok'));
    await page.evaluate(() => window.turnstone!.health({}));
    await expect(page.getByText(/15 分ごと · 次回/)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    // 2. Hold a poll capturing enabled=true, toggle to disabled, then release stale poll.
    await gate.evaluate(g => g.hold(1));
    await page.clock.fastForward(30_000);
    await expect.poll(() => gate.evaluate(g => g.pendingCount())).toBe(2);
    await button(page, '停止').click();
    await approve(page);
    await expect(page.getByText(/停止中/)).toBeVisible();
    await gate.evaluate(g => g.release(1, 'ok'));
    await page.evaluate(() => window.turnstone!.health({}));
    await expect(page.getByText(/停止中/)).toBeVisible();
    await expect(button(page, '再開')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    // 3. Hold a poll, toggle back to enabled, then fail the stale poll; no failure banner should appear.
    await gate.evaluate(g => g.hold(1));
    await page.clock.fastForward(30_000);
    await expect.poll(() => gate.evaluate(g => g.pendingCount())).toBe(3);
    await button(page, '再開').click();
    await approve(page);
    await expect(page.getByText(/15 分ごと · 次回/)).toBeVisible();
    await gate.evaluate(g => g.release(2, 'fail'));
    await page.evaluate(() => window.turnstone!.health({}));
    await expect(page.getByText(/15 分ごと · 次回/)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    // 4. Out-of-order overlapping polls: hold older poll (enabled=true), let newer poll observe disabled, then release older.
    await gate.evaluate(g => g.hold(1));
    await page.clock.fastForward(30_000);
    await expect.poll(() => gate.evaluate(g => g.pendingCount())).toBe(4);
    await page.evaluate(async () => {
      const [item] = await window.turnstone!.listRoutines({});
      await window.turnstone!.setRoutineEnabled({ routineId: item!.id, enabled: false }, crypto.randomUUID());
    });
    await page.clock.fastForward(30_000);
    await expect(page.getByText(/停止中/)).toBeVisible();
    await gate.evaluate(g => g.release(3, 'ok'));
    await page.evaluate(() => window.turnstone!.health({}));
    await expect(page.getByText(/停止中/)).toBeVisible();
    await expect(button(page, '再開')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    await gate.evaluate(g => g.restore());
  }
});

test('GitHub preview retry UI stays accurate and disabled across forward and backward clock adjustments', async ({
  app, page,
}) => {
  const native = await services(app);
  await importKey(page, native, 'github');
  await addBot(page, 'Watcher');
  await newThread(page);

  const override = await app.evaluateHandle(() => {
    const local = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.origin === 'https://api.github.com' && url.pathname === '/repos/acme/demo/pulls') {
        calls++;
        if (calls === 1) return new Response('', { status: 429, headers: { 'Retry-After': '120' } });
      }
      return local(input, options);
    };
    return { calls: () => calls, restore() { globalThis.fetch = local; } };
  });

  try {
    const base = Date.parse('2026-12-13T10:00:00Z');
    await page.clock.install({ time: base });
    await button(page, '定期実行').click();

    const preview = button(page, 'PR 一覧を取得');
    const alert = page.getByRole('alert');
    const hourPrefix = (ms: number) => page.evaluate(value => {
      const text = new Date(value).toLocaleString('ja-JP');
      return text.slice(0, text.indexOf(':') + 1);
    }, ms);

    await page.getByLabel('リポジトリ').fill('acme/demo');
    await preview.click();
    await expect(preview).toBeDisabled();
    await expect(alert).toContainText('GitHub の利用制限により待機中です');
    await expect(alert).toContainText(/再取得の目安：.*\d+:\d+:\d+/);
    const initialPrefix = await hourPrefix(base + 120_000);
    await expect(alert).toContainText(initialPrefix);

    // Jump wall clock +8 hours forward: focus must NOT clear cooldown early or show the stale past time.
    const forward = base + 8 * 60 * 60_000;
    await page.clock.setSystemTime(forward);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(preview).toBeDisabled();
    const forwardPrefix = await hourPrefix(forward + 120_000);
    await expect(alert).toContainText(forwardPrefix);
    await expect(alert).not.toContainText(initialPrefix);

    // Jump wall clock -24 hours backward: periodic sync updates display without waiting 24 hours.
    const backward = base - 24 * 60 * 60_000;
    await page.clock.setSystemTime(backward);
    await page.clock.fastForward(1_000);
    await expect(preview).toBeDisabled();
    const backwardPrefix = await hourPrefix(backward + 120_000);
    await expect(alert).toContainText(backwardPrefix);
    await expect(alert).not.toContainText(forwardPrefix);

    // Still disabled before 120s elapsed, then recovers on monotonic schedule despite backward wall clock.
    await page.clock.fastForward(110_000);
    await expect(preview).toBeDisabled();
    await page.clock.fastForward(12_000);
    await expect(preview).toBeEnabled();
    await expect(alert).toHaveCount(0);
    expect(await override.evaluate(o => o.calls())).toBe(1);
    expect(await native.evaluate(state => state.github)).toEqual([]);
    expect(await native.evaluate(state => state.unexpected)).toBe(0);
  } finally {
    await override.evaluate(o => o.restore());
  }
});
