import { accounts, browserLogin, expect, test } from '../fixtures';
import { managementCatalog } from '../management-fixtures';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';
let fixture: Awaited<ReturnType<typeof managementCatalog>>;
const b2 = { tag: '@B2' };
test.beforeAll(async ({ session }) => { fixture = await managementCatalog(session); });
const rows = '.products-management-row';
const titles = '.products-management-row__title';
const summaryPath = '/api/products';
const idsInOrder = async (order: string) => JSON.parse(await readDatabase(`
  SELECT json_agg(id::text ORDER BY ${order}) FROM (
    SELECT id,name,created_at,updated_at FROM course_products WHERE user_id = ${uuid(fixture.ownerId)}
    UNION ALL SELECT id,name,created_at,updated_at FROM download_products WHERE user_id = ${uuid(fixture.ownerId)}
    UNION ALL SELECT id,name,created_at,updated_at FROM consultation_products WHERE user_id = ${uuid(fixture.ownerId)}
    UNION ALL SELECT id,name,created_at,updated_at FROM membership_products WHERE user_id = ${uuid(fixture.ownerId)}
  ) p`)) as string[];

test('PROD-001 creator-management-list-matches-all-supported-type-status-price-and-date-records', b2, async ({ page }) => {
  await browserLogin(page, fixture.owner.email);
  await page.goto('/app/products');
  await expect(page.locator(rows)).toHaveCount(12);
  const expected = new Map(fixture.summaries.map((product) => [product.title, product]));
  for (const [title, product] of expected) {
    const row = page.locator(rows).filter({ has: page.getByRole('link', { name: 'Open ' + title + ' product overview', exact: true }) });
    await expect(row.locator('.products-status-badge')).toHaveText(product.status === 'PUBLISHED' ? 'Published' : product.status === 'HIDDEN' ? 'Hidden' : 'Draft');
    const price = product.price == null ? 'Price not set' : product.price === 0 ? 'Free'
      : '€' + (Number.isInteger(product.price) ? product.price.toFixed(0) : product.price.toFixed(2))
        + (product.billingInterval === 'MONTH' ? ' / month' : product.billingInterval === 'YEAR' ? ' / year' : '');
    await expect(row.locator('.products-management-row__price')).toHaveText(price);
    const type = product.type === 'COURSE' ? 'Course' : product.type === 'DOWNLOAD' ? 'Download' : product.type === 'CONSULTATION' ? 'Consultation' : 'Membership';
    await expect(row.locator('.products-management-row__type')).toContainText(type);
    const date = product.updatedAt ?? product.createdAt;
    await expect(row.locator('time')).toHaveAttribute('datetime', new Date(date.endsWith('Z') ? date : date + 'Z').toISOString());
  }
  const product = fixture.summaries.find(({ type }) => type === 'MEMBERSHIP')!;
  await page.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products/' + product.id);
  await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
});

test('PROD-002 creator-refinements-all-types-visible-statuses-sorts-and-clear-are-read-only', b2, async ({ page }) => {
  await browserLogin(page, fixture.owner.email);
  await page.goto('/app/products');
  await expect(page.locator(rows)).toHaveCount(12);
  let writes = 0;
  page.on('request', (request) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/products')) writes++; });
  for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
    await page.getByLabel('Filter by product type', { exact: true }).selectOption(type);
    for (const status of ['DRAFT', 'PUBLISHED']) {
      await page.getByLabel('Filter by product status', { exact: true }).selectOption(status);
      const expected = fixture.summaries.filter((product) => product.type === type && product.status === status).map(({ title }) => title).sort();
      await expect.poll(async () => (await page.locator(titles).allTextContents()).sort()).toEqual(expected);
      await expect(page.locator('.products-collection-meta')).toContainText(String(expected.length) + (expected.length === 1 ? ' product' : ' products'));
    }
    await page.getByLabel('Filter by product status', { exact: true }).selectOption('all');
  }
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  for (const [sort, sql] of [['updated-desc', 'updated_at DESC NULLS LAST'], ['created-desc', 'created_at DESC'], ['created-asc', 'created_at ASC'], ['name-asc', 'name ASC'], ['name-desc', 'name DESC']]) {
    await page.getByLabel('Sort products', { exact: true }).selectOption(sort);
    const expectedIds = await idsInOrder(sql);
    await expect(page.locator(titles)).toHaveText(expectedIds.map((id) => fixture.summaries.find((product) => product.id === id)!.title));
  }
  await page.getByRole('textbox', { name: 'Search products', exact: true }).fill('  MONTHLY mEmBeRsHiP  ');
  await expect(page.locator(titles)).toHaveText(['QA management K monthly Membership']);
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.locator(rows)).toHaveCount(12);
  expect(writes).toBe(0);
  for (const [id, snapshot] of fixture.snapshots) expect(await (await page.request.get('/api/products/' + id)).json()).toEqual(snapshot);
});

test('PROD-003 empty-owner-search-miss-and-filter-miss-have-distinct-recovery', b2, async ({ page, session }) => {
  const empty = await reportingCreator(await session(), await session(accounts.admin), 'empty-products');
  await browserLogin(page, empty.email);
  await page.goto('/app/products');
  await expect(page.getByRole('heading', { name: 'Create your first product', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Product controls', exact: true })).toHaveCount(0);
  await expect(page.locator('.products-collection-meta')).toHaveCount(0);
  await expect(page.locator(rows)).toHaveCount(0);
  await page.locator('.products-state').getByRole('button', { name: '+ Add product', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/app/products/create');
  await browserLogin(page, fixture.owner.email);
  await page.goto('/app/products');
  await page.getByRole('textbox', { name: 'Search products', exact: true }).fill('no-such-management-record');
  await expect(page.getByRole('heading', { name: 'No products match "no-such-management-record".', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await expect(page.locator(rows)).toHaveCount(12);
  await page.getByLabel('Filter by product type', { exact: true }).selectOption('MEMBERSHIP');
  await page.getByLabel('Filter by product status', { exact: true }).selectOption('PUBLISHED');
  await expect(page.getByRole('heading', { name: 'No products match these filters.', exact: true })).toBeVisible();
  await page.locator('.products-state').getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.locator(rows)).toHaveCount(12);
});

test('PROD-004 actual-owner-summary-delay-rejection-and-explicit-retry', { tag: ['@B2', '@controlled'] }, async ({ page }) => {
  await browserLogin(page, fixture.owner.email);
  let first = true; let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/products?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('ownerId') !== fixture.ownerId || !first) { await route.continue(); return; }
    first = false; await held;
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic owner-summary outage"}' });
  });
  await page.goto('/app/products');
  await expect(page.locator('.products-state--loading')).toBeVisible();
  release();
  await expect(page.getByRole('alert')).toContainText('Products could not load');
  const retried = page.waitForResponse((response) => new URL(response.url()).pathname === summaryPath && new URL(response.url()).searchParams.get('ownerId') === fixture.ownerId);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  expect((await retried).status()).toBe(200);
  await expect(page.locator(rows)).toHaveCount(12);
});

test('PROD-005 only-published-rows-offer-public-preview-without-fake-lifecycle-actions', b2, async ({ page }) => {
  await browserLogin(page, fixture.owner.email);
  await page.goto('/app/products');
  await expect(page.locator(rows)).toHaveCount(12);
  for (const product of fixture.summaries) {
    const row = page.locator(rows).filter({ has: page.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }) });
    const menu = row.getByRole('button', { name: 'Open actions for ' + product.title, exact: true });
    if (product.status !== 'PUBLISHED') { await expect(menu).toHaveCount(0); continue; }
    await menu.click();
    await expect(page.getByRole('menuitem')).toHaveText(['Preview']);
    await expect(page.getByRole('menuitem', { name: /delete|duplicate|archive|publish|unpublish/i })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + product.id);
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.locator(rows)).toHaveCount(12);
  }
});
