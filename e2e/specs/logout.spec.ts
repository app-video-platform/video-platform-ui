import type { Page } from '@playwright/test';
import { accounts, browserLogin, browserLogout, csrfHeaders, expect, profile, profilePath, test } from '../fixtures';

const logoutPath = '/api/auth/logout';
const refreshPath = '/api/auth/refresh';
const authenticationCookies = ['JWT_TOKEN', 'REFRESH_TOKEN'];
const b1 = { tag: '@B1' };

async function accountMenu(page: Page) {
  await page.locator('button.user-profile-button').filter({ visible: true }).click();
  return page.getByRole('button', { name: 'Logout', exact: true });
}

for (const [role, email] of [
  ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin],
] as const) {
  test('AUTH-013 ' + role + '-logout-clears-session-and-protects-routes', b1, async ({ page }) => {
    const identity = await browserLogin(page, email);
    expect(identity.roles).toEqual([role.toUpperCase()]);
    await browserLogout(page);
    const cookies = await page.context().cookies();
    expect(cookies.some(({ name }) => authenticationCookies.includes(name))).toBe(false);
    await page.goto('/app');
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    await page.reload();
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    expect((await page.request.get(profilePath)).status()).toBe(401);
  });
}

test('AUTH-014 retained-refresh-rotates-after-cookie-logout', { tag: ['@B1', '@http'] },
  async ({ session, playwright, baseURL }) => {
    const original = await session(accounts.buyer);
    const identity = await profile(original);
    const saved = await original.storageState();
    const retained = { ...saved, cookies: saved.cookies.filter(({ name }) => name === 'REFRESH_TOKEN') };
    expect(retained.cookies).toHaveLength(1);
    const replay = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true, storageState: retained });
    const old = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true, storageState: retained });
    try {
      const response = await original.post(logoutPath, { headers: await csrfHeaders(original) });
      expect(response.status()).toBe(200);
      expect((await original.get(profilePath)).status()).toBe(401);
      expect((await replay.get(profilePath)).status()).toBe(401);
      expect((await replay.post(refreshPath)).status()).toBe(200);
      expect((await profile(replay)).id).toBe(identity.id);
      expect((await old.post(refreshPath)).status()).toBe(401);
      expect((await old.get(profilePath)).status()).toBe(401);
    } finally {
      await Promise.all([replay.dispose(), old.dispose()]);
    }
  });

test('AUTH-014 transport-failure-clears-ui-until-server-session-reloads',
  { tag: ['@B1', '@controlled'] }, async ({ page, baseURL }) => {
    const identity = await browserLogin(page, accounts.buyer);
    await page.goto('/app/explore');
    const action = await accountMenu(page);
    const target = new URL(logoutPath, baseURL);
    await page.route(target.href, (route) => route.abort('failed'));
    const rejected = page.waitForEvent('requestfailed', (request) =>
      request.url() === target.href && request.method() === 'POST');
    await action.click();
    await rejected;
    await expect(page.locator('button.user-profile-button')).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/app/explore');
    await page.unroute(target.href);
    await page.reload();
    await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
    expect((await profile(page.request)).id).toBe(identity.id);
  });
