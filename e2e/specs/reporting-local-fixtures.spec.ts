import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { registerCreatorDashboardTestMocks } from '../../src/core/api/test-fixtures/creator-dashboard-http.mock';
import { registerCreatorCustomersTestMocks } from '../../src/core/api/test-fixtures/creator-customers-http.mock';
import { registerCreatorSalesTestMocks } from '../../src/core/api/test-fixtures/creator-sales-http.mock';
import { registerCreatorAnalyticsTestMocks } from '../../src/core/api/test-fixtures/creator-analytics-http.mock';
import { accounts, browserLogin, checkout, expect, publish, readyCourse, test } from '../fixtures';
import { readDatabase } from '../postgres';

const fixtures = [
  ['LOCAL-004', 'dashboard', '/app', ['/api/creator/dashboard/summary'],
    registerCreatorDashboardTestMocks, 'Creator Product Growth System', 'Top products'],
  ['LOCAL-005', 'customers', '/app/customers', ['/api/creator/customers'],
    registerCreatorCustomersTestMocks, 'Maya Johnson', 'Customers'],
  ['LOCAL-006', 'sales', '/app/sales', ['/api/creator/sales/summary', '/api/creator/orders'],
    registerCreatorSalesTestMocks, 'Maya Johnson', 'Sales'],
  ['LOCAL-007', 'analytics', '/app/analytics', ['/api/creator/analytics/overview'],
    registerCreatorAnalyticsTestMocks, 'Creator Product Growth System', 'Product performance'],
] as const;

const businessRowCounts = () => readDatabase(`
  SELECT (SELECT count(*) FROM commerce_orders),
    (SELECT count(*) FROM commerce_payment_events),
    (SELECT count(*) FROM product_entitlements)`);

for (const [id, feature, path, routes, register, fixtureName, liveHeading] of fixtures) {
  test(id + ' ' + feature + '-fixture-values-disappear-on-real-server-without-persistence', { tag: ['@B8', '@controlled'] },
    async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const buyer = await session(accounts.buyer);
      const course = await publish(owner, (await readyCourse(owner, 'Persisted ' + feature + ' Course', '12.50')).id);
      expect((await checkout(buyer, [course.id])).status).toBe('PAID');
      const counts = await businessRowCounts();
      const fixtureClient = axios.create();
      register(new MockAdapter(fixtureClient, { onNoMatch: 'throwException' }));
      const matchRoute = (url: URL) => routes.some(route => route === url.pathname);
      await browserLogin(page, accounts.creator);
      await page.route(matchRoute, async route => {
        const request = route.request();
        expect(request.method()).toBe('GET');
        const url = new URL(request.url());
        const response = await fixtureClient.get(url.pathname.slice(1) + url.search);
        await route.fulfill({ status: response.status, json: response.data });
      });
      await page.goto(path);
      await expect(page.getByText(fixtureName, { exact: true }).first()).toBeVisible();
      await page.unroute(matchRoute);
      const readback = routes.map(expected => page.waitForResponse(response =>
        response.request().method() === 'GET' && new URL(response.url()).pathname === expected));
      await page.reload();
      for (const response of await Promise.all(readback)) expect(response.status()).toBe(200);
      await expect(page.getByRole('heading', { name: liveHeading, exact: true })).toBeVisible();
      await expect(page.getByText(fixtureName, { exact: true })).toHaveCount(0);
      expect(await businessRowCounts()).toBe(counts);
    });
}
