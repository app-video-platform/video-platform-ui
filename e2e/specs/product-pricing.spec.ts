import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyConsultation, test } from '../fixtures';
import { readDatabase, uuid } from '../postgres';

const mockInspection = process.env.QA_UI_MOCKS === '1';
test(`PROD-032 inspection-flag-${mockInspection ? 'enabled' : 'disabled'}-affects-only-missing-recurring-metadata`,
  { tag: ['@B2', '@controlled'] }, async ({ session, page }) => {
    const owner = await session(accounts.creator);
    const headers = await csrfHeaders(owner);
    const sparse = await createProduct(owner, 'MEMBERSHIP', 'Inspection Membership summary');
    const complete = await createProduct(owner, 'MEMBERSHIP', 'Yearly Membership summary');
    for (const product of [sparse, complete]) {
      expect((await owner.patch('/api/products/' + product.id, {
        headers, data: { price: '39.00', billingInterval: 'YEAR' },
      })).status()).toBe(200);
    }
    await browserLogin(page, accounts.creator);
    let reshaped = false;
    await page.route(url => url.pathname === '/api/products'
      && url.searchParams.has('ownerId'), async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const rows = (await response.json()) as Array<Record<string, unknown>>;
      for (const row of rows) {
        if (row.id === sparse.id) {
          delete row.pricingModel;
          delete row.billingInterval;
          reshaped = true;
        }
      }
      await route.fulfill({ response, json: rows });
    });
    await page.goto('/app/products');
    const priceFor = (name: string) => page.locator('.products-management-row').filter({
      has: page.getByRole('link', { name: 'Open ' + name + ' product overview', exact: true }),
    }).locator('.products-management-row__price');
    await expect(priceFor(sparse.name)).toHaveText(mockInspection ? '€39 / month' : '€39');
    await expect(priceFor(complete.name)).toHaveText('€39 / year');
    expect(reshaped).toBe(true);
    expect(await (await owner.get('/api/products/' + sparse.id)).json())
      .toMatchObject({ pricingModel: 'RECURRING', billingInterval: 'YEAR' });
  });

for (const type of ['COURSE', 'DOWNLOAD'] as const) {
  test(`PROD-017 ${type.toLowerCase()}-free-one-time-and-free-again-persist-across-reload`, { tag: '@B2' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, type, `Pricing switch ${type}`);
    const path = `/api/products/${product.id}`;
    const workspace = `/app/products/edit/${product.id}`;
    const open = async () => {
      await page.goto(workspace);
      await page.getByRole('tab', { name: 'Pricing', exact: true }).click();
    };
    const persist = async (expectedPrice: number) => {
      await page.getByRole('button', { name: 'Products', exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === '/app/products');
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      const data = await response.json();
      expect(data).toMatchObject({ pricingModel: 'ONE_TIME', currency: 'EUR' });
      expect(data.billingInterval ?? null).toBeNull();
      expect(data.price === 'free' ? 0 : Number(data.price)).toBe(expectedPrice);
      await open();
    };
    const radio = (value: string) => page.locator('label.radio').filter({ has: page.locator(`input[value="${value}"]`) });
    await browserLogin(page, accounts.creator);
    await open();
    await radio('FREE').click();
    await persist(0);
    await expect(page.getByText(/is free\.$/)).toBeVisible();
    await radio('ONE_TIME').click();
    await page.locator('[name="product-price"]').fill('19.75');
    await persist(19.75);
    await expect(page.locator('[name="product-price"]')).toHaveValue('19.75');
    await expect(page.getByText('€19.75 one-time payment.', { exact: true })).toBeVisible();
    await radio('FREE').click();
    await persist(0);
    await expect(page.getByText(/is free\.$/)).toBeVisible();
    await expect(page.locator('[name="product-price"]')).toHaveCount(0);
  });
}

test('PROD-018 consultation-only-one-time-and-positive-price-clears-readiness-blocker', { tag: '@B2' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const product = await readyConsultation(owner, 'Consultation pricing boundary', '25.00');
  await browserLogin(page, accounts.creator);
  await page.goto(`/app/products/edit/${product.id}`);
  const pricing = page.getByRole('tab', { name: 'Pricing', exact: true });
  const readiness = page.getByRole('tab', { name: 'Readiness', exact: true });
  await pricing.click();
  await expect(page.locator('input[name="product-pricing-model"]')).toHaveCount(1);
  await expect(page.locator('input[name="product-pricing-model"]')).toHaveValue('ONE_TIME');
  for (const invalid of ['', '0', '-1']) {
    await page.locator('[name="product-price"]').fill(invalid);
    await expect(page.getByText('Enter a valid price amount.', { exact: true })).toBeVisible();
    await readiness.click();
    await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toHaveCount(0);
    await pricing.click();
  }
  await page.locator('[name="product-price"]').fill('29.50');
  await readiness.click();
  await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
  const response = await owner.get(`/api/products/${product.id}`);
  expect(response.status()).toBe(200);
  const saved = await response.json();
  expect(saved).toMatchObject({ status: 'PUBLISHED', pricingModel: 'ONE_TIME', currency: 'EUR' });
  expect(Number(saved.price)).toBe(29.5);
});

test('PROD-019 membership-monthly-and-yearly-price-persist-without-commerce', { tag: '@B2' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const product = await createProduct(owner, 'MEMBERSHIP', 'Recurring pricing fixture');
  await browserLogin(page, accounts.creator);
  const path = `/api/products/${product.id}`;
  const open = async () => {
    await page.goto(`/app/products/edit/${product.id}`);
    await page.getByRole('tab', { name: 'Pricing', exact: true }).click();
    await expect(page.locator('input[name="product-pricing-model"]')).toHaveCount(1);
    await expect(page.locator('input[name="product-pricing-model"]')).toHaveValue('RECURRING');
  };
  await open();
  for (const [interval, price, period] of [['MONTH', '11.25', 'month'], ['YEAR', '99.50', 'year']]) {
    const radio = page.locator('label.radio').filter({ has: page.locator(`input[value="${interval}"]`) });
    await radio.click();
    await page.getByLabel('Membership price', { exact: true }).fill(price);
    await page.getByRole('button', { name: 'Products', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/products');
    const response = await owner.get(path);
    expect(response.status()).toBe(200);
    const saved = await response.json();
    expect(saved).toMatchObject({ pricingModel: 'RECURRING', currency: 'EUR', billingInterval: interval, status: 'DRAFT' });
    expect(Number(saved.price)).toBe(Number(price));
    await open();
    await expect(radio.locator('input')).toBeChecked();
    await expect(page.getByLabel('Membership price', { exact: true })).toHaveValue(String(Number(price)));
    await expect(page.getByText(`€${price} every ${period}.`, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
  }
  expect(await readDatabase(`SELECT count(*) FROM commerce_order_items WHERE product_id = ${uuid(product.id)}`)).toBe('0');
  expect(await readDatabase(`SELECT count(*) FROM product_entitlements WHERE product_id = ${uuid(product.id)}`)).toBe('0');
});
