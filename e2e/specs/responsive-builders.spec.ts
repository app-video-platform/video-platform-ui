import { accounts, browserLogin, csrfHeaders, expect, profile, publish, readyCourse, test } from '../fixtures';

const b8 = { tag: '@B8' };

test('UX-001 creator-sidebar-retains-context-across-routes-and-resets-on-products-reload', b8, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const name = 'Sidebar context Product';
  const product = await readyCourse(owner, name);
  await page.setViewportSize({ width: 1440, height: 900 });
  await browserLogin(page, accounts.creator);
  await page.goto('/app/products');
  const sidebar = page.getByRole('navigation', { name: 'Creator navigation', exact: true });
  const expand = sidebar.getByRole('button', { name: 'Expand sidebar', exact: true });
  const collapse = sidebar.getByRole('button', { name: 'Collapse sidebar', exact: true });
  const account = sidebar.getByRole('button', { name: /^Open account menu for / });
  const products = sidebar.getByRole('link', { name: 'Products', exact: true });
  for (const width of [1023, 1025, 1279, 1281]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(sidebar).toBeVisible();
    await expect(account).toBeVisible();
    await expect(products).toHaveAttribute('aria-current', 'page');
    if (width <= 1024) {
      await expect(collapse).toBeHidden();
      await expect(sidebar).toHaveCSS('width', '76px');
      await expect(products.getByText('Products', { exact: true })).toBeHidden();
      continue;
    }
    await collapse.click();
    await expect(expand).toBeVisible();
    await expect(account).toHaveAttribute('title', /^Open account menu for /);
    await expand.click();
    await expect(collapse).toBeVisible();
  }
  await sidebar.getByRole('link', { name: 'Storefront', exact: true }).click();
  await expect(expand).toBeVisible();
  await products.click();
  await expect(expand).toBeVisible();
  await page.reload();
  await expect(collapse).toBeVisible();
  await page.getByRole('link', { name: 'Open ' + name + ' product overview', exact: true }).click();
  await page.getByRole('button', { name: 'Edit landing page', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/products/' + product.id + '/landing-page');
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(collapse).toBeVisible();
  await page.reload();
  await expect(expand).toBeVisible();
});

test('UX-013 storefront-customization-moves-to-drawer-and-saves-across-640px', b8, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const identity = await profile(owner);
  const endpoint = '/api/creator/storefront';
  const settings = await owner.patch(endpoint, { headers: await csrfHeaders(owner), data: {
    productOrderIds: [], featuredProductId: null, theme: { appearance: 'DARK', accentColor: '#224488', typography: 'MODERN' },
  } });
  expect(settings.status()).toBe(200);
  await browserLogin(page, accounts.creator);
  await page.setViewportSize({ width: 641, height: 900 });
  await page.goto('/app/storefront');
  await page.getByRole('button', { name: 'Customize Storefront', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Customize Storefront' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.setViewportSize({ width: 640, height: 900 });
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await drawer.getByRole('button', { name: 'Light', exact: true }).click();
  await drawer.getByRole('button', { name: 'Close drawer', exact: true }).click();
  const response = page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'PATCH');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Reset changes', exact: true })).toBeDisabled();
  await page.goto('/app/store/' + identity.id);
  await expect(page.locator('article.storefront-public')).toHaveClass(/storefront-public--light/);
});

test('UX-013 product-landing-controls-move-to-drawer-and-save-at-768px', b8, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const product = await publish(owner, (await readyCourse(owner, 'Responsive Landing Product')).id);
  await browserLogin(page, accounts.creator);
  await page.setViewportSize({ width: 769, height: 900 });
  await page.goto('/app/products/' + product.id + '/landing-page');
  const inline = page.getByRole('complementary', { name: 'Landing page controls' });
  await expect(inline.getByLabel('Marketing description', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(inline).toBeHidden();
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  const value = 'Saved at the builder breakpoint';
  await drawer.getByLabel('Marketing description', { exact: true }).fill(value);
  await drawer.getByRole('checkbox', { name: 'About', exact: true }).check();
  await drawer.getByRole('button', { name: 'Close drawer', exact: true }).click();
  const endpoint = '/api/creator/products/' + product.id + '/landing-page';
  const response = page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'PATCH');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'View public page', exact: true }).click();
  await expect(page.getByText(value, { exact: true })).toBeVisible();
});
