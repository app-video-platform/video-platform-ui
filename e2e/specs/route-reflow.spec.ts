import type { Locator, Page } from '@playwright/test';
import { accounts, browserLogin, expect, openProductFromSearch, profile, publish, readyCourse, test } from '../fixtures';
import { withNativeZoom } from '../native-zoom';

async function reachWithinViewport(control: Locator) {
  await expect(control).toBeVisible();
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport({ ratio: 0.85 });
}

async function verifyResponsiveControls(page: Page, role: string, signedIn: boolean, title: string, creatorId: string) {
  await page.goto('/');
  await reachWithinViewport(page.getByRole('button', { name: 'See how it works', exact: true }));

  if (!signedIn) {
    await page.goto('/auth/login');
    await reachWithinViewport(page.getByRole('textbox', { name: 'Email' }));
    await reachWithinViewport(page.getByRole('button', { name: 'Sign in', exact: true }));
  }

  await openProductFromSearch(page, title, !signedIn);
  const primary = role === 'admin' ? 'Edit product' : 'Enroll for free';
  await reachWithinViewport(page.locator('.product-landing').getByRole('button', { name: primary, exact: true }));

  const marketNav = page.locator('nav.top-navbar');
  const menu = marketNav.getByRole('button', { name: 'Menu', exact: true });
  if (await menu.isVisible()) await menu.press('Enter');
  const explore = marketNav.getByRole('link', { name: 'Explore', exact: true });
  await reachWithinViewport(explore);
  await explore.press('Enter');
  const card = page.locator('.product-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  await reachWithinViewport(card.getByRole('button', { name: 'View Product', exact: true }));

  await page.goto('/app/store/' + creatorId);
  const offer = page.getByRole('region', { name: 'Browse current offers' }).locator('article').filter({
    has: page.getByRole('heading', { name: title, exact: true }),
  });
  await reachWithinViewport(offer.getByRole('button', { name: 'View product', exact: true }));

  if (signedIn) {
    await page.goto('/app/cart');
    await reachWithinViewport(page.getByRole('heading', { name: 'Shopping Cart', exact: true }));
    await page.goto('/app/library/all-products');
    await reachWithinViewport(page.getByRole('heading', { name: 'My Library', exact: true }));
  }
}

for (const [role, email] of [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const) {
  test(`UX-015 ${role}-responsive-primary-controls-across-public-route-families`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const { id: creatorId } = await profile(owner);
    const title = 'Responsive public Course ' + role;
    await publish(owner, (await readyCourse(owner, title)).id);
    if (email) await browserLogin(page, email);

    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await test.step('Reach primary controls at ' + width + ' CSS pixels', async () => {
        await verifyResponsiveControls(page, role, Boolean(email), title, creatorId);
      });
    }
  });
  test(`UX-015 ${role}-primary-controls-and-navigation-at-native-200-percent-zoom`,
    { tag: '@B8' }, async ({ baseURL, session }, testInfo) => {
      const owner = await session(accounts.creator);
      const { id: creatorId } = await profile(owner);
      const title = 'Native zoom public Course ' + role;
      await publish(owner, (await readyCourse(owner, title)).id);
      await withNativeZoom(baseURL!, testInfo, async page => {
        if (email) await browserLogin(page, email);
        await verifyResponsiveControls(page, role, Boolean(email), title, creatorId);
        await page.goto('/');
        const primary = page.getByRole('button', { name: 'See how it works', exact: true });
        await reachWithinViewport(primary);
        await primary.press('Enter');
        await expect(page).toHaveURL(url => url.pathname === '/pricing');
      });
    });

}
