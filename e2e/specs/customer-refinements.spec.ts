import type { Page } from '@playwright/test';
import { accounts, browserLogin, checkout, csrfHeaders, expect, profilePath, publish, readyCourse,
  test, verifiedAccount } from '../fixtures';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';

const endpoint = '/api/creator/customers';
const received = (page: Page, params: Record<string, string> = {}) => page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === endpoint && Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
});

test('CUSTOM-002 eight-real-customers-paginate-search-filter-and-sort-with-page-reset', { tag: '@B7-fake-pending' }, async ({ page, session }) => {
  const admin = await session(accounts.admin);
  const owner = await reportingCreator(await session(), admin, 'customer-refinement');
  const buyers = [];
  for (const [index, name] of ['Alice', 'bob', 'Charlie', 'dora', 'Eve', 'fred', 'Grace', 'zoe'].entries()) {
    const request = await session();
    const identity = await verifiedAccount(request, 'reporting-list-' + index);
    const saved = await request.put(profilePath, { headers: await csrfHeaders(request), data: { firstName: name, lastName: 'Buyer' } });
    expect(saved.status()).toBe(200);
    const product = await readyCourse(owner.request, 'QA Customer list Product ' + index, String(index + 1));
    await publish(owner.request, product.id);
    const order = await checkout(request, [product.id]);
    expect(order.status).toBe('PENDING');
    const paid = await admin.post('/api/dev/commerce/orders/' + order.orderId + '/simulate', {
      headers: await csrfHeaders(admin), data: { outcome: 'PAID' },
    });
    expect(paid.status()).toBe(200);
    buyers.push({ ...identity, name: name + ' Buyer', spend: (index + 1) * 100, product });
  }
  const activity: Record<string, number> = JSON.parse(await readDatabase(`
    SELECT json_object_agg(user_id, floor(extract(epoch FROM occurred_at) * 1000))
    FROM (
      SELECT user_id, max(occurred_at) AS occurred_at FROM (
        SELECT buyer_user_id AS user_id, paid_at AS occurred_at FROM commerce_orders WHERE creator_user_id = ${uuid(owner.id)}
        UNION ALL
        SELECT e.user_id, e.created_at FROM product_entitlements e JOIN course_products p ON p.id = e.product_id
        WHERE p.user_id = ${uuid(owner.id)}
      ) events GROUP BY user_id
    ) latest
  `));
  await browserLogin(page, owner.email);
  const initial = received(page, { page: '0', pageSize: '6' });
  await page.goto('/app/customers');
  const first = await (await initial).json();
  expect(first).toMatchObject({ totalElements: 8, totalPages: 2, number: 0, first: true, last: false });
  const pages = page.getByRole('navigation', { name: 'Customer pages' });
  await expect(pages.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  for (const sort of ['last-activity-desc', 'spend-desc', 'spend-asc', 'name-asc', 'name-desc']) {
    let current = first;
    if (sort !== 'last-activity-desc') {
      const changed = received(page, { sort, page: '0' });
      await page.getByLabel('Sort customers').selectOption(sort);
      const response = await changed;
      expect(response.status()).toBe(200);
      current = await response.json();
    }
    const expected = [...buyers].sort((a, b) => sort === 'last-activity-desc' ? activity[b.id] - activity[a.id]
      : sort === 'spend-desc' ? b.spend - a.spend : sort === 'spend-asc' ? a.spend - b.spend
      : sort === 'name-desc' ? b.name.toLowerCase().localeCompare(a.name.toLowerCase())
      : a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    expect(current.content.map(({ id }: { id: string }) => id)).toEqual(expected.slice(0, 6).map(({ id }) => id));
    await expect(page.locator('.customers-management-row')).toHaveCount(6);
    for (const customer of current.content) {
      expect(customer.totalSpendCents).toBe(buyers.find(({ id }) => id === customer.id)!.spend);
      expect(new Date(customer.lastActivityAt).getTime()).toBe(activity[customer.id]);
    }
    const next = received(page, { sort, page: '1' });
    await pages.getByRole('button', { name: 'Next', exact: true }).click();
    const response = await next;
    expect(response.status()).toBe(200);
    const second = await response.json();
    expect(second).toMatchObject({ number: 1, last: true, totalElements: 8 });
    expect(second.content.map(({ id }: { id: string }) => id)).toEqual(expected.slice(6).map(({ id }) => id));
    await expect(page.locator('.customers-management-row')).toHaveCount(2);
    await expect(pages.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    if (sort === 'last-activity-desc') {
      const previous = received(page, { page: '0' });
      await pages.getByRole('button', { name: 'Previous', exact: true }).click();
      expect((await (await previous).json()).content).toEqual(first.content);
    }
  }
  const target = buyers[0];
  for (const search of ['aLiCe bUyEr', target.email.toUpperCase()]) {
    const matched = received(page, { search, page: '0' });
    await page.getByLabel('Search by name or email').fill(search);
    const response = await matched;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ number: 0, totalElements: 1, content: [{ id: target.id }] });
    await expect(page.locator('.customers-management-row')).toHaveCount(1);
    await expect(page.locator('a[href="/app/customers/' + target.id + '"]')).toContainText(target.email);
  }
  const clear = received(page, { page: '0' });
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  expect((await (await clear).json()).totalElements).toBe(8);
  const next = received(page, { page: '1' });
  await pages.getByRole('button', { name: 'Next', exact: true }).click();
  await next;
  const product = received(page, { product: target.product.id, page: '0' });
  await page.getByLabel('Filter by product', { exact: true }).selectOption(target.product.id);
  expect(await (await product).json()).toMatchObject({ number: 0, totalElements: 1, content: [{ id: target.id }] });
  for (const [label, value, query] of [
    ['Filter by relationship status', 'buyer', { status: 'buyer' }],
    ['Filter by membership state', 'none', { membership: 'none' }],
  ] as const) {
    const filtered = received(page, { ...query, product: target.product.id, page: '0' });
    await page.getByLabel(label, { exact: true }).selectOption(value);
    const response = await filtered;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ number: 0, totalElements: 1, content: [{ id: target.id }] });
  }
  const reset = received(page, { page: '0', sort: 'last-activity-desc' });
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  expect((await (await reset).json()).totalElements).toBe(8);
  await expect(page.getByLabel('Filter by product', { exact: true })).toHaveValue('all');
  await expect(page.getByLabel('Filter by membership state', { exact: true })).toHaveValue('all');
});
