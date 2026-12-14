import type { APIRequestContext, Page, Response } from '@playwright/test';
import { accounts, browserLogin, csrfHeaders, expect, login, test } from '../fixtures';
import { readDatabase, setReportingFreeGrantStatus, uuid } from '../postgres';
import { seedReportingHistory } from '../reporting-fixtures';

const salesSummary = '/api/creator/sales/summary';
const orders = '/api/creator/orders';
const customers = '/api/creator/customers';
const analytics = '/api/creator/analytics/overview';
const reporting = { tag: '@B7-fake-pending' };
const controlled = { tag: ['@B7-fake-pending', '@controlled'] };
const at = (page: Page, path: string, params: Record<string, string> = {}) =>
  page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === path && Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
  });
const read = async (response: Response) => {
  expect(response.status()).toBe(200);
  return response.json();
};
const salesPeriods = [
  ['30d', 'EUR 69.30', '5', 'EUR 7', '+73.3%'],
  ['today', 'EUR 12.30', '1', 'EUR 0', 'New this period'],
  ['7d', 'EUR 35.30', '3', 'EUR 7', '+3.8%'],
  ['90d', 'EUR 109.30', '6', 'EUR 7', '+118.6%'],
] as const;

test.describe('Creator reporting with persisted commerce history', () => {
  let history: Awaited<ReturnType<typeof seedReportingHistory>>;

  test.beforeAll(async ({ playwright, baseURL }) => {
    const contexts: APIRequestContext[] = [];
    try {
      history = await seedReportingHistory(async (email) => {
        const request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
        contexts.push(request);
        if (email) await login(request, email);
        return request;
      });
    } finally {
      await Promise.all(contexts.map((context) => context.dispose()));
    }
  });

  test('SALES-001 four-periods-match-persisted-utc-events-and-summary', reporting, async ({ page, session }) => {
    await browserLogin(page, history.ownerEmail);
    const summary = page.getByRole('region', { name: 'Financial summary' });
    for (const [period, revenue, paid, refunds, comparison] of salesPeriods) {
      const response = at(page, salesSummary, { period });
      if (period === '30d') await page.goto('/app/sales');
      else await page.getByLabel('Select sales date range').selectOption(period);
      expect(await read(await response)).toMatchObject({
        period, metrics: [
          { label: 'Revenue', value: revenue, comparison }, { label: 'Orders', value: paid },
          { label: 'Refunds', value: refunds }, { label: 'Failed payments', value: '2' },
        ],
      });
      const revenueCard = summary.getByRole('article').filter({ hasText: 'Revenue' });
      await expect(revenueCard.getByText(revenue, { exact: true })).toBeVisible();
      await expect(revenueCard).toContainText(comparison);
      await expect(summary.getByRole('article').filter({ hasText: 'Failed payments' })).toContainText('2');
    }
    const alternate = await session(history.otherEmail);
    const scoped = await alternate.get(salesSummary, { params: { period: '90d' } });
    expect(scoped.status()).toBe(200);
    expect((await scoped.json()).metrics).toMatchObject([{ value: 'EUR 88' }, { value: '1' }, { value: 'EUR 0' }, { value: '0' }]);
  });

  test('SALES-002 ledger-paginates-and-refinements-keep-summary-independent', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const initial = at(page, orders, { page: '0', pageSize: '6' });
    await page.goto('/app/sales');
    const first = await read(await initial);
    expect(first).toMatchObject({ totalElements: 9, totalPages: 2, first: true, last: false, size: 6 });
    expect(first.content).toHaveLength(6);
    const pages = page.getByRole('navigation', { name: 'Order pages' });
    const next = pages.getByRole('button', { name: 'Next', exact: true });
    const previous = pages.getByRole('button', { name: 'Previous', exact: true });
    await expect(previous).toBeDisabled();
    const secondResponse = at(page, orders, { page: '1', pageSize: '6' });
    await next.click();
    const second = await read(await secondResponse);
    expect(second).toMatchObject({ totalElements: 9, totalPages: 2, first: false, last: true });
    expect(second.content).toHaveLength(3);
    expect(new Set([...first.content, ...second.content].map(({ id }) => id)).size).toBe(9);
    await expect(next).toBeDisabled();
    const back = at(page, orders, { page: '0', pageSize: '6' });
    await previous.click();
    expect((await read(await back)).content).toEqual(first.content);
    await next.click();
    await expect(next).toBeDisabled();

    const summary = page.getByRole('region', { name: 'Financial summary' });
    const summaryText = await summary.textContent();
    for (const [status, expectedIds] of [
      ['pending', [history.live.id]], ['failed', [history.failed.id, history.neverPaid.id]],
      ['refunded', [history.returned.id]], ['paid', [history.today.id, history.day3.id, history.day6.id, history.day7.id, history.day10.id]],
    ] as const) {
      const response = at(page, orders, { status, page: '0', pageSize: '6' });
      await page.getByLabel('Filter orders by status').selectOption(status);
      const result = await read(await response);
      expect(result.content.map(({ id }: { id: string }) => id).sort()).toEqual([...expectedIds].sort());
      expect(await summary.textContent()).toBe(summaryText);
    }
    const laterItem = history.today.items[1];
    const productFiltered = at(page, orders, { page: '0', product: laterItem.id });
    await page.getByLabel('Filter orders by product').selectOption(laterItem.id);
    expect((await read(await productFiltered)).content).toMatchObject([{ id: history.today.id }]);
    const search = history.today.id.slice(0, 10).toUpperCase();
    const searched = at(page, orders, { page: '0', search });
    await page.getByRole('textbox', { name: 'Search customer, email, or order ID' }).fill(search);
    expect((await read(await searched)).content).toMatchObject([{ id: history.today.id }]);
    expect(await summary.textContent()).toBe(summaryText);
  });

  test('SALES-003 expired-and-overdue-orders-are-omitted-with-live-pending-control', reporting, async ({ page, session }) => {
    const owner = await session(history.ownerEmail);
    for (const { id } of [history.overdue, history.expired]) expect((await owner.get(orders + '/' + id)).status()).toBe(404);
    expect(await readDatabase('SELECT status FROM commerce_orders WHERE id = ' + uuid(history.overdue.id))).toBe('PENDING');
    const pending = await owner.get(orders, { params: { status: 'pending' } });
    expect(pending.status()).toBe(200);
    const pendingPage = await pending.json();
    expect(pendingPage.totalElements).toBe(1);
    expect(pendingPage.content).toMatchObject([{ id: history.live.id, status: 'pending' }]);
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/sales');
    await expect(page.getByRole('button', { name: 'Open ' + history.live.id + ' order detail' })).toBeVisible();
    for (const { id } of [history.overdue, history.expired, history.foreign]) {
      await expect(page.getByRole('button', { name: 'Open ' + id + ' order detail' })).toHaveCount(0);
    }
    await expect(page.getByRole('region', { name: 'Financial summary' }).getByText('EUR 69.30', { exact: true })).toBeVisible();
  });

  test('SALES-004 ledger-sort-controls-match-persisted-values-and-ties', reporting, async ({ page, session }) => {
    const owner = await session(history.ownerEmail);
    const identity = await owner.get('/api/user/userInfo');
    expect(identity.status()).toBe(200);
    const creatorId = (await identity.json()).id as string;
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/sales');
    await expect(page.getByRole('region', { name: 'Orders ledger' })).toBeVisible();
    for (const [sort, column, direction] of [
      ['oldest', 'created_at', 'ASC'], ['newest', 'created_at', 'DESC'],
      ['amount-desc', 'total_minor', 'DESC'], ['amount-asc', 'total_minor', 'ASC'],
    ]) {
      const response = at(page, orders, { sort, page: '0' });
      await page.getByLabel('Sort orders', { exact: true }).selectOption(sort);
      const result = await read(await response);
      const selected = column === 'created_at' ? 'floor(extract(epoch FROM created_at) * 1000)' : 'total_minor';
      const expected = (await readDatabase(`
        SELECT ${selected} FROM commerce_orders
        WHERE creator_user_id = ${uuid(creatorId)}
          AND status <> 'EXPIRED' AND (status <> 'PENDING' OR expires_at > CURRENT_TIMESTAMP)
          AND created_at >= (date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
            - INTERVAL '29 days'
        ORDER BY ${column} ${direction} LIMIT 6
      `)).split('\n').map(Number);
      const values = result.content.map(({ orderedAt, amountCents }: { orderedAt: string; amountCents: number }) =>
        column === 'created_at' ? Date.parse(orderedAt) : amountCents);
      expect(values).toEqual(expected);
      const repeated = await owner.get(orders, { params: { page: 0, pageSize: 6, sort } });
      expect(repeated.status()).toBe(200);
      expect((await repeated.json()).content).toEqual(result.content);
      const labels = result.content.map(({ id }: { id: string }) => 'Open ' + id + ' order detail');
      const buttons = page.getByRole('region', { name: 'Orders ledger' }).getByRole('button', { name: /^Open .* order detail$/ });
      await expect.poll(() => buttons.evaluateAll((elements) => elements.map((element) => element.getAttribute('aria-label'))))
        .toEqual(labels);
    }
  });

  test('SALES-005 drawer-selection-reload-close-and-history-preserve-query', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/sales?retain=reporting');
    const id = history.today.id;
    const endpoint = orders + '/' + id;
    const dialog = page.getByRole('dialog');
    const title = 'Order #' + id;
    const detail = at(page, endpoint);
    await page.getByRole('button', { name: 'Open ' + id + ' order detail' }).click();
    expect(await read(await detail)).toMatchObject({ id });
    const selected = (url: URL) => url.searchParams.get('order') === id && url.searchParams.get('retain') === 'reporting';
    await expect(page).toHaveURL(selected);
    await expect(dialog.getByText(title, { exact: true })).toBeVisible();
    const reloaded = at(page, endpoint);
    await page.reload();
    expect(await read(await reloaded)).toMatchObject({ id });
    await expect(dialog.getByText(title, { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close drawer' }).click();
    await expect(page).toHaveURL((url) => !url.searchParams.has('order') && url.searchParams.get('retain') === 'reporting');
    await expect(dialog).toHaveCount(0);
    const reopened = at(page, endpoint);
    await page.goBack();
    expect(await read(await reopened)).toMatchObject({ id });
    await expect(page).toHaveURL(selected);
    await expect(dialog.getByText(title, { exact: true })).toBeVisible();
    await page.goForward();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL((url) => !url.searchParams.has('order') && url.searchParams.get('retain') === 'reporting');
  });

  test('SALES-006 paid-refunded-and-failed-drawers-show-authoritative-item-access', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    for (const [order, status, cents, access] of [
      [history.today, 'paid', 1230, 'granted'], [history.day3, 'paid', 2000, 'granted'],
      [history.returned, 'refunded', 700, 'revoked'], [history.failed, 'failed', 900, 'none'],
    ] as const) {
      const response = at(page, orders + '/' + order.id);
      await page.goto('/app/sales?order=' + order.id);
      const detail = await read(await response);
      expect(detail).toMatchObject({ id: order.id, status, amountCents: cents, currency: 'EUR' });
      expect(detail.items).toHaveLength(order.items.length);
      expect(detail.items).toEqual(expect.arrayContaining(order.items.map((product) =>
        expect.objectContaining({ product: expect.objectContaining({ id: product.id, name: product.name }),
          access: expect.objectContaining({ state: access }) }))));
      if (order.items.length === 1) expect(detail.product).toMatchObject({ id: order.items[0].id });
      else expect(detail.product == null).toBe(true);
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('Order #' + order.id, { exact: true })).toBeVisible();
      for (const product of order.items) await expect(dialog.getByText(product.name, { exact: true }).first()).toBeVisible();
      await expect(dialog.getByRole('button', { name: /refund|retry payment|subscribe/i })).toHaveCount(0);
    }
  });

  test('CUSTOM-001 customer-list-includes-real-relationships-only', reporting, async ({ page, session }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, customers);
    await page.goto('/app/customers');
    const result = await read(await response);
    expect(result.totalElements).toBe(4);
    expect(result.content.map(({ id }: { id: string }) => id).sort())
      .toEqual([history.buyerId, history.buyerTwoId, history.refundedBuyerId, history.freeOnlyId].sort());
    expect(result.content.every(({ relationshipStatus, membershipState }: { relationshipStatus: string; membershipState: string }) =>
      relationshipStatus === 'buyer' && membershipState === 'none')).toBe(true);
    await expect(page.getByText('4 customers', { exact: true })).toBeVisible();
    const owner = await session(history.ownerEmail);
    for (const id of [history.failedOnlyId, history.pendingOnlyId]) expect((await owner.get(customers + '/' + id)).status()).toBe(404);
    const revoked = await owner.get(customers + '/' + history.refundedBuyerId);
    expect(revoked.status()).toBe(200);
    expect(await revoked.json()).toMatchObject({
      totalSpendCents: 0, ordersCount: 1, activeAccessCount: 0,
      access: [{ status: 'revoked', source: 'purchased' }],
    });
  });

  test('CUSTOM-001 revoked-only-grant-retains-customer-without-spend-or-active-access', reporting, async ({ page, session }) => {
    const owner = await session(history.ownerEmail);
    expect(await setReportingFreeGrantStatus(history.freeOnlyId, history.free.id, 'REVOKED')).toBe('1');
    try {
      const detail = await owner.get(customers + '/' + history.freeOnlyId);
      expect(detail.status()).toBe(200);
      const customer = await detail.json();
      expect(customer).toMatchObject({
        id: history.freeOnlyId, email: history.freeOnlyEmail, relationshipStatus: 'buyer', membershipState: 'none',
        totalSpendCents: 0, ordersCount: 0, activeAccessCount: 0, purchases: [],
        access: [{ status: 'revoked', source: 'free' }],
      });
      await browserLogin(page, history.ownerEmail);
      await page.goto('/app/customers');
      const response = at(page, customers, { search: history.freeOnlyEmail });
      await page.getByRole('textbox', { name: 'Search by name or email' }).fill(history.freeOnlyEmail);
      const filtered = await read(await response);
      expect(filtered).toMatchObject({ totalElements: 1, content: [{ id: history.freeOnlyId }] });
      await page.locator('a[href="/app/customers/' + history.freeOnlyId + '"]').click();
      await expect(page.getByRole('heading', { name: customer.name, exact: true })).toBeVisible();
      const summary = page.getByRole('region', { name: 'Customer summary' });
      await expect(summary.getByText('€0', { exact: true })).toBeVisible();
      await expect(summary.getByText('0 products', { exact: true })).toBeVisible();
      await page.getByRole('tab', { name: 'Access', exact: true }).click();
      await expect(page.getByRole('tabpanel', { name: 'Access' }).getByText('Revoked', { exact: true })).toBeVisible();
    } finally {
      expect(await setReportingFreeGrantStatus(history.freeOnlyId, history.free.id, 'ACTIVE')).toBe('1');
    }
  });

  test('CUSTOM-003 unsupported-member-filters-are-empty-on-real-data', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/customers');
    await expect(page.getByText('4 customers', { exact: true })).toBeVisible();
    for (const [label, param, values] of [
      ['Filter by relationship status', 'status', ['active-member', 'past-due', 'waitlist', 'buyer']],
      ['Filter by membership state', 'membership', ['active', 'past_due', 'cancelled', 'none']],
    ] as const) {
      for (const value of values) {
        const response = at(page, customers, { [param]: value });
        await page.getByLabel(label).selectOption(value);
        const supported = value === 'buyer' || value === 'none';
        expect((await read(await response)).totalElements).toBe(supported ? 4 : 0);
        if (supported) await expect(page.getByText('4 customers', { exact: true })).toBeVisible();
        else await expect(page.getByRole('heading', { name: 'No customers match these filters.' })).toBeVisible();
      }
    }
  });

  test('CUSTOM-005 customer-detail-reconciles-spend-orders-access-and-identity', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, customers + '/' + history.buyerId);
    await page.goto('/app/customers/' + history.buyerId);
    const detail = await read(await response);
    expect(detail).toMatchObject({
      id: history.buyerId, email: accounts.buyer, relationshipStatus: 'buyer', membershipState: 'none',
      totalSpendCents: 3230, ordersCount: 2, activeAccessCount: 5, tags: [], notes: [],
    });
    const since = await readDatabase('SELECT paid_at AT TIME ZONE \'UTC\' FROM commerce_orders WHERE id = ' + uuid(history.day3.id));
    expect(detail.customerSince).toBe(new Date(since.replace(' ', 'T') + 'Z').toISOString().replace('.000Z', 'Z'));
    await expect(page.getByRole('heading', { name: detail.name, exact: true })).toBeVisible();
    const summary = page.getByRole('region', { name: 'Customer summary' });
    await expect(summary.getByText('€32.30', { exact: true })).toBeVisible();
    await expect(summary.getByRole('article').filter({ hasText: 'Orders' })).toContainText('2');
    await expect(summary.getByText('5 products', { exact: true })).toBeVisible();
  });

  test('CUSTOM-006 detail-tabs-are-read-only-and-reload-overview', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/customers/' + history.buyerId);
    const tabs = page.getByRole('tablist', { name: 'Customer detail sections' });
    await expect(tabs.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('No tags', { exact: true })).toBeVisible();
    for (const [name, content] of [
      ['Purchases', history.today.items[1].name], ['Access', 'Manual grant'],
      ['Notes', 'Internal notes are not connected to a production persistence API yet.'],
    ]) {
      await tabs.getByRole('tab', { name, exact: true }).click();
      const panel = page.getByRole('tabpanel', { name });
      await expect(panel.getByText(content, { exact: true })).toBeVisible();
      await expect(panel.getByRole('textbox')).toHaveCount(0);
      await expect(panel.getByRole('button')).toHaveCount(0);
    }
    await tabs.getByRole('tab', { name: 'Overview' }).click();
    await expect(page.getByRole('heading', { name: 'Recent activity' })).toBeVisible();
    await page.reload();
    await expect(tabs.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('No tags', { exact: true })).toBeVisible();
  });

  test('CUSTOM-007 multi-item-purchases-and-failed-history-render-snapshots', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, customers + '/' + history.buyerId);
    await page.goto('/app/customers/' + history.buyerId);
    const detail = await read(await response);
    const expected = [
      { productName: history.today.items[0].name, amountCents: 730, status: 'paid' },
      { productName: history.today.items[1].name, amountCents: 500, status: 'paid' },
      { productName: history.day3.items[0].name, amountCents: 2000, status: 'paid' },
      { productName: history.failed.items[0].name, amountCents: 900, status: 'failed' },
    ];
    expect(detail.purchases).toHaveLength(expected.length);
    expect(detail.purchases).toEqual(expect.arrayContaining(expected.map((item) => expect.objectContaining(item))));
    await page.getByRole('tab', { name: 'Purchases', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Purchases' });
    await expect(panel.getByRole('article')).toHaveCount(expected.length);
    for (const item of expected) {
      const row = panel.getByRole('article').filter({ has: page.getByRole('heading', { name: item.productName, exact: true }) });
      await expect(row.getByText(item.status === 'paid' ? 'Paid' : 'Failed', { exact: true })).toBeVisible();
    }
  });

  test('CUSTOM-007 customer-purchase-items-retain-title-and-price-after-product-edit', reporting, async ({ page, session }) => {
    const owner = await session(history.ownerEmail);
    const product = history.today.items[0];
    const path = '/api/products/' + product.id;
    const before = await owner.get(path);
    expect(before.status()).toBe(200);
    const original = await before.json();
    const editedTitle = 'QA current Product ' + crypto.randomUUID();
    const headers = await csrfHeaders(owner);
    expect((await owner.patch(path, { headers, data: { name: editedTitle, price: '99.00' } })).status()).toBe(200);
    try {
      await browserLogin(page, history.ownerEmail);
      const response = at(page, customers + '/' + history.buyerId);
      await page.goto('/app/customers/' + history.buyerId);
      const detail = await read(await response);
      expect(detail.purchases).toEqual(expect.arrayContaining([
        expect.objectContaining({ productName: product.name, amountCents: 730, status: 'paid' }),
      ]));
      expect(detail.purchases.some(({ productName }: { productName: string }) => productName === editedTitle)).toBe(false);
      await page.getByRole('tab', { name: 'Purchases', exact: true }).click();
      const panel = page.getByRole('tabpanel', { name: 'Purchases' });
      const row = panel.getByRole('article').filter({ has: page.getByRole('heading', { name: product.name, exact: true }) });
      await expect(row.getByText('€7.30', { exact: true })).toBeVisible();
      await expect(panel.getByRole('heading', { name: editedTitle, exact: true })).toHaveCount(0);
      const current = await owner.get(path);
      expect(current.status()).toBe(200);
      expect(await current.json()).toMatchObject({ name: editedTitle, price: '99.00' });
    } finally {
      expect((await owner.patch(path, { headers, data: { name: original.name, price: original.price } })).status()).toBe(200);
    }
  });

  test('CUSTOM-008 access-tab-maps-purchase-free-manual-and-revoked-grants', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    for (const [id, expected] of [
      [history.buyerId, [
        { productName: history.today.items[0].name, status: 'active', source: 'purchased', label: 'Purchased' },
        { productName: history.free.name, status: 'active', source: 'free', label: 'Free enrollment' },
        { productName: history.manual.name, status: 'active', source: 'manual', label: 'Manual grant' },
      ]],
      [history.refundedBuyerId, [
        { productName: history.returned.items[0].name, status: 'revoked', source: 'purchased', label: 'Purchased' },
      ]],
    ] as const) {
      const response = at(page, customers + '/' + id);
      await page.goto('/app/customers/' + id);
      const detail = await read(await response);
      expect(detail.access).toEqual(expect.arrayContaining(expected.map(({ label, ...item }) => expect.objectContaining(item))));
      await page.getByRole('tab', { name: 'Access', exact: true }).click();
      const panel = page.getByRole('tabpanel', { name: 'Access' });
      for (const item of expected) {
        const row = panel.getByRole('article').filter({ has: page.getByRole('heading', { name: item.productName, exact: true }) });
        await expect(row.getByText(item.label, { exact: true })).toBeVisible();
        await expect(row.getByText(item.status === 'active' ? 'Active' : 'Revoked', { exact: true })).toBeVisible();
      }
      await expect(panel.getByRole('button')).toHaveCount(0);
    }
  });

  test('ANALYTICS-001 real-period-data-and-revenue-orders-toggle', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    for (const [period, expected] of [['30d', 'EUR 69.30'], ['7d', 'EUR 35.30'], ['90d', 'EUR 109.30']]) {
      const response = at(page, analytics, { period });
      if (period === '30d') await page.goto('/app/analytics');
      else await page.getByLabel('Select analytics date range').selectOption(period);
      const overview = await read(await response);
      expect(overview.period).toBe(period);
      expect(overview.metrics.find(({ id }: { id: string }) => id === 'revenue').value).toBe(expected);
      await expect(page.getByRole('region', { name: 'Business metrics' }).getByText(expected, { exact: true })).toBeVisible();
      await expect(page.getByRole('img', { name: 'Revenue performance chart', exact: true })).toBeVisible();
    }
    const toggle = page.getByRole('group', { name: 'Performance metric' });
    await toggle.getByRole('button', { name: 'Orders', exact: true }).click();
    await expect(toggle.getByRole('button', { name: 'Orders', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('img', { name: 'Orders performance chart', exact: true })).toBeVisible();
    await toggle.getByRole('button', { name: 'Revenue', exact: true }).click();
    await expect(toggle.getByRole('button', { name: 'Revenue', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('img', { name: 'Revenue performance chart', exact: true })).toBeVisible();
  });

  test('ANALYTICS-002 database-events-reconcile-every-bucket-and-series', reporting, async ({ page, session }) => {
    const owner = await session(history.ownerEmail);
    const identity = await owner.get('/api/user/userInfo');
    expect(identity.status()).toBe(200);
    const ownerId = (await identity.json()).id as string;
    await browserLogin(page, history.ownerEmail);
    for (const [period, days, points, width] of [['7d', 7, 7, 1], ['30d', 30, 30, 1], ['90d', 90, 13, 7]] as const) {
      const response = at(page, analytics, { period });
      await page.goto('/app/analytics');
      if (period !== '30d') await page.getByLabel('Select analytics date range').selectOption(period);
      const overview = await read(await response);
      const expected = JSON.parse(await readDatabase(`
        WITH range_bounds AS (
          SELECT date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
            + INTERVAL '1 day' - make_interval(days => ${days}) AS start
        ), buckets AS (
          SELECT i, start + make_interval(days => i * ${width}) AS start,
            start + make_interval(days => least((i + 1) * ${width}, ${days})) AS finish
          FROM range_bounds CROSS JOIN generate_series(0, ${points - 1}) i
        ), events AS (
          SELECT * FROM commerce_orders WHERE creator_user_id = ${uuid(ownerId)}
        ), relationship_events AS (
          SELECT buyer_user_id AS user_id, paid_at AS occurred_at FROM events WHERE status IN ('PAID', 'REFUNDED')
          UNION ALL
          SELECT e.user_id, e.created_at FROM product_entitlements e
          JOIN course_products p ON p.id = e.product_id WHERE p.user_id = ${uuid(ownerId)}
        ), first_relationships AS (
          SELECT user_id, min(occurred_at) AS occurred_at FROM relationship_events GROUP BY user_id
        )
        SELECT json_agg(json_build_object(
          'revenue', (SELECT coalesce(sum(total_minor), 0) FROM events WHERE status = 'PAID' AND paid_at >= b.start AND paid_at < b.finish),
          'orders', (SELECT count(*) FROM events WHERE status = 'PAID' AND paid_at >= b.start AND paid_at < b.finish),
          'customers', (SELECT count(*) FROM first_relationships WHERE occurred_at >= b.start AND occurred_at < b.finish),
          'refunds', (SELECT count(*) FROM events WHERE status = 'REFUNDED' AND refunded_at >= b.start AND refunded_at < b.finish),
          'failedPayments', (SELECT count(*) FROM events WHERE status = 'FAILED' AND failed_at >= b.start AND failed_at < b.finish)
        ) ORDER BY i) FROM buckets b
      `));
      expect(overview.performance.series).toHaveLength(points);
      expect(overview.performance.series).toEqual(expected.map((point: Record<string, number>) => expect.objectContaining(point)));
      expect(overview.customerGrowth.series).toEqual(overview.performance.series);
      expect(overview.paymentHealth.series).toEqual(overview.performance.series);
      expect(overview.performance.series.some(({ revenue, orders }: { revenue: number; orders: number }) => revenue === 0 && orders === 0)).toBe(true);
      await expect(page.getByRole('img', { name: 'Revenue performance chart', exact: true })).toBeVisible();
      await expect(page.getByRole('img', { name: 'Customer growth chart', exact: true })).toBeVisible();
    }
  });

  test('ANALYTICS-003 lifetime-customers-and-current-growth-match-real-history', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, analytics, { period: '30d' });
    await page.goto('/app/analytics');
    const overview = await read(await response);
    expect(overview.metrics).toMatchObject([
      { id: 'revenue', value: 'EUR 69.30' }, { id: 'orders', value: '5' }, { id: 'customers', value: '4' },
    ]);
    expect(overview.performance).toMatchObject({ revenueDelta: 73.3, orderDelta: 400 });
    expect(overview.customerGrowth.summary).toMatchObject({ totalCustomers: 4, newCustomers: 3 });
    expect(overview.customerGrowth.series.reduce((sum: number, point: { customers: number }) => sum + point.customers, 0)).toBe(3);
    const metrics = page.getByRole('region', { name: 'Business metrics' });
    await expect(metrics.getByRole('article').filter({ hasText: 'Customers' })).toContainText('4');
    await expect(page.getByText('You gained 3 new customers in the last 30 days.', { exact: true })).toBeVisible();
  });

  test('ANALYTICS-004 ranking-sums-item-revenue-and-excludes-refunds', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, analytics, { period: '30d' });
    await page.goto('/app/analytics');
    const overview = await read(await response);
    const expected = [
      [history.day10.items[0], 3000], [history.day3.items[0], 2000], [history.today.items[0], 730],
      [history.today.items[1], 500], [history.day7.items[0], 400], [history.day6.items[0], 300],
    ] as const;
    expect(overview.products).toHaveLength(expected.length);
    expect(overview.products).toMatchObject(expected.map(([product, amount]) => ({
      id: product.id, name: product.name, revenueCents: amount, orders: 1, share: Math.round(amount / 6930 * 1000) / 10,
    })));
    expect(overview.products.reduce((sum: number, product: { revenueCents: number }) => sum + product.revenueCents, 0)).toBe(6930);
    for (const [product] of expected) {
      await expect(page.getByRole('link', { name: 'Open ' + product.name + ' product overview', exact: true }))
        .toHaveAttribute('href', '/app/products/' + product.id);
    }
    await expect(page.getByRole('link', { name: 'Open ' + history.returned.items[0].name + ' product overview', exact: true })).toHaveCount(0);
  });

  test('ANALYTICS-005 payment-health-denominator-and-failed-events-match-orders', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, analytics, { period: '30d' });
    await page.goto('/app/analytics');
    const overview = await read(await response);
    expect(overview.paymentHealth.metrics).toMatchObject([
      { id: 'refund-rate', value: '16.7%' }, { id: 'failed-payments', value: '2' },
    ]);
    expect(overview.paymentHealth.series.reduce((sum: number, point: { refunds: number }) => sum + point.refunds, 0)).toBe(1);
    expect(overview.paymentHealth.series.reduce((sum: number, point: { failedPayments: number }) => sum + point.failedPayments, 0)).toBe(2);
    const section = page.locator('.analytics-panel--payments');
    await expect(section.getByRole('article').filter({ hasText: 'Refund rate' })).toContainText('16.7%');
    await expect(section.getByRole('article').filter({ hasText: 'Failed payments' })).toContainText('2');
  });

  test('ANALYTICS-006 memberships-remain-unavailable-with-real-commerce', reporting, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    const response = at(page, analytics, { period: '30d' });
    await page.goto('/app/analytics');
    expect((await read(await response)).memberships).toEqual({ summary: null, series: [] });
    await expect(page.getByRole('status').filter({ hasText: 'No membership data yet' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Membership summary values' })).toHaveCount(0);
  });

  test('SALES-009 late-order-detail-cannot-replace-the-selected-drawer', controlled, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/sales');
    const first = history.today;
    const second = history.day3;
    const endpoint = orders + '/' + first.id;
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let captured = () => {};
    const started = new Promise<void>((resolve) => { captured = resolve; });
    await page.route((url) => url.pathname === endpoint, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      captured();
      await hold;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.getByRole('button', { name: 'Open ' + first.id + ' order detail' }).click();
      await started;
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('status')).toHaveText('Loading order…');
      await dialog.getByRole('button', { name: 'Close drawer' }).click();
      const secondResponse = at(page, orders + '/' + second.id);
      await page.getByRole('button', { name: 'Open ' + second.id + ' order detail' }).click();
      expect(await read(await secondResponse)).toMatchObject({ id: second.id });
      await expect(dialog.getByText('Order #' + second.id, { exact: true })).toBeVisible();
      const late = at(page, endpoint);
      release();
      expect(await read(await late)).toMatchObject({ id: first.id });
      await page.getByRole('link', { name: 'View customer', exact: true }).focus();
      await expect(dialog.getByText('Order #' + second.id, { exact: true })).toBeVisible();
      await expect(dialog.getByText('Order #' + first.id, { exact: true })).toHaveCount(0);
    } finally {
      release();
    }
    for (const id of [crypto.randomUUID(), history.foreign.id]) {
      const response = at(page, orders + '/' + id);
      await page.goto('/app/sales?order=' + id);
      expect((await response).status()).toBe(404);
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('alert')).toContainText('Order details could not be loaded.');
      await expect(dialog.getByText('Order #' + second.id, { exact: true })).toHaveCount(0);
      const retry = at(page, orders + '/' + id);
      await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
      expect((await retry).status()).toBe(404);
    }
    const current = orders + '/' + second.id;
    await page.route((url) => url.pathname === current, (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic detail outage' } }), { times: 1 });
    const unavailable = at(page, current);
    await page.goto('/app/sales?order=' + second.id);
    expect((await unavailable).status()).toBe(503);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('alert')).toContainText('Order details could not be loaded.');
    const recovered = at(page, current);
    await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
    expect(await read(await recovered)).toMatchObject({ id: second.id });
    await expect(dialog.getByText('Order #' + second.id, { exact: true })).toBeVisible();
  });

  test('CUSTOM-010 late-customer-detail-cannot-replace-the-requested-profile', controlled, async ({ page }) => {
    await browserLogin(page, history.ownerEmail);
    await page.goto('/app/customers');
    const firstPath = customers + '/' + history.buyerId;
    const secondPath = customers + '/' + history.buyerTwoId;
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let captured = () => {};
    const started = new Promise<void>((resolve) => { captured = resolve; });
    await page.route((url) => url.pathname === firstPath, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      captured();
      await hold;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.locator('a[href="/app/customers/' + history.buyerId + '"]').click();
      await started;
      await expect(page.getByRole('status')).toContainText('Loading customer');
      await page.getByRole('link', { name: 'Back to Customers', exact: true }).click();
      const secondResponse = at(page, secondPath);
      await page.locator('a[href="/app/customers/' + history.buyerTwoId + '"]').click();
      const second = await read(await secondResponse);
      await expect(page.getByRole('heading', { name: second.name, exact: true })).toBeVisible();
      const late = at(page, firstPath);
      release();
      expect(await read(await late)).toMatchObject({ id: history.buyerId });
      await page.getByRole('tab', { name: 'Purchases', exact: true }).click();
      await expect(page.getByRole('heading', { name: second.name, exact: true })).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/app/customers/' + history.buyerTwoId);
      await expect(page.getByRole('tabpanel', { name: 'Purchases' }).getByRole('heading', { name: history.today.items[0].name })).toHaveCount(0);
    } finally {
      release();
    }
    const unknown = customers + '/' + crypto.randomUUID();
    const missing = at(page, unknown);
    await page.goto('/app' + unknown.replace('/api/creator', ''));
    expect((await missing).status()).toBe(404);
    await expect(page.getByRole('alert').getByRole('heading', { name: 'Customer not found', exact: true })).toBeVisible();
    const retried = at(page, unknown);
    await page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }).click();
    expect((await retried).status()).toBe(404);
    await page.route((url) => url.pathname === secondPath, (route) =>
      route.fulfill({ status: 503, json: { message: 'Synthetic customer outage' } }), { times: 1 });
    const unavailable = at(page, secondPath);
    await page.goto('/app/customers/' + history.buyerTwoId);
    expect((await unavailable).status()).toBe(503);
    await expect(page.getByRole('alert').getByRole('heading', { name: 'Customer details could not be loaded', exact: true })).toBeVisible();
    const recovered = at(page, secondPath);
    await page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }).click();
    const second = await read(await recovered);
    await expect(page.getByRole('heading', { name: second.name, exact: true })).toBeVisible();
  });
});
