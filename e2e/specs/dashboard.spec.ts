import type { Page } from '@playwright/test';
import { accounts, browserLogin, checkout, createProduct, csrfHeaders, expect, profilePath, publish,
  readyCourse, refund, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator, seedReportingHistory } from '../reporting-fixtures';

const endpoint = '/api/creator/dashboard/summary';
const reporting = { tag: '@B7-fake-pending' };
const controlled = { tag: ['@B7-fake-pending', '@controlled'] };
const received = (page: Page) => page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);

async function openDashboard(page: Page) {
  const response = received(page);
  await page.goto('/app');
  const loaded = await response;
  expect(loaded.status()).toBe(200);
  return loaded.json();
}

test('ANALYTICS-009 local-day-greetings-and-real-thirty-day-metric-links', reporting, async ({ page, session }) => {
  const history = await seedReportingHistory(session);
  await browserLogin(page, history.ownerEmail);
  const day = new Date().toISOString().slice(0, 10);
  for (const [hour, greeting] of [['08', 'morning'], ['14', 'afternoon'], ['20', 'evening']]) {
    await page.clock.setFixedTime(new Date(day + 'T' + hour + ':00:00Z'));
    const data = await openDashboard(page);
    expect(data.metrics).toMatchObject([
      { id: 'revenue', value: 'EUR 69.30', state: 'ready', destinationPath: '/app/sales' },
      { id: 'sales', value: '5', state: 'ready', destinationPath: '/app/sales' },
      { id: 'customers', value: '4', state: 'ready', destinationPath: '/app/customers' },
      { id: 'active-memberships', state: 'unavailable', destinationPath: '/app/analytics' },
    ]);
    await expect(page.getByText('Good ' + greeting + ', Regression.', { exact: true })).toBeVisible();
    const metrics = page.getByRole('region', { name: 'Business metrics' });
    await expect(metrics.getByRole('link', { name: 'View Revenue details', exact: true })).toContainText('EUR 69.30');
    await expect(metrics.getByRole('link', { name: 'View Sales details', exact: true })).toHaveAttribute('href', '/app/sales');
    await expect(metrics.getByRole('link', { name: 'View Customers details', exact: true })).toHaveAttribute('href', '/app/customers');
    await expect(metrics.getByText('Unavailable', { exact: true })).toHaveCount(1);
    await expect(metrics.getByRole('link', { name: 'View Active memberships details', exact: true })).toHaveCount(0);
  }
});

test('ANALYTICS-010 top-five-ranking-latest-ten-activity-and-current-payment-state', reporting, async ({ page, session }) => {
  const history = await seedReportingHistory(session);
  const owner = await session(history.ownerEmail);
  const ownerId = (await (await owner.get(profilePath)).json()).id as string;
  await browserLogin(page, history.ownerEmail);
  const data = await openDashboard(page);
  const expected = [
    [history.day10.items[0], 'EUR 30', 100], [history.day3.items[0], 'EUR 20', 66.7],
    [history.today.items[0], 'EUR 7.30', 24.3], [history.today.items[1], 'EUR 5', 16.7],
    [history.day7.items[0], 'EUR 4', 13.3],
  ] as const;
  expect(data.topProducts).toMatchObject(expected.map(([product, revenue, revenueShare]) => ({
    id: product.id, name: product.name, revenue, revenueShare, destinationPath: '/app/products/' + product.id,
  })));
  expect(data.topProducts).toHaveLength(5);
  for (const [product, revenue, share] of expected) {
    const link = page.getByRole('link', { name: 'Open ' + product.name + ' product overview', exact: true });
    await expect(link).toHaveAttribute('href', '/app/products/' + product.id);
    await expect(link.getByText(revenue, { exact: true })).toBeVisible();
    const bar = link.locator('[aria-label="' + product.name + ' revenue share ' + share + '%"] > span');
    expect(await bar.evaluate((element) => (element as HTMLElement).style.width)).toBe(share + '%');
  }
  const events: Record<string, number> = JSON.parse(await readDatabase(`
    SELECT json_object_agg(id, floor(extract(epoch FROM occurred_at) * 1000))
    FROM (
      SELECT id::text, CASE status WHEN 'PAID' THEN paid_at WHEN 'REFUNDED' THEN refunded_at
        WHEN 'FAILED' THEN failed_at END AS occurred_at
      FROM commerce_orders WHERE creator_user_id = ${uuid(ownerId)} AND status IN ('PAID', 'REFUNDED', 'FAILED')
      UNION ALL
      SELECT 'product-' || id::text, updated_at AT TIME ZONE 'UTC' FROM course_products WHERE user_id = ${uuid(ownerId)}
    ) activity
  `));
  expect(data.activities).toHaveLength(10);
  const ids: string[] = data.activities.map(({ id }: { id: string }) => id);
  expect(new Set(ids).size).toBe(10);
  const times = ids.map((id) => events[id]);
  expect(times).toEqual([...times].sort((a, b) => b - a));
  const cutoff = Object.values(events).sort((a, b) => b - a)[9];
  expect(times.every((time) => time >= cutoff)).toBe(true);
  expect(Object.keys(events).filter((id) => events[id] > cutoff).every((id) => ids.includes(id))).toBe(true);
  await expect(page.locator('.activity-list__item')).toHaveCount(10);
  for (const item of data.activities) {
    await expect(page.getByRole('link', { name: 'Open ' + item.title + ': ' + item.context, exact: true }))
      .toHaveAttribute('href', item.destinationPath);
  }
  const admin = await session(accounts.admin);
  // A separate one-Product history keeps the current-state assertion independent
  // of the larger history's latest-ten cutoff and Product timestamp ordering.
  const stateOwner = await reportingCreator(await session(), admin, 'activity-state');
  const stateProduct = await readyCourse(stateOwner.request, 'QA activity current state', '8.00');
  await publish(stateOwner.request, stateProduct.id);
  const stateOrder = await checkout(await session(accounts.buyer), [stateProduct.id]);
  expect(stateOrder.status).toBe('PENDING');
  await browserLogin(page, stateOwner.email);
  const paid = await admin.post('/api/dev/commerce/orders/' + stateOrder.orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'PAID' },
  });
  expect(paid.status()).toBe(200);
  const paidData = await openDashboard(page);
  expect(paidData.activities.find(({ id }: { id: string }) => id === stateOrder.orderId))
    .toMatchObject({ status: 'Paid', title: 'New sale', destinationPath: '/app/sales?order=' + stateOrder.orderId });
  expect((await refund(admin, stateOrder.orderId)).status).toBe('REFUNDED');
  const refunded = await openDashboard(page);
  expect(refunded.activities.filter(({ id }: { id: string }) => id === stateOrder.orderId))
    .toMatchObject([{ status: 'Refunded', title: 'Order refunded' }]);
  await expect(page.getByRole('link', { name: 'Open Order refunded: ' + stateProduct.name, exact: true })).toBeVisible();
});

test('ANALYTICS-011 attention-actions-use-single-editor-and-multiple-product-list', reporting, async ({ page, session }) => {
  const admin = await session(accounts.admin);
  const owner = await reportingCreator(await session(), admin, 'attention-owner');
  const first = await readyCourse(owner.request, 'QA single missing image', '8.00');
  await publish(owner.request, first.id);
  await browserLogin(page, owner.email);
  const single = await openDashboard(page);
  expect(single.attentionItems).toMatchObject([{
    id: 'missing-product-images', actionLabel: 'Add images', actionPath: '/app/products/edit/' + first.id,
  }]);
  await page.getByRole('button', { name: 'Add images', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + first.id);
  await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toBeVisible();
  const second = await readyCourse(owner.request, 'QA second missing image');
  await publish(owner.request, second.id);
  await createProduct(owner.request, 'COURSE', 'QA Dashboard draft');
  const multiple = await openDashboard(page);
  expect(multiple.attentionItems).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'missing-product-images', actionPath: '/app/products' }),
    expect.objectContaining({ id: 'draft-products', actionLabel: 'Review Products', actionPath: '/app/products' }),
  ]));
  await page.getByRole('button', { name: 'Add images', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products');
  await openDashboard(page);
  await page.getByRole('button', { name: 'Review Products', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products');
  const order = await checkout(await session(accounts.buyer), [first.id]);
  expect(order.status).toBe('PENDING');
  const failed = await admin.post('/api/dev/commerce/orders/' + order.orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'FAILED' },
  });
  expect(failed.status()).toBe(200);
  const withFailure = await openDashboard(page);
  expect(withFailure.attentionItems).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'failed-payments', actionLabel: 'Review sales', actionPath: '/app/sales' }),
  ]));
  await page.getByRole('button', { name: 'Review sales', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/sales');
});

test('ANALYTICS-012 real-empty-dashboard-loading-outage-and-reload-recovery', controlled, async ({ page, session }) => {
  const owner = await reportingCreator(await session(), await session(accounts.admin), 'empty-dashboard');
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === endpoint, async (route) => {
    await hold;
    await route.continue();
  }, { times: 1 });
  const initial = received(page);
  try {
    await browserLogin(page, owner.email);
    await expect(page.locator('.metric-card[aria-busy="true"]')).toHaveCount(4);
  } finally {
    release();
  }
  expect((await initial).status()).toBe(200);
  const metrics = page.getByRole('region', { name: 'Business metrics' });
  await expect(metrics.getByRole('link', { name: 'View Revenue details', exact: true })).toContainText('EUR 0');
  await expect(metrics.getByText('Unavailable', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Activity will appear here once business events are available.', { exact: true })).toBeVisible();
  await expect(page.getByText('Product performance is unavailable until revenue data exists.', { exact: true })).toBeVisible();
  await page.route((url) => url.pathname === endpoint, (route) =>
    route.fulfill({ status: 503, json: { message: 'Synthetic Dashboard outage' } }), { times: 1 });
  const failed = received(page);
  await page.reload();
  expect((await failed).status()).toBe(503);
  await expect(metrics.getByText('Unavailable', { exact: true })).toHaveCount(4);
  await expect(metrics.getByRole('link')).toHaveCount(0);
  const recovered = received(page);
  await page.reload();
  expect((await recovered).status()).toBe(200);
  await expect(metrics.getByRole('link', { name: 'View Revenue details', exact: true })).toContainText('EUR 0');
  await expect(metrics.getByText('Unavailable', { exact: true })).toHaveCount(1);
});

test('ANALYTICS-009 missing-first-name-renders-creator-greeting-fallback', controlled, async ({ page, session }) => {
  const owner = await reportingCreator(await session(), await session(accounts.admin), 'greeting-owner');
  const day = new Date().toISOString().slice(0, 10);
  await page.clock.setFixedTime(new Date(day + 'T08:00:00Z'));
  await browserLogin(page, owner.email);
  await page.route((url) => url.pathname === profilePath, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const profile = await response.json();
    delete profile.firstName;
    await route.fulfill({ response, json: profile });
  });
  await page.reload();
  await expect(page.getByText('Good morning, creator.', { exact: true })).toBeVisible();
});
