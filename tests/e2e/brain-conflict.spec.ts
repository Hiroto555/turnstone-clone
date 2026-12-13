import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { addBot, button, test } from './desktop.js';

test('preserves competing text across safe refresh and unrelated saves until explicit copy and resolution', async ({
  page, profile,
}) => {
  await addBot(page, 'Writer');
  await button(page, 'Brain').click();
  const save = button(page, '変更を保存');
  const reload = button(page, '再読込');
  const first = page.getByRole('textbox', { name: '記憶 1' });
  const second = page.getByRole('textbox', { name: '記憶 2' });
  const third = page.getByRole('textbox', { name: '記憶 3' });
  const fourth = page.getByRole('textbox', { name: '記憶 4' });

  await button(page, '項目を追加').click();
  await first.fill('Original A');
  await button(page, '項目を追加').click();
  await second.fill('Original B');
  await save.click();
  await expect(save).toBeDisabled();

  const readShared = () => page.evaluate(() => window.turnstone!.readBrain({ kind: 'shared' }));
  const seeded = await readShared();
  const idA = seeded.entries[0]!.id;
  const idB = seeded.entries[1]!.id;
  const path = join(profile, 'runtime/brain/shared.md');

  await first.fill('Competing proposal A');
  await second.fill('Safe unsaved edit B');
  await expect(reload).toBeEnabled();

  const before = await readFile(path, 'utf8');
  await writeFile(
    path,
    before.replace('Original A', 'External concurrent A') + '<!-- entry:external-c -->\nExternal added C\n',
  );
  await reload.click();

  const banner = page.getByRole('alert');
  await expect(banner).toContainText('別の編集と競合しました');
  await expect(banner.locator('b')).toHaveAttribute('title', idA);
  await expect(banner.locator('b')).toContainText('同時編集');
  await expect(banner.locator('pre')).toHaveText('Competing proposal A');
  await expect(first).toHaveValue('External concurrent A');
  await expect(second).toHaveValue('Safe unsaved edit B');
  await expect(third).toHaveValue('External added C');
  await expect(reload).toBeEnabled();

  await save.click();
  await expect(save).toBeDisabled();
  expect((await readShared()).entries).toEqual([
    { id: idA, markdown: 'External concurrent A' },
    { id: idB, markdown: 'Safe unsaved edit B' },
    { id: 'external-c', markdown: 'External added C' },
  ]);
  await expect(banner.locator('pre')).toHaveText('Competing proposal A');
  await expect(page.locator('[data-dirty=true]')).toHaveCount(1);

  const revLabel = page.getByText(/^rev\. \d+$/).filter({ visible: true });
  const revBefore = await revLabel.textContent();
  const diskMid = await readFile(path, 'utf8');
  await writeFile(path, diskMid.replace('External added C', 'External updated C'));
  await reload.click();
  await expect(third).toHaveValue('External updated C');
  await expect(revLabel).not.toHaveText(revBefore!);
  await expect(banner.locator('pre')).toHaveText('Competing proposal A');

  await button(page, '下書きに複製').click();
  await expect(first).toHaveValue('External concurrent A');
  await expect(fourth).toHaveValue('Competing proposal A');
  await expect(banner.locator('pre')).toHaveText('Competing proposal A');

  await button(page, '解決済みにする').click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('[data-dirty=true]')).toHaveCount(1);

  await save.click();
  await expect(save).toBeDisabled();
  await expect(page.locator('[data-dirty=true]')).toHaveCount(0);

  const final = await readShared();
  expect(final.entries).toHaveLength(4);
  expect(final.entries.slice(0, 3)).toEqual([
    { id: idA, markdown: 'External concurrent A' },
    { id: idB, markdown: 'Safe unsaved edit B' },
    { id: 'external-c', markdown: 'External updated C' },
  ]);
  expect(final.entries[3]!.markdown).toBe('Competing proposal A');
  expect(final.entries[3]!.id).not.toBe(idA);
  expect(final.tombstones).toEqual([]);

  await button(page, 'チャット').click();
  await expect(button(page, 'チャット')).toHaveAttribute('aria-current', 'page');
});

test('moves a deleted-entry proposal into a fresh draft ID without resurrecting tombstoned IDs', async ({
  page, profile,
}) => {
  await addBot(page, 'Writer');
  const botId = await page.evaluate(async () => (await window.turnstone!.listBots({}))[0]!.id);
  await button(page, 'Brain').click();
  await button(page, 'Writer の記憶').click();
  await expect(button(page, 'Writer の記憶')).toHaveAttribute('aria-pressed', 'true');

  const save = button(page, '変更を保存');
  const reload = button(page, '再読込');
  const first = page.getByRole('textbox', { name: '記憶 1' });
  const second = page.getByRole('textbox', { name: '記憶 2' });

  await button(page, '項目を追加').click();
  await first.fill('Retire me');
  await button(page, '項目を追加').click();
  await second.fill('Keep peer');
  await save.click();
  await expect(save).toBeDisabled();

  const readBot = () => page.evaluate(id => window.turnstone!.readBrain({ kind: 'bot', botId: id }), botId);
  const seeded = await readBot();
  const deletedId = seeded.entries[0]!.id;
  const keptId = seeded.entries[1]!.id;
  const path = join(profile, 'runtime/brain/bots', botId + '.md');

  await first.fill('Proposal for deleted item');
  const before = await readFile(path, 'utf8');
  const removedBlock = '<!-- entry:' + deletedId + ' -->\nRetire me\n';
  expect(before).toContain(removedBlock);
  await writeFile(path, before.replace(removedBlock, ''));
  await save.click();

  const banner = page.getByRole('alert');
  await expect(banner).toContainText('別の編集と競合しました');
  await expect(banner.locator('b')).toHaveAttribute('title', deletedId);
  await expect(banner.locator('b')).toContainText('削除済み');
  await expect(banner.locator('pre')).toHaveText('Proposal for deleted item');
  await expect(first).toHaveValue('Keep peer');
  await expect(second).toHaveCount(0);
  await expect(page.locator('[data-entry-id="' + deletedId + '"]')).toHaveCount(0);

  await button(page, '下書きへ移動').click();
  await expect(banner).toHaveCount(0);
  await expect(first).toHaveValue('Keep peer');
  await expect(second).toHaveValue('Proposal for deleted item');
  await expect(page.locator('[data-entry-id="' + deletedId + '"]')).toHaveCount(0);

  const afterDelete = await readFile(path, 'utf8');
  await writeFile(path, afterDelete.replace('Keep peer', 'Keep peer externally updated'));
  await reload.click();
  await expect(first).toHaveValue('Keep peer externally updated');
  await expect(second).toHaveValue('Proposal for deleted item');
  await expect(banner).toHaveCount(0);
  await expect(reload).toBeEnabled();

  await save.click();
  await expect(save).toBeDisabled();

  const saved = await readBot();
  expect(saved.tombstones.map(item => item.id)).toEqual([deletedId]);
  expect(saved.entries).toHaveLength(2);
  expect(saved.entries[0]).toEqual({ id: keptId, markdown: 'Keep peer externally updated' });
  expect(saved.entries[1]!.markdown).toBe('Proposal for deleted item');
  expect(saved.entries[1]!.id).not.toBe(deletedId);
  expect(saved.entries[1]!.id).not.toBe(keptId);

  const raw = await readFile(path, 'utf8');
  expect(raw).not.toContain('<!-- entry:' + deletedId + ' -->');
  expect(raw).toContain('<!-- entry:' + saved.entries[1]!.id + ' -->\nProposal for deleted item\n');

  const card = page.locator('[data-entry-id="' + keptId + '"]');
  await card.getByRole('button', { name: '削除', exact: true }).click();
  await writeFile(path, raw.replace('Keep peer externally updated', 'Keep peer concurrent v2'));
  await save.click();

  await expect(banner.locator('b')).toHaveAttribute('title', keptId);
  await expect(banner.locator('b')).toContainText('同時編集');
  await expect(banner.locator('pre')).toHaveText('削除を提案');
  await expect(banner.getByRole('button')).toHaveText(['解決済みにする']);
  await expect(first).toHaveValue('Keep peer concurrent v2');
  await button(page, '解決済みにする').click();
  await expect(banner).toHaveCount(0);

  await page.reload();
  await button(page, 'Writer').click();
  await button(page, 'Brain').click();
  await button(page, 'Writer の記憶').click();
  await expect(first).toHaveValue('Keep peer concurrent v2');
  await expect(second).toHaveValue('Proposal for deleted item');
  await expect(page.getByRole('alert')).toHaveCount(0);
});
