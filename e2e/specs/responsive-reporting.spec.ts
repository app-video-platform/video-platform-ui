import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { accounts, browserLogin, checkout, expect, publish, readyCourse, test, verifiedAccount } from '../fixtures';
import { withNativeZoom } from '../native-zoom';

const b8 = { tag: '@B8' };

async function purchase(owner: APIRequestContext, buyer: APIRequestContext, name: string) {
  const product = await publish(owner, (await readyCourse(owner, name, '12.50')).id);
  const order = await checkout(buyer, [product.id]);
  expect(order.status).toBe('PAID');
  return { product, order };
}

async function atReportingSizes(nativeZoom: boolean, page: Page, baseURL: string, testInfo: TestInfo, verify: (page: Page) => Promise<void>) {
  const signedIn = async (target: Page) => {
    await browserLogin(target, accounts.creator);
    await verify(target);
  };
  if (nativeZoom) {
    await withNativeZoom(baseURL, testInfo, signedIn);
    return;
  }
  await browserLogin(page, accounts.creator);
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await verify(page);
  }
}

for (const nativeZoom of [false, true]) {
  const name = nativeZoom ? 'UX-010 customer-card-and-detail-at-native-200-percent-zoom' : 'UX-010 customer-card-and-detail-preserve-purchase-and-access-across-widths';
  test(name, b8, async ({ page, session, baseURL }, testInfo) => {
    const owner = await session(accounts.creator);
    const buyer = await session();
    const { id, email } = await verifiedAccount(buyer, 'responsive-customer');
    const title = 'Responsive customer purchase';
    await purchase(owner, buyer, title);
    await atReportingSizes(nativeZoom, page, baseURL!, testInfo, async page => {
      await page.goto('/app/customers');
      const identity = page.locator('a[href="/app/customers/' + id + '"]');
      const row = page.locator('article.customers-management-row').filter({ has: identity });
      await expect(identity.getByText(email, { exact: true })).toBeVisible();
      await expect(row.getByText('Buyer', { exact: true })).toBeVisible();
      await expect(row.getByText('€12.50', { exact: true })).toBeVisible();
      await expect(row.locator('.customers-management-row__products')).toBeVisible();
      await expect(row.locator('.customers-management-row__activity')).toBeVisible();
      await identity.press('Enter');
      const tabs = page.getByRole('tablist', { name: 'Customer detail sections' });
      for (const name of ['Overview', 'Purchases', 'Access', 'Notes']) {
        const tab = tabs.getByRole('tab', { name, exact: true });
        await tab.press('Enter');
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        const panel = page.getByRole('tabpanel', { name, exact: true });
        await expect(panel).toBeVisible();
        expect(await tab.getAttribute('aria-controls')).toBe(await panel.getAttribute('id'));
        if (name === 'Purchases' || name === 'Access') await expect(panel.getByRole('heading', { name: title })).toBeVisible();
      }
    });
  });
}

test('UX-011 sales-filters-persist-through-resize-and-keep-keyboard-order-detail', b8, async ({ page, session }) => {
  const title = 'Responsive sales order';
  const { product, order } = await purchase(await session(accounts.creator), await session(accounts.buyer), title);
  await page.setViewportSize({ width: 1440, height: 900 });
  await browserLogin(page, accounts.creator);
  await page.goto('/app/sales');
  const openOrder = page.getByRole('button', { name: 'Open ' + order.orderId + ' order detail' });
  await expect(openOrder).toBeVisible();
  const desktop = page.locator('.sales-toolbar__desktop-filters');
  await desktop.getByLabel('Filter orders by status').selectOption('paid');
  await page.setViewportSize({ width: 375, height: 900 });
  await page.getByRole('button', { name: 'Filters (1)', exact: true }).press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Filters' });
  await expect(drawer.getByLabel('Filter orders by status')).toHaveValue('paid');
  await drawer.getByLabel('Filter orders by product').selectOption(product.id);
  await drawer.getByRole('button', { name: 'Close drawer' }).click();
  await expect(page.getByRole('button', { name: 'Filters (2)', exact: true })).toBeVisible();
  await openOrder.press('Enter');
  await expect(page.getByRole('dialog').getByText('Order #' + order.orderId, { exact: true })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close drawer' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(desktop.getByLabel('Filter orders by status')).toHaveValue('paid');
  await expect(desktop.getByLabel('Filter orders by product')).toHaveValue(product.id);
  await expect(openOrder).toBeVisible();
});

for (const nativeZoom of [false, true]) {
  const name = nativeZoom ? 'UX-012 dashboard-and-analytics-keyboard-chart-controls-at-native-200-percent-zoom' : 'UX-012 dashboard-and-analytics-keep-visible-metrics-and-text-insights-across-widths';
  test(name, b8, async ({ page, session, baseURL }, testInfo) => {
    const title = 'Responsive reporting metrics';
    const owner = await session(accounts.creator);
    const revenueAfterPurchase = async (path: string) => {
      const response = await owner.get(path);
      expect(response.status()).toBe(200);
      const { metrics } = await response.json() as { metrics: Array<{ id: string; value: string }> };
      const prior = metrics.find(metric => metric.id === 'revenue')?.value;
      expect(prior).toMatch(/^EUR [\d,]+(?:\.\d{2})?$/);
      const nextAmount = Number(prior!.slice(4).replaceAll(',', '')) + 12.50;
      return 'EUR ' + new Intl.NumberFormat('en-US', {
        minimumFractionDigits: Number.isInteger(nextAmount) ? 0 : 2,
        maximumFractionDigits: 2,
      }).format(nextAmount);
    };
    const dashboardRevenue = await revenueAfterPurchase('/api/creator/dashboard/summary');
    const analyticsRevenue = await revenueAfterPurchase('/api/creator/analytics/overview');
    await purchase(owner, await session(accounts.buyer), title);
    await atReportingSizes(nativeZoom, page, baseURL!, testInfo, async page => {
      await page.goto('/app');
      await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Business metrics' }).getByText(dashboardRevenue, { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Top products', exact: true })).toBeVisible();
      await page.goto('/app/analytics');
      await expect(page.getByRole('region', { name: 'Business metrics' }).getByText(analyticsRevenue, { exact: true })).toBeVisible();
      const modes = page.getByRole('group', { name: 'Performance metric' });
      for (const name of ['Revenue', 'Orders']) {
        const button = modes.getByRole('button', { name, exact: true });
        await button.press('Enter');
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('.analytics-panel--performance .analytics-insight')).toContainText(name);
      }
      await expect(page.getByRole('heading', { name: 'Customer growth', exact: true })).toBeVisible();
    });
  });
}
