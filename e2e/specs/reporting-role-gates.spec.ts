import { accounts, browserLogin, expect, test } from '../fixtures';

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['admin', accounts.admin]] as const) {
  test('SALES-012 ' + role + '-browser-cannot-mount-creator-sales', { tag: '@B7' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    let protectedReads = 0;
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/creator/orders' || path === '/api/creator/sales/summary') protectedReads++;
    });
    await page.goto('/app/sales');
    if (email) {
      await expect(page).toHaveURL((url) => url.pathname === '/unauthorized');
      await expect(page.getByRole('heading', { name: '401 - Unauthorized', exact: true })).toBeVisible();
    } else {
      await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
      await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    }
    await expect(page.getByRole('region', { name: 'Orders ledger' })).toHaveCount(0);
    expect(protectedReads).toBe(0);
  });
}

for (const [role, email, heading] of [
  ['guest', undefined, undefined], ['user', accounts.buyer, 'Welcome back, dude!'], ['admin', accounts.admin, 'Admin'],
] as const) {
  test('ANALYTICS-013 ' + role + '-home-preserves-role-boundary', { tag: '@B7' }, async ({ page }) => {
    let dashboardReads = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/creator/dashboard/summary') dashboardReads++;
    });
    if (email) await browserLogin(page, email);
    await page.goto('/app');
    if (heading) {
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    } else {
      await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
      await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    }
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0);
    expect(dashboardReads).toBe(0);
  });
}
