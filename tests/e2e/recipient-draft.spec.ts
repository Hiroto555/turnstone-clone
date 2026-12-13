import { expect, type Page } from '@playwright/test';
import { addBot, answers, approve, button, message, newThread, test } from './desktop.js';

function picker(page: Page) {
  const dialog = page.getByRole('dialog', { name: '委任先を選択' });
  return {
    open: () => button(page, '委任先を選択').click(),
    search: dialog.getByRole('searchbox', { name: '委任先を検索' }),
    option: (name: string) => dialog.getByRole('checkbox', { name, exact: true }),
    apply: () => button(page, '選択を反映').click(),
    cancel: () => button(page, 'キャンセル').click(),
  };
}

test('drafts and recipients stay with each thread through navigation, cancellation and a separate demo',
  async ({ page }) => {
    for (const name of ['Desk A', 'Desk B', 'Desk C', 'Parent']) await addBot(page, name);
    const first = await newThread(page);
    const threads = page.getByLabel('スレッド', { exact: true });
    const clear = button(page, '委任先をすべて解除');
    const { open, search, option, apply, cancel } = picker(page);
    await message(page).fill('最初の下書き');
    await open();
    await search.fill('ＤＥＳＫ　ｃ');
    await expect(option('Desk A')).toHaveCount(0);
    await option('Desk C').check();
    await apply();
    await open();
    await expect(search).toHaveValue('');
    await expect(option('Desk C')).toBeChecked();
    await button(page, '選択をクリア').click();
    await option('Desk A').check();
    await cancel();
    await expect(page.getByText('Desk C に委任', { exact: true })).toBeVisible();

    const second = await newThread(page);
    await expect(clear).toHaveCount(0);
    await message(page).fill('二つ目の下書き');
    await open();
    await option('Desk B').check();
    await apply();
    await button(page, 'Brain').click();
    await button(page, 'チャット').click();
    await expect(message(page)).toHaveValue('二つ目の下書き');
    await expect(page.getByText('Desk B に委任', { exact: true })).toBeVisible();
    await threads.selectOption(first);
    await expect(message(page)).toHaveValue('最初の下書き');
    await expect(page.getByText('Desk C に委任', { exact: true })).toBeVisible();

    // The local demo uses its own two reviewers, without consuming the manual draft.
    await button(page, '並列委任デモ').click();
    await expect(page.getByRole('dialog')).toContainText('Desk A と Desk B');
    await expect(page.getByRole('dialog')).not.toContainText('Desk C');
    await approve(page);
    await expect(answers(page)).toHaveText([/レビュー結果[\s\S]*操作性：[\s\S]*復旧性：/]);
    await expect(message(page)).toHaveValue('最初の下書き');
    await expect(page.getByText('Desk C に委任', { exact: true })).toBeVisible();
    await clear.click();
    await expect(clear).toHaveCount(0);
    await expect(message(page)).toHaveValue('最初の下書き');
    await threads.selectOption(second);
    await expect(message(page)).toHaveValue('二つ目の下書き');
    await expect(page.getByText('Desk B に委任', { exact: true })).toBeVisible();
    await expect(answers(page)).toHaveCount(0);
  });

test('searching cannot bypass the eight-recipient limit or discard hidden selections', async ({ page }) => {
  const names = Array.from({ length: 9 }, (_, index) => 'Reviewer ' + (index + 1));
  await page.evaluate(async names => {
    for (const name of names) await window.turnstone!.createBot({
      name, instructions: '', provider: 'mock', model: 'mock',
    }, crypto.randomUUID());
  }, ['Parent', ...names]);
  await page.reload();
  await button(page, 'Parent').click();
  const threadId = await newThread(page);
  const { open, search, option, apply, cancel } = picker(page);
  await open();
  for (const name of names.slice(0, 8)) await option(name).check();
  await expect(option('Reviewer 9')).toBeDisabled();
  await search.fill('Reviewer 9');
  await expect(page.getByRole('checkbox')).toHaveCount(1);
  await expect(option('Reviewer 9')).toBeDisabled();
  await search.fill('Reviewer 2');
  await option('Reviewer 2').uncheck();
  await search.fill('Reviewer 9');
  await option('Reviewer 9').check();
  await apply();
  await open();
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(8);
  await expect(option('Reviewer 2')).toBeDisabled();
  await expect(option('Reviewer 9')).toBeChecked();
  await cancel();
  expect(await page.evaluate(async id => (await window.turnstone!.getThread({ threadId: id })).runs, threadId))
    .toEqual([]);
});
