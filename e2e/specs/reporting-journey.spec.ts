import { accounts, browserLogin, checkout, csrfHeaders, expect, publish, readyCourse, refund,
  test, verifiedAccount } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';

test('ANALYTICS-014 free-paid-multi-item-failed-and-refund-reconcile-all-four-browser-reports', { tag: '@B7-fake-pending' }, async ({ page, session }) => {
  const utcDay = new Date().toISOString().slice(0, 10);
  const admin = await session(accounts.admin);
  const owner = await reportingCreator(await session(), admin, 'reporting-journey');
  const buyers = [];
  for (const label of ['free', 'paid', 'failed']) {
    const request = await session();
    buyers.push({ request, ...await verifiedAccount(request, 'reporting-journey-' + label) });
  }
  const [freeBuyer, paidBuyer, failedBuyer] = buyers;
  const products = [];
  for (const [name, price] of [['free', 'free'], ['paid first', '7.30'], ['paid second', '5.00'], ['failed', '9.00']]) {
    const draft = await readyCourse(owner.request, 'QA reconciliation ' + name, price);
    products.push(await publish(owner.request, draft.id));
  }
  const paths = ['/api/creator/sales/summary', '/api/creator/customers', '/api/creator/analytics/overview', '/api/creator/dashboard/summary'];
  const money = (cents: number) => cents ? 'EUR ' + (cents / 100).toFixed(2) : 'EUR 0';
  await browserLogin(page, owner.email);
  async function snapshot(label: string, revenue: number, paidOrders: number, customerCount: number, refunds: number, failures: number) {
    await test.step(label + ': all persisted reports and browser views reconcile', async () => {
      const responses = await Promise.all(paths.map((path) => owner.request.get(path)));
      responses.forEach((response) => expect(response.status()).toBe(200));
      const [sales, customers, analytics, dashboard] = await Promise.all(responses.map((response) => response.json()));
      expect(sales.metrics).toMatchObject([
        { label: 'Revenue', value: money(revenue) }, { label: 'Orders', value: String(paidOrders) },
        { label: 'Refunds', value: money(refunds) }, { label: 'Failed payments', value: String(failures) },
      ]);
      expect(customers).toMatchObject({ totalElements: customerCount });
      expect(customers.content.some(({ id }: { id: string }) => id === failedBuyer.id)).toBe(false);
      expect(analytics.metrics).toMatchObject([
        { id: 'revenue', value: money(revenue) }, { id: 'orders', value: String(paidOrders) },
        { id: 'customers', value: String(customerCount) },
      ]);
      expect(analytics.paymentHealth.metrics.find(({ id }: { id: string }) => id === 'failed-payments').value).toBe(String(failures));
      expect(analytics.memberships).toEqual({ summary: null, series: [] });
      expect(dashboard.metrics).toMatchObject([
        { id: 'revenue', value: money(revenue) }, { id: 'sales', value: String(paidOrders) },
        { id: 'customers', value: String(customerCount) }, { id: 'active-memberships', state: 'unavailable' },
      ]);
      await page.goto('/app/sales');
      const financial = page.getByRole('region', { name: 'Financial summary' });
      await expect(financial.getByRole('article').filter({ hasText: 'Revenue' }).getByText(money(revenue), { exact: true })).toBeVisible();
      await expect(financial.getByRole('article').filter({ hasText: 'Refunds' }).getByText(money(refunds), { exact: true })).toBeVisible();
      await page.goto('/app/customers');
      if (customerCount) await expect(page.locator('.customers-management-row')).toHaveCount(customerCount);
      else await expect(page.getByRole('heading', { name: 'No customers yet', exact: true })).toBeVisible();
      await page.goto('/app/analytics');
      const metrics = page.getByRole('region', { name: 'Business metrics' });
      await expect(metrics.getByRole('article').filter({ hasText: 'Revenue' }).getByText(money(revenue), { exact: true })).toBeVisible();
      await page.goto('/app');
      await expect(page.getByRole('link', { name: 'View Revenue details', exact: true })).toContainText(money(revenue));
      await expect(page.getByRole('link', { name: 'View Customers details', exact: true }).locator('.metric-card__value')).toHaveText(String(customerCount));
    });
  }
  async function access(buyer: typeof freeBuyer, productId: string, allowed: boolean) {
    const response = await buyer.request.get('/api/entitlements/products/' + productId + '/access');
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ hasAccess: allowed });
  }
  await snapshot('Before commerce', 0, 0, 0, 0, 0);
  const enrolled = await freeBuyer.request.post('/api/entitlements/products/' + products[0].id + '/enroll', {
    headers: await csrfHeaders(freeBuyer.request),
  });
  expect(enrolled.status()).toBe(201);
  await access(freeBuyer, products[0].id, true);
  await snapshot('After free enrollment', 0, 0, 1, 0, 0);
  const paid = await checkout(paidBuyer.request, [products[1].id, products[2].id]);
  expect(paid.status).toBe('PENDING');
  const completed = await admin.post('/api/dev/commerce/orders/' + paid.orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'PAID' },
  });
  expect(completed.status()).toBe(200);
  for (const product of products.slice(1, 3)) await access(paidBuyer, product.id, true);
  await snapshot('After paid multi-item order', 1230, 1, 2, 0, 0);
  const failed = await checkout(failedBuyer.request, [products[3].id]);
  expect(failed.status).toBe('PENDING');
  const failure = await admin.post('/api/dev/commerce/orders/' + failed.orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'FAILED' },
  });
  expect(failure.status()).toBe(200);
  await access(failedBuyer, products[3].id, false);
  await snapshot('After failed-only buyer', 1230, 1, 2, 0, 1);
  expect((await refund(admin, paid.orderId)).status).toBe('REFUNDED');
  for (const product of products.slice(1, 3)) await access(paidBuyer, product.id, false);
  await access(freeBuyer, products[0].id, true);
  await snapshot('After full refund', 0, 0, 2, 1230, 1);
  const detail = await owner.request.get('/api/creator/customers/' + paidBuyer.id);
  expect(detail.status()).toBe(200);
  expect(await detail.json()).toMatchObject({ totalSpendCents: 0, ordersCount: 1, activeAccessCount: 0,
    access: [{ status: 'revoked', source: 'purchased' }, { status: 'revoked', source: 'purchased' }] });
  const grants = JSON.parse(await readDatabase(`SELECT json_build_object(
    'active', count(*) FILTER (WHERE status = 'ACTIVE'), 'revoked', count(*) FILTER (WHERE status = 'REVOKED'))
    FROM product_entitlements WHERE product_id IN (${products.map(({ id }) => uuid(id)).join(',')})`));
  expect(grants).toEqual({ active: 1, revoked: 2 });
  expect(new Date().toISOString().slice(0, 10)).toBe(utcDay);
});
