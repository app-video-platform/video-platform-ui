import type { Locator, Page } from '@playwright/test';
import { accounts, browserLogin, checkout, createProduct, csrfHeaders, expect, publish, readyCourse, test } from '../fixtures';

const b8 = { tag: '@B8' };

async function checkDrawerFocus(page: Page, trigger: Locator, dialog: Locator, lastControl: Locator, name?: RegExp) {
  const bodyOverflow = () => page.evaluate(() => document.body.style.overflow);
  const initialOverflow = await bodyOverflow();
  const close = dialog.getByRole('button', { name: 'Close drawer', exact: true });
  const open = async () => {
    await trigger.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(close).toBeFocused();
    expect(await bodyOverflow()).toBe('hidden');
  };
  const restored = async () => {
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await bodyOverflow()).toBe(initialOverflow);
  };
  await open();
  await expect(lastControl).toBeVisible();
  if (name) await expect(dialog).toHaveAccessibleName(name);
  await page.keyboard.press('Shift+Tab');
  await expect(lastControl).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await restored();
  await open();
  await dialog.locator('..').locator('.drawer-overlay').click({ position: { x: 10, y: 100 } });
  await restored();
  await open();
  await close.click();
  await restored();
}

for (const surface of ['sales-filters', 'sales-order', 'storefront-customization'] as const) {
  test(`UX-004 ${surface}-drawer-traps-restores-focus-and-locks-scroll`, b8, async ({ page, session }) => {
    await page.setViewportSize({ width: 600, height: 900 });
    if (surface === 'storefront-customization') {
      await browserLogin(page, accounts.creator);
      await page.goto('/app/storefront');
      const dialog = page.getByRole('dialog', { name: 'Customize', exact: true });
      const typography = dialog.getByRole('group', { name: 'Typography', exact: true });
      await checkDrawerFocus(page, page.getByRole('button', { name: 'Customize Storefront', exact: true }),
        dialog, typography.getByRole('button').last());
    } else {
      const owner = await session(accounts.creator);
      const product = await publish(owner, (await readyCourse(owner, 'Drawer keyboard paid fixture ' + surface, '31.00')).id);
      const order = await checkout(await session(accounts.buyer), [product.id]);
      expect(order.status).toBe('PAID');
      await browserLogin(page, accounts.creator);
      await page.goto('/app/sales');
      if (surface === 'sales-filters') {
        const dialog = page.getByRole('dialog', { name: 'Filters', exact: true });
        await checkDrawerFocus(page, page.getByRole('button', { name: 'Filters', exact: true }),
          dialog, dialog.getByRole('combobox', { name: 'Sort orders', exact: true }));
      } else {
        const dialog = page.getByRole('dialog');
        await checkDrawerFocus(page, page.getByRole('button', { name: `Open ${order.orderId} order detail`, exact: true }),
          dialog, dialog.getByRole('link', { name: 'View product overview', exact: true }),
          new RegExp('^Order #' + order.orderId));
      }
    }
  });
}

for (const dismissal of ['escape', 'header-close'] as const) {
  test(`UX-005 sales-history-overlap-preserves-names-and-stack-focus-with-${dismissal}`, b8,
    async ({ page, session }) => {
      await page.setViewportSize({ width: 600, height: 900 });
      const owner = await session(accounts.creator);
      const product = await publish(owner, (await readyCourse(owner, 'Stacked Sales drawers ' + dismissal, '31.00')).id);
      const order = await checkout(await session(accounts.buyer), [product.id]);
      expect(order.status).toBe('PAID');
      await browserLogin(page, accounts.creator);
      await page.goto('/app/sales');
      const overflow = () => page.evaluate(() => document.body.style.overflow);
      const baselineOverflow = await overflow();
      const orderOpener = page.getByRole('button', { name: `Open ${order.orderId} order detail`, exact: true });
      const filtersOpener = page.getByRole('button', { name: 'Filters', exact: true });
      const details = page.getByRole('dialog', { name: new RegExp('^Order #' + order.orderId) });
      const filters = page.getByRole('dialog', { name: 'Filters', exact: true });
      const close = (dialog: Locator) => dialog.getByRole('button', { name: 'Close drawer', exact: true });
      await orderOpener.press('Enter');
      await expect(details).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(orderOpener).toBeFocused();
      await expect(details).toHaveCount(0);
      await filtersOpener.press('Enter');
      await expect(close(filters)).toBeFocused();
      const filterTitle = await filters.getAttribute('aria-labelledby');
      await page.goBack();
      await expect(page).toHaveURL(url => url.searchParams.get('order') === order.orderId);
      await expect(details).toBeVisible();
      const orderTitle = await details.getAttribute('aria-labelledby');
      expect(orderTitle).not.toBe(filterTitle);
      await expect(page.locator('.drawer-layer[inert][aria-hidden="true"]'))
        .toContainText('Filters');
      await expect(filters).toHaveCount(0);
      await expect(close(details)).toBeFocused();
      expect(await overflow()).toBe('hidden');
      await page.keyboard.press('Shift+Tab');
      await expect(details.getByRole('link', { name: 'View product overview', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(close(details)).toBeFocused();
      if (dismissal === 'escape') await page.keyboard.press('Escape');
      else await close(details).click();
      await expect(details).toHaveCount(0);
      await expect(close(filters)).toBeFocused();
      expect(await overflow()).toBe('hidden');
      await close(filters).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(filtersOpener).toBeFocused();
      expect(await overflow()).toBe(baselineOverflow);
    });
}

async function checkDismissal(page: Page, trigger: Locator, panel: Locator, keyboardAction: Locator) {
  const reportsExpanded = (await trigger.getAttribute('aria-expanded')) !== null;
  await trigger.press('Enter');
  await expect(panel).toBeVisible();
  if (reportsExpanded) await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(keyboardAction).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  if (reportsExpanded) await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Space');
  await expect(panel).toBeVisible();
  await page.locator('body').click({ position: { x: 4, y: 4 } });
  await expect(panel).toHaveCount(0);
  if (reportsExpanded) await expect(trigger).toHaveAttribute('aria-expanded', 'false');
}

test('UX-006 marketplace-account-cart-and-wishlist-keyboard-dismissal', b8, async ({ page }) => {
  await browserLogin(page, accounts.buyer);
  await page.goto('/app/library/all-products');
  const menu = page.locator('nav.top-navbar');
  for (const [name, selector, action] of [
    ['Open shopping cart', '.shopping-cart-dropdown-panel', 'Go to checkout'],
    ['Open wishlist', '.wishlist-dropdown-panel', 'Go to wishlist'],
  ]) {
    const panel = menu.locator(selector);
    await checkDismissal(page, menu.getByRole('button', { name, exact: true }), panel,
      panel.getByRole('button', { name: action, exact: true }));
  }
  const account = menu.locator('.account-dropdown-panel');
  await checkDismissal(page, menu.locator('button.user-profile-button'), account,
    account.getByRole('button').first());
  await expect(page).toHaveURL(/\/app\/library\/all-products$/);
});

test('UX-006 creator-published-product-overflow-keyboard-dismissal', b8, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const name = 'Keyboard overflow Product';
  await publish(owner, (await readyCourse(owner, name)).id);
  await browserLogin(page, accounts.creator);
  await page.goto('/app/products');
  const menu = page.locator('.products-row-menu');
  await checkDismissal(page, page.getByRole('button', { name: 'Open actions for ' + name, exact: true }),
    menu, menu.getByRole('menuitem', { name: 'Preview', exact: true }));
  await expect(page).toHaveURL(/\/app\/products$/);
});

for (const [role, email] of [['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`UX-007 ${role}-settings-tabs-select-by-enter-and-expose-current-keyboard-semantics`, b8, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings');
    const tablist = page.getByRole('tablist');
    const panel = page.getByRole('tabpanel');
    for (const [label, slug] of [['Profile', 'profile'], ['Account', 'account'], ['Subscriptions', 'subscriptions'],
      ['Payment Methods', 'payment'], ['Calendar', 'calendar'], ['Privacy', 'privacy'], ['Notifications', 'notifications']]) {
      const tab = tablist.getByRole('tab', { name: label, exact: true });
      await tab.press('Enter');
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(tablist.getByRole('tab', { selected: true })).toHaveCount(1);
      await expect(panel).toBeVisible();
      await expect(page).toHaveURL(url => url.searchParams.get('tab') === slug);
    }
    const selected = tablist.getByRole('tab', { selected: true });
    // Record the shared tab component's current limitations separately from activation.
    expect(await selected.getAttribute('aria-controls')).toBeNull();
    expect(await panel.getAttribute('aria-labelledby')).toBeNull();
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      await selected.press(key);
      await expect(selected).toBeFocused();
      await expect(selected).toHaveAttribute('aria-selected', 'true');
    }
    await tablist.getByRole('tab', { name: 'Profile', exact: true }).click();
    await expect(tablist.getByRole('tab', { name: 'Profile', selected: true })).toBeVisible();
  });
}

test('UX-007 course-workspace-tabs-activate-and-link-to-the-current-panel', b8, async ({ page, session }) => {
  const course = await readyCourse(await session(accounts.creator), 'Keyboard workspace Course');
  await browserLogin(page, accounts.creator);
  await page.goto('/app/products/edit/' + course.id);
  const tabs = page.getByRole('tablist');
  await expect(tabs).toHaveAttribute('aria-orientation', 'vertical');
  for (const name of ['Basics', 'Pricing', 'Curriculum', 'Media', 'Readiness']) {
    const tab = tabs.getByRole('tab', { name, exact: true });
    await tab.press('Enter');
    const panel = page.getByRole('tabpanel', { name, exact: true });
    await expect(panel).toBeVisible();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', { selected: true })).toHaveCount(1);
    expect(await tab.getAttribute('aria-controls')).toBe(await panel.getAttribute('id'));
    expect(await panel.getAttribute('aria-labelledby')).toBe(await tab.getAttribute('id'));
  }
});

for (const width of [375, 768, 1024, 1440]) {
  test(`UX-009 creator-product-row-filters-and-actions-at-${width}px`, b8, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const name = 'Responsive Product with a long title for narrow layouts ' + width;
    const product = await publish(owner, (await readyCourse(owner, name, '12.50')).id);
    await page.setViewportSize({ width, height: 900 });
    await browserLogin(page, accounts.creator);
    await page.goto('/app/products');
    await page.getByLabel('Filter by product type', { exact: true }).selectOption('COURSE');
    await page.getByLabel('Filter by product status', { exact: true }).selectOption('PUBLISHED');
    const overview = page.getByRole('link', { name: 'Open ' + name + ' product overview', exact: true });
    const row = page.locator('.products-management-row').filter({ has: overview });
    await expect(row.getByText('Published', { exact: true })).toBeVisible();
    await expect(row.getByText('€12.50', { exact: true })).toBeVisible();
    await expect(row.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}/);
    await expect(row.locator('time')).toHaveAttribute('title', /\S+/);
    const actions = row.getByRole('button', { name: 'Open actions for ' + name, exact: true });
    const bounds = await actions.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await actions.click();
    await expect(row.getByRole('menuitem', { name: 'Preview' })).toBeVisible();
    await page.keyboard.press('Escape');
    await overview.click();
    await expect(page).toHaveURL(url => url.pathname === '/app/products/' + product.id);
  });
}

test('UX-009 free-and-recurring-rows-retain-status-and-actions-at-all-widths', b8, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const hidden = await readyCourse(owner, 'Hidden Free Course with a long title for narrow layouts');
  const recurring = await createProduct(owner, 'MEMBERSHIP', 'Draft Membership with a long title for narrow layouts');
  const headers = await csrfHeaders(owner);
  expect((await owner.patch('/api/products/' + hidden.id, { headers, data: { status: 'HIDDEN' } })).status()).toBe(200);
  expect((await owner.patch('/api/products/' + recurring.id, {
    headers, data: { price: '19.00', billingInterval: 'MONTH' },
  })).status()).toBe(200);
  await browserLogin(page, accounts.creator);
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [product, filter, statusLabel, price] of [
      [hidden, 'all', 'Hidden', 'Free'], [recurring, 'DRAFT', 'Draft', '€19 / month'],
    ] as const) {
      await page.goto('/app/products');
      await page.getByLabel('Filter by product status', { exact: true }).selectOption(filter);
      const overview = page.getByRole('link', { name: 'Open ' + product.name + ' product overview', exact: true });
      const row = page.locator('.products-management-row').filter({ has: overview });
      await expect(row.getByText(statusLabel, { exact: true })).toBeVisible();
      await expect(row.getByText(price, { exact: true })).toBeVisible();
      await expect(row.locator('time')).toHaveAttribute('title', /\S+/);
      await expect(row.getByRole('button', { name: 'Open actions for ' + product.name, exact: true })).toHaveCount(0);
      await expect.poll(async () => {
        const bounds = await overview.boundingBox();
        return !!bounds && bounds.x >= 0 && bounds.x + bounds.width <= width;
      }).toBe(true);
      await overview.click();
      await expect(page).toHaveURL(url => url.pathname === '/app/products/' + product.id);
    }
  }
});
