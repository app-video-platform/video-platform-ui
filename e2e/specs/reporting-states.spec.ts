import type { APIRequestContext, Page, Response } from '@playwright/test';
import { accounts, browserLogin, expect, login, test } from '../fixtures';
import { reportingCreator, seedCustomerHistory } from '../reporting-fixtures';

const orders = '/api/creator/orders';
const summary = '/api/creator/sales/summary';
const customers = '/api/creator/customers';
const analytics = '/api/creator/analytics/overview';
const reporting = { tag: '@B7-fake-pending' };
const controlled = { tag: ['@B7-fake-pending', '@controlled'] };
const received = (page: Page, path: string, params: Record<string, string> = {}) =>
  page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === path && Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
  });
async function read(response: Response) {
  expect(response.status()).toBe(200);
  return response.json();
}

test.describe('Reporting states with real Customer history', () => {
  let history: Awaited<ReturnType<typeof seedCustomerHistory>>;
  const contexts: APIRequestContext[] = [];
  test.beforeAll(async ({ playwright, baseURL }) => {
    history = await seedCustomerHistory(async (email) => {
      const request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
      contexts.push(request);
      if (email) await login(request, email);
      return request;
    });
  });
  test.afterAll(async () => { await Promise.all(contexts.map((request) => request.dispose())); });

  test('SALES-007 real-empty-search-miss-and-filter-miss-have-distinct-clear-controls', reporting, async ({ page, session }) => {
    const empty = await reportingCreator(await session(), await session(accounts.admin), 'empty-sales');
    await browserLogin(page, empty.email);
    const zero = received(page, orders);
    await page.goto('/app/sales');
    expect(await read(await zero)).toMatchObject({ totalElements: 0, content: [] });
    await expect(page.getByRole('heading', { name: 'No sales yet', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Sales controls' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'View products', exact: true })).toHaveAttribute('href', '/app/products');

    await browserLogin(page, history.owner.email);
    const populated = received(page, orders);
    await page.goto('/app/sales');
    expect((await read(await populated)).totalElements).toBe(3);
    const search = page.getByLabel('Search customer, email, or order ID');
    const miss = received(page, orders, { search: 'no-such-order' });
    await search.fill('no-such-order');
    expect((await read(await miss)).totalElements).toBe(0);
    await expect(page.getByRole('heading', { name: 'No orders match "no-such-order".', exact: true })).toBeVisible();
    const cleared = received(page, orders, { page: '0' });
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    expect((await read(await cleared)).totalElements).toBe(3);
    await expect(search).toHaveValue('');
    const filtered = received(page, orders, { status: 'pending' });
    await page.getByLabel('Filter orders by status').selectOption('pending');
    expect((await read(await filtered)).totalElements).toBe(0);
    await expect(page.getByRole('heading', { name: 'No orders match these filters.', exact: true })).toBeVisible();
    const reset = received(page, orders, { page: '0' });
    await page.locator('.sales-state').getByRole('button', { name: 'Clear filters', exact: true }).click();
    expect((await read(await reset)).totalElements).toBe(3);
    await expect(page.getByLabel('Filter orders by status')).toHaveValue('all');
    await expect(page.locator('.sales-ledger-row')).toHaveCount(3);
  });

  for (const [label, failedPath] of [['summary', summary], ['ledger', orders]] as const) {
    const recovery = failedPath === orders ? 'reload' : 'period-change';
    test('SALES-008 ' + label + '-outage-loading-and-' + recovery + '-recover-real-history', controlled, async ({ page }) => {
      await browserLogin(page, history.owner.email);
      let release = () => {};
      const hold = new Promise<void>((resolve) => { release = resolve; });
      for (const path of [orders, summary]) {
        await page.route((url) => url.pathname === path, async (route) => {
          await hold;
          if (path === failedPath) await route.fulfill({ status: 503, json: { message: 'Synthetic reporting outage' } });
          else await route.continue();
        }, { times: 1 });
      }
      const failed = received(page, failedPath);
      const initialOther = received(page, failedPath === orders ? summary : orders);
      try {
        await page.goto('/app/sales');
        await expect(page.getByRole('heading', { name: 'Loading sales', exact: true })).toBeVisible();
        await expect(page.locator('.sales-ledger-row')).toHaveCount(0);
      } finally { release(); }
      expect((await failed).status()).toBe(503);
      expect((await initialOther).status()).toBe(200);
      await expect(page.getByRole('heading', { name: 'Sales data is not available yet', exact: true })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Orders ledger' })).toHaveCount(0);
      const period = failedPath === orders ? '30d' : '7d';
      const recoveredOrders = received(page, orders, { period });
      const recoveredSummary = received(page, summary, { period });
      if (failedPath === orders) await page.reload();
      else await page.getByLabel('Select sales date range').selectOption(period);
      await test.step('Recovered Sales ledger returns real history', async () => {
        expect((await read(await recoveredOrders)).totalElements).toBe(3);
      });
      await test.step('Recovered Sales summary returns real retained revenue', async () => {
        expect((await read(await recoveredSummary)).metrics.slice(0, 2)).toMatchObject([{ value: 'EUR 12.30' }, { value: '1' }]);
      });
      await expect(page.locator('.sales-ledger-row')).toHaveCount(3);
      await expect(page.getByRole('heading', { name: 'Sales data is not available yet', exact: true })).toHaveCount(0);
    });
  }

  test('CUSTOM-004 real-empty-relationships-search-and-filter-miss-clear-to-saved-data', reporting, async ({ page, session }) => {
    const empty = await reportingCreator(await session(), await session(accounts.admin), 'empty-customers');
    await browserLogin(page, empty.email);
    const zero = received(page, customers);
    await page.goto('/app/customers');
    expect(await read(await zero)).toMatchObject({ totalElements: 0, content: [] });
    await expect(page.getByRole('heading', { name: 'No customers yet', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Customer controls' })).toHaveCount(0);
    await browserLogin(page, history.owner.email);
    const populated = received(page, customers);
    await page.goto('/app/customers');
    expect((await read(await populated)).totalElements).toBe(1);
    const miss = received(page, customers, { search: 'no-such-customer' });
    await page.getByLabel('Search by name or email').fill('no-such-customer');
    expect((await read(await miss)).totalElements).toBe(0);
    await expect(page.getByRole('heading', { name: 'No customers match "no-such-customer".', exact: true })).toBeVisible();
    const cleared = received(page, customers, { page: '0' });
    await page.locator('.customers-state').getByRole('button', { name: 'Clear search', exact: true }).click();
    expect((await read(await cleared)).totalElements).toBe(1);
    await expect(page.getByLabel('Search by name or email')).toHaveValue('');
    const filtered = received(page, customers, { status: 'active-member' });
    await page.getByLabel('Filter by relationship status').selectOption('active-member');
    expect((await read(await filtered)).totalElements).toBe(0);
    await expect(page.getByRole('heading', { name: 'No customers match these filters.', exact: true })).toBeVisible();
    const reset = received(page, customers, { page: '0' });
    await page.locator('.customers-state').getByRole('button', { name: 'Clear filters', exact: true }).click();
    expect((await read(await reset)).totalElements).toBe(1);
    await expect(page.getByLabel('Filter by relationship status')).toHaveValue('all');
    await expect(page.locator('a[href="/app/customers/' + history.buyer.id + '"]')).toContainText(history.buyer.email);
  });

  test('CUSTOM-004 delayed-list-outage-and-reload-return-real-relationships', controlled, async ({ page }) => {
    await browserLogin(page, history.owner.email);
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => url.pathname === customers, async (route) => {
      await hold;
      await route.fulfill({ status: 503, json: { message: 'Synthetic Customer outage' } });
    }, { times: 1 });
    const failed = received(page, customers);
    try {
      await page.goto('/app/customers');
      await expect(page.getByRole('heading', { name: 'Loading customers', exact: true })).toBeVisible();
      await expect(page.locator('.customers-management-row')).toHaveCount(0);
    } finally { release(); }
    expect((await failed).status()).toBe(503);
    await expect(page.getByRole('heading', { name: 'Customer data is not available yet', exact: true })).toBeVisible();
    const recovered = received(page, customers);
    await page.reload();
    expect((await read(await recovered)).totalElements).toBe(1);
    await expect(page.getByRole('region', { name: 'Customers', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Customer data is not available yet', exact: true })).toHaveCount(0);
  });
});

test('ANALYTICS-007 delayed-zero-history-period-outage-and-real-recovery', controlled, async ({ page, session }) => {
  const owner = await reportingCreator(await session(), await session(accounts.admin), 'zero-analytics');
  await browserLogin(page, owner.email);
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === analytics, async (route) => { await hold; await route.continue(); }, { times: 1 });
  const initial = received(page, analytics, { period: '30d' });
  try {
    await page.goto('/app/analytics');
    await expect(page.getByRole('heading', { name: 'Loading analytics', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Business metrics' })).toHaveCount(0);
  } finally { release(); }
  for (const period of ['30d', '90d']) {
    const response = period === '30d' ? initial : received(page, analytics, { period });
    if (period !== '30d') await page.getByLabel('Select analytics date range').selectOption(period);
    const data = await read(await response);
    expect(data.metrics).toMatchObject([{ id: 'revenue', value: 'EUR 0' }, { id: 'orders', value: '0' }, { id: 'customers', value: '0' }]);
    expect(data.performance.series.length).toBe(period === '30d' ? 30 : 13);
    for (const bucket of data.performance.series) expect(bucket).toMatchObject({ revenue: 0, orders: 0, customers: 0, refunds: 0, failedPayments: 0 });
    expect(data.products).toEqual([]);
    expect(data.memberships).toEqual({ summary: null, series: [] });
    await expect(page.getByText('No product performance data yet', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Business metrics' }).getByRole('article')).toHaveCount(3);
  }
  await page.route((url) => url.pathname === analytics, (route) => route.fulfill({ status: 503, json: { message: 'Synthetic Analytics outage' } }), { times: 1 });
  const failed = received(page, analytics, { period: '7d' });
  await page.getByLabel('Select analytics date range').selectOption('7d');
  expect((await failed).status()).toBe(503);
  await expect(page.getByRole('heading', { name: 'Analytics data is not available yet', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Business metrics' })).toHaveCount(0);
  const recovered = received(page, analytics, { period: '30d' });
  await page.getByLabel('Select analytics date range').selectOption('30d');
  expect((await read(await recovered)).metrics[0].value).toBe('EUR 0');
  await expect(page.getByText('No product performance data yet', { exact: true })).toBeVisible();
});
