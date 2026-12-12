import { expect } from '@playwright/test';
import { addBot, answers, approve, button, message, newThread, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

test('a synthetic resume burst preserves the parent draft and pending child approval with one SSE reconnect',
  async ({ app, page }) => {
    const native = await services(app);
    await importKey(page, native, 'openai');
    await importKey(page, native, 'github');
    // Count every dialog entry, including a duplicate that the mock would reject as overlapping.
    const prompts = await app.evaluateHandle(({ dialog }) => {
      const calls: string[] = [];
      dialog.showMessageBox = new Proxy(dialog.showMessageBox, {
        apply(target, receiver, args) {
          const options: Electron.MessageBoxOptions = args.at(-1);
          calls.push(options.detail?.split('\n').at(-1) ?? '');
          return Reflect.apply(target, receiver, args);
        },
      });
      return calls;
    });
    await addBot(page, 'Child', 'openai');
    await addBot(page, 'Parent', 'openai');
    const threadId = await newThread(page);
    const snapshot = () => page.evaluate(id => window.turnstone!.getThread({ threadId: id }), threadId);
    const created = await snapshot();
    const draft = '未送信の親の下書き';
    await message(page).fill(draft);
    await button(page, '定期実行').click();
    await page.getByLabel('リポジトリ').fill('acme/demo');
    await page.getByLabel('委任先').selectOption({ label: 'Child' });
    await button(page, '監視を設定').click();
    await approve(page);
    await button(page, 'チャット').click();
    const tree = page.getByRole('complementary');
    await expect(tree.getByText('waiting_for_child')).toBeVisible();
    await expect(tree.getByText('running')).toBeVisible();
    const pending = await snapshot();
    expect(pending.delegations).toHaveLength(1);
    const { parentRunId, childRunId } = pending.delegations[0]!;
    const child = '実行 ' + childRunId + ' · 試行 1';
    const parent = '実行 ' + parentRunId + ' · 試行 2';
    await expect.poll(() => native.evaluate(state => state.prompt)).toContain(child);
    await expect(message(page)).toHaveValue(draft);

    const observe = () => app.evaluate(() => (globalThis as typeof globalThis & {
      observed: { pids: number[]; subscriptions: { thread: string; cursor: string }[] };
    }).observed);
    const initial = await observe();
    expect(initial.pids).toHaveLength(1);
    expect(initial.subscriptions).toEqual([{ thread: threadId, cursor: String(created.cursor) }]);
    expect(pending.cursor).toBeGreaterThan(created.cursor);
    const reconnected = {
      pids: initial.pids,
      subscriptions: [...initial.subscriptions, { thread: threadId, cursor: String(pending.cursor) }],
    };
    const status = page.getByRole('navigation').getByRole('status');
    await expect(status).toHaveText('接続済み');
    // Observe even short-lived transitions without sampling on a timer.
    const transitions = await status.evaluateHandle(node => {
      const changes: { status: string | null; draft: string | undefined }[] = [];
      const observer = new MutationObserver(() => {
        const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="メッセージ"]');
        changes.push({ status: node.textContent, draft: composer?.value });
        if (node.textContent === '接続済み') observer.disconnect();
      });
      observer.observe(node, { subtree: true, childList: true, characterData: true });
      return changes;
    });
    // Exercise the real Main listener, not OS suspend or elapsed sleep time.
    await app.evaluate(({ powerMonitor }) => {
      for (let i = 0; i < 10; i++) powerMonitor.emit('resume');
    });
    await expect.poll(() => transitions.jsonValue()).toEqual([
      { status: '再接続中', draft }, { status: '接続済み', draft },
    ]);
    expect(await observe()).toEqual(reconnected);
    await expect(message(page)).toHaveValue(draft);
    await expect(answers(page)).toHaveCount(0);
    expect(await snapshot()).toEqual(pending);
    expect(await prompts.jsonValue()).toEqual([child]);
    expect(await native.evaluate(state => state.inputs)).toEqual([]);

    await decide(native, child, true);
    await expect.poll(() => native.evaluate(state => state.prompt)).toContain(parent);
    await expect(tree.getByText('completed')).toHaveCount(1);
    await expect(answers(page)).toHaveCount(0);
    expect(await native.evaluate(state => state.inputs.length)).toBe(1);
    await decide(native, parent, true);
    await expect(tree.getByText('completed')).toHaveCount(2);
    await expect(answers(page)).toHaveText(['Answer 2']);
    await expect(message(page)).toHaveValue(draft);
    const final = await snapshot();
    expect(final.delegations).toMatchObject([{ parentRunId, childRunId, resolvedAt: expect.any(Number) }]);
    expect(final.runs).toMatchObject([
      { id: parentRunId, attempt: 2, status: 'succeeded' },
      { id: childRunId, attempt: 1, status: 'succeeded' },
    ]);
    expect(final.messages).toEqual([...pending.messages, expect.objectContaining({
      role: 'assistant', runId: parentRunId, content: 'Answer 2',
    })]);
    expect(await prompts.jsonValue()).toEqual([child, parent]);
    const inputs = await native.evaluate(state => state.inputs);
    expect(inputs).toHaveLength(2);
    expect(JSON.stringify(inputs)).not.toContain(draft);
    expect(inputs[1]!.at(-1)?.content).toContain('Answer 1');
    expect(await native.evaluate(state => state.unexpected)).toBe(0);
    expect(await observe()).toEqual(reconnected);
  });
