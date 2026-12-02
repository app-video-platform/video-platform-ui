import { accounts, browserLogin, expect, test } from '../fixtures';
const types = [
  ['COURSE', /Course Multi-lesson/i], ['DOWNLOAD', /Download Files/i],
  ['CONSULTATION', /Consultation.*sessions/i], ['MEMBERSHIP', /Membership/i],
] as const;
const productPost = (url: string, method: string) => new URL(url).pathname === '/api/products' && method === 'POST';
for (const [type, option] of types) {
  test('PROD-009 ' + type.toLowerCase() + '-empty-name-and-pending-button-keyboard-duplicates-do-not-create-extra-drafts', { tag: ['@B2', '@controlled'] }, async ({ page }) => {
    const owner = await browserLogin(page, accounts.creator);
    await page.goto('/app/products/create');
    const button = page.getByRole('button', { name: 'Continue to Product workspace', exact: true });
    await expect(button).toBeDisabled();
    // The current browser form starts with Course selected; the missing-type
    // guard is covered with explicitly invalid controlled props at unit level.
    await expect(page.getByRole('radio', { name: /Course Multi-lesson/i })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('radio', { name: option }).click();
    const input = page.getByRole('textbox', { name: 'Product title', exact: true });
    await input.press('Enter');
    await expect(button).toBeDisabled();
    const title = 'QA pending create ' + type + ' ' + crypto.randomUUID();
    await input.fill(title);
    let writes = 0; let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/products', async (route) => {
      if (!productPost(route.request().url(), route.request().method())) { await route.continue(); return; }
      writes++;
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    const created = page.waitForResponse((response) => productPost(response.url(), response.request().method()));
    await button.dblclick();
    await expect(button).toBeDisabled();
    await input.press('Enter');
    await expect.poll(() => writes).toBe(1);
    release();
    const response = await created;
    expect(response.status()).toBe(201);
    const product = await response.json();
    expect(product).toMatchObject({ type, name: title, status: 'DRAFT', userId: owner.id });
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
    await expect(page.locator('input[name="product-name"]')).toHaveValue(title);
    expect(writes).toBe(1);
  });
  test('PROD-010 ' + type.toLowerCase() + '-whitespace-draft-contract-and-explicit-name-correction', { tag: '@B2' }, async ({ page }) => {
    await browserLogin(page, accounts.creator);
    await page.goto('/app/products/create');
    await page.getByRole('radio', { name: option }).click();
    await page.getByRole('textbox', { name: 'Product title', exact: true }).fill('   ');
    const posted = page.waitForResponse((response) => productPost(response.url(), response.request().method()));
    await page.getByRole('button', { name: 'Continue to Product workspace', exact: true }).click();
    const response = await posted;
    const title = 'QA corrected name ' + type + ' ' + crypto.randomUUID();
    if (type === 'MEMBERSHIP') {
      expect(response.status()).toBe(400);
      await expect(page).toHaveURL((url) => url.pathname === '/app/products/create');
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Product title', exact: true })).toHaveValue('   ');
      await expect(page.getByRole('radio', { name: option })).toHaveAttribute('aria-checked', 'true');
      await page.getByRole('textbox', { name: 'Product title', exact: true }).fill(title);
      const corrected = page.waitForResponse((response) => productPost(response.url(), response.request().method()));
      await page.getByRole('button', { name: 'Continue to Product workspace', exact: true }).click();
      expect((await corrected).status()).toBe(201);
      await expect(page.locator('input[name="product-name"]')).toHaveValue(title);
    } else {
      expect(response.status()).toBe(201);
      const product = await response.json();
      expect(product.name.trim()).toBe('');
      expect(product.status).toBe('DRAFT');
      await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
      await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
      await expect(page.getByText('Add a Product name', { exact: true })).toBeVisible();
      await page.getByRole('tab', { name: 'Basics', exact: true }).click();
      await page.locator('input[name="product-name"]').fill(title);
      const corrected = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + product.id && response.request().method() === 'PATCH');
      await page.getByRole('button', { name: 'Products', exact: true }).click();
      expect((await corrected).status()).toBe(200);
      expect((await (await page.request.get('/api/products/' + product.id)).json()).name).toBe(title);
    }
  });
  test('PROD-010 ' + type.toLowerCase() + '-network-server-errors-retain-form-and-retry-creates-real-draft', { tag: ['@B2', '@controlled'] }, async ({ page }) => {
    await browserLogin(page, accounts.creator);
    await page.goto('/app/products/create');
    await page.getByRole('radio', { name: option }).click();
    const title = 'QA retry create ' + type + ' ' + crypto.randomUUID();
    await page.getByRole('textbox', { name: 'Product title', exact: true }).fill(title);
    let writes = 0;
    await page.route('**/api/products', async (route) => {
      if (!productPost(route.request().url(), route.request().method())) { await route.continue(); return; }
      writes++;
      if (writes === 1) await route.abort('failed');
      else if (writes === 2) await route.fulfill({ status: 422, contentType: 'application/json', body: '{"message":"Synthetic creation rejection"}' });
      else await route.continue();
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await page.getByRole('button', { name: 'Continue to Product workspace', exact: true }).click();
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/app/products/create');
      await expect(page.getByRole('textbox', { name: 'Product title', exact: true })).toHaveValue(title);
      await expect(page.getByRole('radio', { name: option })).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByRole('button', { name: 'Continue to Product workspace', exact: true })).toBeEnabled();
      expect(writes).toBe(attempt);
    }
    const created = page.waitForResponse((response) => productPost(response.url(), response.request().method()));
    await page.getByRole('button', { name: 'Continue to Product workspace', exact: true }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const product = await response.json();
    expect(product).toMatchObject({ name: title, type, status: 'DRAFT' });
    await expect(page).toHaveURL((url) => url.pathname === '/app/products/edit/' + product.id);
    await expect(page.locator('input[name="product-name"]')).toHaveValue(title);
    expect(writes).toBe(3);
  });
}
