import type { Locator, Page } from '@playwright/test';
import { accounts, browserLogin, expect, publish, readyCourse, test } from '../fixtures';

async function observeKeyboardFocus(page: Page, trigger: Locator, panel: Locator, firstAction: Locator) {
  await trigger.press('Enter');
  await expect(panel).toBeVisible();
  await expect(trigger).toBeFocused();
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    await page.keyboard.press(key);
    await expect(trigger).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(firstAction).toBeFocused();
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    await page.keyboard.press(key);
    await expect(firstAction).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page.locator('body')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toMatch(/^(A|BUTTON|INPUT)$/);
}

for (const [role, email, path] of [
  ['guest', undefined, '/app/explore'],
  ['user', accounts.buyer, '/app/library/all-products'],
  ['creator', accounts.creator, '/app/products'],
  ['admin', accounts.admin, '/app/admin/products'],
] as const) {
  test(`UX-006 ${role}-dropdown-availability-and-shared-keyboard-focus`, { tag: '@B8' }, async ({ page, session }) => {
    const title = `Dropdown keyboard ${role} Course`;
    if (role === 'creator') {
      const owner = await session(accounts.creator);
      await publish(owner, (await readyCourse(owner, title)).id);
    }
    if (email) await browserLogin(page, email);
    await page.goto(path);
    const navbar = page.locator('nav.top-navbar');
    const account = page.locator('button.user-profile-button').filter({ visible: true });
    const cart = navbar.getByRole('button', { name: 'Open shopping cart', exact: true });
    const wishlist = navbar.getByRole('button', { name: 'Open wishlist', exact: true });
    if (role === 'guest') {
      await expect(navbar.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
      await expect(account).toHaveCount(0);
    } else {
      const accountPanel = page.locator('.account-dropdown-panel');
      await test.step('Observe focus in the account dropdown', async () => {
        await expect(account).toHaveCount(1);
        await observeKeyboardFocus(page, account, accountPanel, accountPanel.getByRole('button').first());
      });
    }
    if (role === 'user') {
      const cartPanel = navbar.locator('.shopping-cart-dropdown-panel');
      const wishlistPanel = navbar.locator('.wishlist-dropdown-panel');
      await observeKeyboardFocus(page, cart, cartPanel, cartPanel.getByRole('button', { name: 'Go to checkout', exact: true }));
      await observeKeyboardFocus(page, wishlist, wishlistPanel, wishlistPanel.getByRole('button', { name: 'Go to wishlist', exact: true }));
    } else {
      await expect(cart).toHaveCount(0);
      await expect(wishlist).toHaveCount(0);
    }
    if (role === 'creator') {
      const overflow = page.getByRole('button', { name: `Open actions for ${title}`, exact: true });
      const panel = page.locator('.products-row-menu');
      await observeKeyboardFocus(page, overflow, panel, panel.getByRole('menuitem', { name: 'Preview', exact: true }));
      await expect(overflow).toHaveAttribute('aria-expanded', 'false');
    }
    await expect(page).toHaveURL(url => url.pathname === path);
  });
}
