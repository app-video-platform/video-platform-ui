import { browserLogin, checkout, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';
import { ageReportingOrder, readDatabase, uuid } from '../postgres';
import { seedCustomerHistory } from '../reporting-fixtures';

const reporting = { tag: '@B7-fake-pending' };
const detailPath = (id: string) => '/api/creator/customers/' + id;

test('CUSTOM-005 combined-paid-refunded-failed-and-grant-states-match-summary', reporting, async ({ page, session }) => {
  const history = await seedCustomerHistory(session);
  const response = await history.owner.request.get(detailPath(history.buyer.id));
  expect(response.status()).toBe(200);
  const detail = await response.json();
  expect(detail).toMatchObject({
    id: history.buyer.id, email: history.buyer.email, relationshipStatus: 'buyer', membershipState: 'none',
    totalSpendCents: 1230, ordersCount: 2, activeAccessCount: 4, tags: [], notes: [],
  });
  expect(detail.purchases).toHaveLength(4);
  expect(detail.access).toHaveLength(5);
  expect(detail.access.filter(({ status }: { status: string }) => status === 'revoked')).toHaveLength(1);
  const earliest = Number(await readDatabase('SELECT floor(extract(epoch FROM paid_at) * 1000) FROM commerce_orders WHERE id = '
    + uuid(history.paidOrderId)));
  expect(Date.parse(detail.customerSince)).toBe(earliest);
  await browserLogin(page, history.owner.email);
  await page.goto('/app/customers/' + history.buyer.id);
  await expect(page.getByRole('heading', { name: detail.name, exact: true })).toBeVisible();
  const summary = page.getByRole('region', { name: 'Customer summary' });
  await expect(summary.getByText('€12.30', { exact: true })).toBeVisible();
  await expect(summary.getByRole('article').filter({ hasText: 'Orders' })).toContainText('2');
  await expect(summary.getByText('4 products', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Purchases', exact: true }).click();
  const purchases = page.getByRole('tabpanel', { name: 'Purchases' });
  await expect(purchases.getByRole('article')).toHaveCount(4);
  for (const status of ['Paid', 'Refunded', 'Failed']) {
    await expect(purchases.getByText(status, { exact: true }).first()).toBeVisible();
  }
  await page.getByRole('tab', { name: 'Access', exact: true }).click();
  const access = page.getByRole('tabpanel', { name: 'Access' });
  await expect(access.getByRole('article')).toHaveCount(5);
  await expect(access.getByText('Revoked', { exact: true })).toBeVisible();
  await expect(access.getByText('Manual grant', { exact: true })).toBeVisible();
});

test('CUSTOM-009 latest-twenty-browser-events-match-database-with-earliest-date-retained', reporting, async ({ page, session }) => {
  const history = await seedCustomerHistory(session);
  const endpoint = detailPath(history.buyer.id);
  const initial = await history.owner.request.get(endpoint);
  expect(initial.status()).toBe(200);
  const before = await initial.json();
  for (let index = 0; index < 6; index++) {
    const draft = await readyCourse(history.owner.request, 'QA activity Course ' + index, '1.00');
    await publish(history.owner.request, draft.id);
    const pending = await checkout(history.buyer.request, [draft.id]);
    expect(pending.status).toBe('PENDING');
    const paid = await history.admin.post('/api/dev/commerce/orders/' + pending.orderId + '/simulate', {
      headers: await csrfHeaders(history.admin), data: { outcome: 'PAID' },
    });
    expect(paid.status()).toBe(200);
    expect(await ageReportingOrder(pending.orderId, 0, 10 + index)).toBe('1');
  }
  const expected = JSON.parse(await readDatabase(`
    SELECT json_agg(floor(extract(epoch FROM occurred_at) * 1000) ORDER BY occurred_at DESC)
    FROM (
      SELECT occurred_at FROM (
        SELECT paid_at AS occurred_at FROM commerce_orders
          WHERE buyer_user_id = ${uuid(history.buyer.id)} AND status IN ('PAID', 'REFUNDED')
        UNION ALL
        SELECT refunded_at FROM commerce_orders WHERE buyer_user_id = ${uuid(history.buyer.id)} AND status = 'REFUNDED'
        UNION ALL
        SELECT failed_at FROM commerce_orders WHERE buyer_user_id = ${uuid(history.buyer.id)} AND status = 'FAILED'
        UNION ALL
        SELECT created_at FROM product_entitlements WHERE user_id = ${uuid(history.buyer.id)}
        UNION ALL
        SELECT revoked_at FROM product_entitlements WHERE user_id = ${uuid(history.buyer.id)} AND revoked_at IS NOT NULL
      ) events ORDER BY occurred_at DESC LIMIT 20
    ) latest
  `));
  const response = await history.owner.request.get(endpoint);
  expect(response.status()).toBe(200);
  const detail = await response.json();
  expect(detail).toMatchObject({
    customerSince: before.customerSince, totalSpendCents: before.totalSpendCents + 600,
    ordersCount: before.ordersCount + 6, activeAccessCount: before.activeAccessCount + 6,
  });
  expect(detail.activity).toHaveLength(20);
  expect(detail.activity.map(({ occurredAt }: { occurredAt: string }) => Date.parse(occurredAt))).toEqual(expected);
  const labels = new Set(['Access granted', 'Access revoked', 'Purchase completed', 'Order refunded', 'Payment failed']);
  expect(detail.activity.every(({ label }: { label: string }) => labels.has(label))).toBe(true);
  expect(detail.activity.some(({ label }: { label: string }) => label === 'Access revoked')).toBe(true);
  await browserLogin(page, history.owner.email);
  await page.goto('/app/customers/' + history.buyer.id);
  const activity = page.locator('.customer-activity-list');
  await expect(activity.getByRole('article')).toHaveCount(20);
  await expect(activity.getByRole('heading', { name: 'Access revoked', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Customer summary' }).getByText('€18.30', { exact: true })).toBeVisible();
});
