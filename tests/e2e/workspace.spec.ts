import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { addBot, answers, button, message, newThread, send, test } from './desktop.js';

test('drafts follow their own thread across thread, bot and page switches', async ({ page }) => {
  await addBot(page, 'Writer');
  const first = await newThread(page);
  await message(page).fill('first draft');
  const second = await newThread(page);
  expect(second).not.toBe(first);
  await message(page).fill('second draft');
  const selector = page.getByLabel('スレッド', { exact: true });
  await selector.selectOption(first);
  await expect(message(page)).toHaveValue('first draft');
  await addBot(page, 'Reviewer');
  await newThread(page);
  await message(page).fill('review draft');
  await button(page, 'Writer').click();
  await expect(selector).toHaveValue(first);
  await expect(message(page)).toHaveValue('first draft');
  await selector.selectOption(second);
  await expect(message(page)).toHaveValue('second draft');
  await button(page, 'Brain').click();
  await button(page, 'チャット').click();
  await expect(message(page)).toHaveValue('second draft');
  await send(page, 'send only this');
  await expect(answers(page)).toHaveText(['send only this']);
  await button(page, 'Reviewer').click();
  await expect(message(page)).toHaveValue('review draft');
  await expect(page.getByRole('article')).toHaveCount(0);
  await button(page, 'Writer').click();
  await expect(message(page)).toHaveValue('');
  await selector.selectOption(first);
  await expect(message(page)).toHaveValue('first draft');
});

test('shared and per-bot Brain persist independently and preserve both sides of a conflict', async ({ page, profile }) => {
  await addBot(page, 'Writer');
  await button(page, 'Brain').click();
  const entry = page.getByRole('textbox', { name: '記憶 1' });
  const save = button(page, '変更を保存');
  const shared = button(page, '共有 Brain');
  const personal = button(page, 'Writer の記憶');
  const scopes = [
    { tab: shared, text: 'Shared note', file: 'shared.md' },
    { tab: personal, text: 'Private note', file: 'bots/' + await page.evaluate(async () =>
      (await window.turnstone!.listBots({}))[0]!.id) + '.md' },
  ];

  for (const { tab, text, file } of scopes) {
    await tab.click();
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('brain/' + file, { exact: true })).toBeVisible();
    await button(page, '項目を追加').click();
    await entry.fill(text);
    await save.click();
    await expect(save).toBeDisabled();
    await entry.fill(text + ' edited');
    await save.click();
    await expect(save).toBeDisabled();
    expect(await readFile(join(profile, 'runtime/brain', file), 'utf8')).toContain(text + ' edited');
  }

  await page.reload();
  await button(page, 'Writer').click();
  await button(page, 'Brain').click();
  for (const { tab, text, file } of scopes) {
    await tab.click();
    await expect(entry).toHaveValue(text + ' edited');
    // The editor submits a stale Brain proposal after a human edits the Markdown externally.
    await entry.fill('Proposal: ' + text);
    const path = join(profile, 'runtime/brain', file);
    const before = await readFile(path, 'utf8');
    await writeFile(path, before.replace(text + ' edited', 'Human: ' + text));
    await save.click();
    const banner = page.getByRole('alert');
    await expect(banner).toContainText('別の編集と競合しました');
    await expect(banner).toContainText('同時編集');
    await expect(banner.locator('pre')).toHaveText('Proposal: ' + text);
    await expect(entry).toHaveValue('Human: ' + text);
    await button(page, '再読込').click();
    await expect(button(page, '再読込')).toBeEnabled();
    await expect(entry).toHaveValue('Human: ' + text);
    expect(await readFile(path, 'utf8')).toContain('Human: ' + text);
  }

  await page.reload();
  await addBot(page, 'Reader');
  await button(page, 'Brain').click();
  await expect(entry).toHaveValue('Human: Shared note');
  await button(page, 'Reader の記憶').click();
  await expect(page.getByText(/まだ記憶がありません/).filter({ visible: true })).toBeVisible();
  await expect(entry).toHaveCount(0);
});
