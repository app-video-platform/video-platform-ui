import type { Page } from '@playwright/test';
import { browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';
import { managementCatalog } from '../management-fixtures';
import { uploadThumbnail } from '../storage';
let fixture: Awaited<ReturnType<typeof managementCatalog>>;
test.beforeAll(async ({ session }) => { fixture = await managementCatalog(session); });
const definition = (page: Page, label: string) => page.locator('.product-overview-grid dt').filter({ hasText: new RegExp('^' + label + '$') }).locator('..').locator('dd');
const selected = (type: string) => fixture.summaries.find((product) => product.type === type && product.status === (type === 'MEMBERSHIP' ? 'DRAFT' : 'PUBLISHED'))!;
for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test('PROD-006 creator-' + type.toLowerCase() + '-read-only-overview-and-normal-editor-preview-landing-navigation', { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(fixture.owner.email);
    const product = selected(type);
    const image = await uploadThumbnail(owner, product.id);
    const before = await (await owner.get('/api/products/' + product.id)).json();
    let writes = 0;
    page.on('request', (request) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/products')) writes++; });
    await browserLogin(page, fixture.owner.email);
    await page.goto('/app/products/' + product.id);
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    expect(await page.locator('.product-overview-hero__thumbnail').getAttribute('src') === image.href).toBe(true);
    await expect(page.locator('.product-overview-page input, .product-overview-page textarea, .product-overview-page select')).toHaveCount(0);
    if (type === 'COURSE' || type === 'DOWNLOAD') {
      const sections = before.details.sections ?? [];
      const summary = page.locator('[aria-label="' + (type === 'COURSE' ? 'Course summary' : 'Download summary') + '"]');
      await expect(summary.locator('article').filter({ has: page.getByText('Sections', { exact: true }) }).locator('strong')).toHaveText(String(sections.length));
      const count = sections.reduce((sum: number, section: { lessons?: unknown[]; files?: unknown[] }) => sum + (type === 'COURSE' ? section.lessons?.length ?? 0 : section.files?.length ?? 0), 0);
      await expect(summary.locator('article').filter({ has: page.getByText(type === 'COURSE' ? 'Lessons' : 'Files', { exact: true }) }).locator('strong')).toHaveText(String(count));
      for (const section of sections) await expect(page.getByRole('heading', { name: section.title, exact: true })).toBeVisible();
    } else if (type === 'CONSULTATION') {
      await expect(definition(page, 'Duration')).toHaveText(String(before.details.durationMinutes) + ' minutes');
      await expect(definition(page, 'Meeting method')).toHaveText('Phone');
    } else {
      await expect(page.getByRole('heading', { name: 'Membership setup', exact: true })).toBeVisible();
      await expect(page.getByText(/Member counts, subscriber access, revenue, and Membership content summaries/)).toBeVisible();
      await expect(page.getByRole('button', { name: /manage members|renew|cancel subscription/i })).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Edit product', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
    await expect(page.locator('input[name="product-name"]')).toHaveValue(product.title);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/' + product.id + '/preview');
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
    await expect(page.locator('input[name="product-name"]')).toHaveValue(product.title);
    await page.getByRole('button', { name: 'Products', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products');
    await page.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }).click();
    await page.getByRole('button', { name: 'Edit landing page', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/' + product.id + '/landing-page');
    await expect(page.getByRole('textbox', { name: 'Marketing description', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Product Overview', exact: true }).click();
    await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
    if (type !== 'MEMBERSHIP') {
      await page.getByRole('button', { name: 'View public page', exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/app/product/' + product.id + '/' + type);
      await expect(page.getByRole('heading', { name: product.title, exact: true })).toBeVisible();
      await page.goBack();
    } else await expect(page.getByRole('button', { name: 'View public page', exact: true })).toHaveCount(0);
    expect(writes).toBe(0);
    expect(await (await owner.get('/api/products/' + product.id)).json()).toEqual(before);
  });
}

test('PROD-007 old-overview-response-cannot-replace-new-id-and-error-retry-clears-old-content', { tag: ['@B2', '@controlled'] }, async ({ page }) => {
  const first = selected('COURSE'); const second = selected('CONSULTATION'); const third = selected('MEMBERSHIP');
  await browserLogin(page, fixture.owner.email);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/products/' + first.id, async (route) => { const response = await route.fetch(); await held; await route.fulfill({ response }); }, { times: 1 });
  const oldRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + first.id);
  await page.goto('/app/products/' + first.id);
  await expect(page.getByRole('status', { name: 'Loading product', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Products', exact: true }).click();
  await page.getByRole('link', { name: 'Open ' + second.title + ' product overview', exact: true }).click();
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  release();
  expect((await oldRead).status()).toBe(200);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('heading', { name: first.title, exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
  await page.route('**/api/products/' + third.id, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic detail outage"}' }), { times: 1 });
  await page.getByRole('button', { name: 'Products', exact: true }).click();
  await page.getByRole('link', { name: 'Open ' + third.title + ' product overview', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Product data is not available yet');
  await expect(page.getByRole('heading', { name: second.title, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('heading', { name: third.title, exact: true })).toBeVisible();
});

test('PROD-007 empty-course-and-download-outlines-have-explicit-copy', { tag: '@B2' }, async ({ page, session }) => {
  const owner = await session(fixture.owner.email);
  const emptyCourse = await createProduct(owner, 'COURSE', 'QA empty Overview Course');
  const sectionId = emptyCourse.details.sections[0].id;
  expect((await owner.delete('/api/products/' + emptyCourse.id + '/sections/' + sectionId, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  const emptyDownload = await createProduct(owner, 'DOWNLOAD', 'QA empty Overview Download');
  await browserLogin(page, fixture.owner.email);
  for (const [id, copy] of [[emptyCourse.id, 'No course sections have been added yet.'], [emptyDownload.id, 'No download sections have been added yet.']]) {
    await page.goto('/app/products/' + id);
    await expect(page.getByText(copy, { exact: true })).toBeVisible();
  }
});

for (const type of ['COURSE', 'DOWNLOAD', 'CONSULTATION', 'MEMBERSHIP']) {
  test('PROD-031 ' + type.toLowerCase() + '-detail-string-summary-number-price-survives-management-reload-and-preview', { tag: '@B2' }, async ({ page }) => {
    const product = selected(type);
    await browserLogin(page, fixture.owner.email);
    const detail = await page.request.get('/api/products/' + product.id);
    expect(detail.status()).toBe(200);
    const before = await detail.json();
    expect(typeof before.price).toBe('string');
    expect(typeof product.price).toBe('number');
    expect(Number(before.price)).toBe(product.price);
    const amount = product.price!;
    const label = '€' + (Number.isInteger(amount) ? amount.toFixed(0) : amount.toFixed(2))
      + (product.billingInterval === 'MONTH' ? ' / month' : product.billingInterval === 'YEAR' ? ' / year' : '');
    await page.goto('/app/products');
    const row = page.locator('.products-management-row').filter({ has: page.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }) });
    await expect(row.locator('.products-management-row__price')).toHaveText(label);
    await row.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }).click();
    await expect(definition(page, 'Price')).toHaveText(label);
    await page.reload();
    await expect(definition(page, 'Price')).toHaveText(label);
    await page.getByRole('button', { name: 'Edit product', exact: true }).click();
    for (const visit of ['open', 'reload']) {
      if (visit === 'reload') await page.reload();
      await page.getByRole('tab', { name: 'Pricing', exact: true }).click();
      await expect(page.locator('input[name="product-price"]')).toHaveValue(String(amount));
      await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
      await expect(page.getByText(type === 'MEMBERSHIP' ? 'Set valid recurring pricing' : type === 'CONSULTATION' ? 'Set a Consultation price' : 'Set valid pricing', { exact: true })).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(page.locator('.product-landing__commerce h2')).toHaveText(label);
    await page.reload();
    await expect(page.locator('.product-landing__commerce h2')).toHaveText(label);
    if (type !== 'MEMBERSHIP') {
      await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
      await page.getByRole('button', { name: 'Products', exact: true }).click();
      await page.getByRole('link', { name: 'Open ' + product.title + ' product overview', exact: true }).click();
      await page.getByRole('button', { name: 'View public page', exact: true }).click();
      await expect(page.locator('.product-landing__commerce h2')).toHaveText(label);
      // Cold public-route reload and stale-ID ownership are tracked by DISC-014.
    }
    expect(await (await page.request.get('/api/products/' + product.id)).json()).toEqual(before);
  });
}
