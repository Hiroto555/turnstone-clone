import { expect, type Page } from '@playwright/test';
import { button, message, test } from './desktop.js';

async function noClipping(page: Page) {
  const overflow = await page.evaluate(() => {
    const selectors = 'main, nav, .workspace, header, .chat, .conversation, .composer, .toolbar, .tree, dialog[open], button';
    return Array.from(document.querySelectorAll(selectors))
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 2)
      .map(node => [node.tagName, node.className, node.scrollWidth - node.clientWidth]);
  });
  expect(overflow).toEqual([]);
}

test('small windows keep navigation, conversations and recipient selection usable', async ({ app, page }) => {
  const size = async (width: number, height: number) => {
    await app.evaluate(({ BrowserWindow }, [w, h]) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!);
    }, [width, height]);
    await page.waitForFunction(width => window.innerWidth === width, width);
  };
  await size(680, 540);
  await noClipping(page);
  await button(page, 'デモチームを作成').click();
  await expect(message(page)).toBeInViewport();
  const timeline = button(page, '実行ツリーの表示');
  await expect(timeline).toHaveAttribute('aria-expanded', 'false');
  await timeline.click();
  await expect(page.getByRole('complementary')).toBeInViewport();
  await expect(message(page)).toHaveCount(0);
  await timeline.click();
  await expect(message(page)).toBeInViewport();
  const menu = button(page, 'メニュー');
  await menu.click();
  await expect(button(page, 'チャット')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await message(page).fill('狭い画面での下書き');
  await button(page, '委任先を選択').click();
  const search = page.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  const review = page.getByRole('checkbox', { name: '操作性担当' });
  await expect(review).toBeFocused();
  await review.press('Space');
  await noClipping(page);
  await review.press('Control+Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(button(page, '委任先を選択')).toBeFocused();
  await noClipping(page);
  await size(960, 660);
  await expect(page.getByRole('navigation')).toBeVisible();
  await expect(page.getByRole('complementary')).toBeInViewport();
  await expect(message(page)).toHaveValue('狭い画面での下書き');
  await expect(button(page, '依頼を確認')).toBeInViewport();
  await expect(page.getByText('操作性担当 に委任', { exact: true })).toBeVisible();
  await noClipping(page);
  await message(page).press('Control+Enter');
  await expect(page.getByRole('dialog')).toContainText('狭い画面での下書き');
  await button(page, 'キャンセル').click();
  await expect(message(page)).toHaveValue('狭い画面での下書き');
});
