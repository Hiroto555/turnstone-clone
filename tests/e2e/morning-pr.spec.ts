import { expect } from '@playwright/test';
import { addBot, answers, approve, button, newThread, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

test('a scheduled PR survives Core SIGKILL and the next automatic scan delivers no duplicate',
  async ({ app, page }) => {
    test.setTimeout(120_000);
    const native = await services(app);
    await importKey(page, native, 'github');
    await importKey(page, native, 'openai');
    await addBot(page, 'Reviewer', 'openai');
    await addBot(page, 'Reporter', 'openai');
    const threadId = await newThread(page);
    const snapshot = () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
    const routine = () => page.evaluate(async () => (await window.turnstone!.listRoutines({}))[0]);
    const cores = () => app.evaluate(() =>
      (globalThis as typeof globalThis & { observed: { pids: number[] } }).observed.pids);

    await button(page, '定期実行').click();
    await page.getByLabel('リポジトリ').fill('acme/demo');
    await page.getByLabel('委任先').selectOption({ label: 'Reviewer' });
    await page.getByLabel('間隔（分）').fill('1');
    await button(page, '監視を設定').click();
    await approve(page);
    await expect(page.getByText(/1 分ごと · 次回/)).toBeVisible();
    await button(page, 'チャット').click();
    await expect(page.getByText('waiting_for_child')).toBeVisible();
    await expect(page.getByText('running')).toBeVisible();
    await expect.poll(async () => (await routine())?.lastSuccessAt).toEqual(expect.any(Number));
    const first = (await routine())!;
    expect(first.nextRunAt).toBe(first.lastSuccessAt! + 60_000);

    const pending = await snapshot();
    expect(pending.delegations).toMatchObject([{ stepKey: 'review', resolvedAt: null }]);
    const { parentRunId, childRunId } = pending.delegations[0]!;
    const prompt = () => native.evaluate(state => state.prompt);
    await expect.poll(prompt).toContain(childRunId + ' · 試行 1');
    expect(await native.evaluate(state => state.inputs)).toEqual([]);
    await expect(answers(page)).toHaveCount(0);
    const initial = await cores();
    expect(initial).toHaveLength(1);
    process.kill(initial[0]!, 'SIGKILL');

    // Wait for the same child to reclaim its real lease, not a new delegation.
    await expect.poll(prompt, { timeout: 45_000 }).toContain(childRunId + ' · 試行 2');
    const restarted = await cores();
    expect(restarted).toHaveLength(2);
    expect(restarted[1]).not.toBe(initial[0]);
    expect((await snapshot()).delegations).toEqual(pending.delegations);
    await decide(native, childRunId, true);
    await expect.poll(prompt).toContain(parentRunId);
    await expect(answers(page)).toHaveCount(0);
    await decide(native, parentRunId, true);
    await expect(answers(page)).toHaveText(['Answer 2']);
    expect(await routine()).toEqual(first);
    const delivered = await snapshot();
    expect(delivered.runs).toMatchObject([
      { id: parentRunId, status: 'succeeded', result: 'Answer 2' },
      { id: childRunId, status: 'succeeded', result: 'Answer 1', attempt: 2 },
    ]);
    expect(delivered.delegations).toMatchObject([{ parentRunId, childRunId, resolvedAt: expect.any(Number) }]);
    expect(delivered.messages.filter(m => m.role === 'assistant'))
      .toMatchObject([{ runId: parentRunId, content: 'Answer 2' }]);

    // Wait for a successful scheduled scan, not just the start of the list request.
    await expect.poll(async () => (await routine())?.lastSuccessAt, { timeout: 65_000 })
      .toBeGreaterThanOrEqual(first.nextRunAt);
    expect(await routine()).toMatchObject({ id: first.id, threadId, enabled: true });
    expect(await snapshot()).toEqual(delivered);
    const calls = await native.evaluate(({ github, inputs, unexpected }) => ({ github, inputs, unexpected }));
    expect(calls.unexpected).toBe(0);
    expect(calls.github).toEqual([
      'GET /repos/acme/demo/pulls', 'GET /repos/acme/demo/pulls/42', 'GET /repos/acme/demo/pulls',
    ]);
    expect(calls.inputs).toHaveLength(2);
    expect(calls.inputs[0]!.at(-1)?.content).toContain('Restore SSE from cursor');
    expect(calls.inputs[1]!.at(-1)?.content).toContain('Answer 1');
    await expect(answers(page)).toHaveText(['Answer 2']);
    await button(page, '定期実行').click();
    await expect(page.getByRole('listitem').getByText('Answer 2')).toHaveCount(1);
  });
