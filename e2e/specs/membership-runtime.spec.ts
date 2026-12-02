import { accounts, browserLogin, checkout, csrfHeaders, expect, publish, readyCourse, test, verifiedAccount } from '../fixtures';
import { membershipFixture } from '../membership';
import { readDatabase, uuid } from '../postgres';
import { reportingCreator } from '../reporting-fixtures';

for (const [role, email] of [['owner', undefined], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    test('MEM-021 ' + role + '-' + status.toLowerCase() + '-authored-membership-has-no-publish-checkout-or-access-runtime', { tag: '@B4-fake-auto-success' }, async ({ page, browser, baseURL, session }) => {
      const owner = await reportingCreator(await session(), await session(accounts.admin), 'runtime-owner');
      const buyer = await session();
      const buyerIdentity = await verifiedAccount(buyer, 'reporting-runtime-buyer');
      const member = await membershipFixture(owner.request, 'QA complete authored Membership ' + role + ' ' + status, owner.request, status);
      const headers = await csrfHeaders(owner.request);
      expect((await owner.request.patch('/api/products/' + member.id, { headers, data: { price: '25.00', billingInterval: 'MONTH' } })).status()).toBe(200);
      const included = await readyCourse(owner.request, 'QA Membership included Course');
      await publish(owner.request, included.id);
      const created = await member.create({ type: 'POST', title: 'QA Membership published Post', status: 'PUBLISHED', body: 'Private synthetic Membership body' });
      expect(created.status()).toBe(201);
      const native = await created.json();
      expect((await member.feed('MANUAL', [{ kind: 'CONTENT', contentId: native.id }, { kind: 'PRODUCT', productId: included.id }])).status()).toBe(200);
      await browserLogin(page, email ?? owner.email);
      const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === member.path);
      await page.goto('/app/products/edit/' + member.id);
      expect((await loaded).status()).toBe(200);
      await page.getByRole('tab', { name: 'Readiness', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Ready to publish', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
      const rejectedPublish = await page.request.patch('/api/products/' + member.id, { headers: await csrfHeaders(page.request), data: { status: 'PUBLISHED' } });
      expect(rejectedPublish.status()).toBe(422);
      expect((await rejectedPublish.json()).errors).toHaveProperty('status');
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/app/products/' + member.id + '/preview');
      await expect(page.getByRole('heading', { name: 'QA complete authored Membership ' + role + ' ' + status, exact: true })).toBeVisible();
      await expect(page.getByText('Membership checkout unavailable', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /Add to cart|Buy now|Manage members|Cancel subscription|Renew subscription/i })).toHaveCount(0);
      await page.evaluate((product) => localStorage.setItem('cart:v1', JSON.stringify({ products: [product], total: 25, loading: false })), {
        id: member.id, title: 'QA recurring Membership Cart preference', type: 'MEMBERSHIP', price: 25,
        pricingModel: 'RECURRING', billingInterval: 'MONTH', currency: 'EUR', status, creatorId: owner.id,
      });
      let checkoutWrites = 0;
      page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/commerce/checkout-sessions' && request.method() === 'POST') checkoutWrites++; });
      await page.goto('/app/cart');
      await expect(page.getByText('QA recurring Membership Cart preference', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Proceed to checkout', exact: true }).click();
      await expect(page.getByText('Membership checkout is not available yet.', { exact: true })).toBeVisible();
      expect(checkoutWrites).toBe(0);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cart:v1')!).products.map(({ id }: { id: string }) => id))).toEqual([member.id]);
      const rejectedCheckout = await buyer.post('/api/commerce/checkout-sessions', {
        headers: { ...await csrfHeaders(buyer), 'Idempotency-Key': crypto.randomUUID() }, data: { productIds: [member.id] },
      });
      expect(rejectedCheckout.status()).toBe(422);
      expect(await rejectedCheckout.text()).toContain('Recurring and Membership Products cannot use one-time checkout');
      const rejectedEnrollment = await buyer.post('/api/entitlements/products/' + member.id + '/enroll', { headers: await csrfHeaders(buyer) });
      expect(rejectedEnrollment.status()).toBe(403);
      const control = await readyCourse(owner.request, 'QA supported paid control outside Membership', '3.00');
      await publish(owner.request, control.id);
      expect((await checkout(buyer, [control.id])).status).toBe('PAID');
      expect(await readDatabase('SELECT count(*) FROM commerce_order_items WHERE product_id = ' + uuid(member.id))).toBe('0');
      expect(await readDatabase('SELECT count(*) FROM product_entitlements WHERE user_id = ' + uuid(buyerIdentity.id)
        + ' AND product_id IN (' + uuid(member.id) + ',' + uuid(included.id) + ')')).toBe('0');
      const final = await owner.request.get('/api/products/' + member.id);
      expect(final.status()).toBe(200);
      expect((await final.json()).status).toBe(status);
      const guest = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      try {
        await guest.route('**/*', (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
        const publicPage = await guest.newPage();
        const sessionResolved = publicPage.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/refresh');
        await publicPage.goto('/app/explore');
        expect((await sessionResolved).status()).toBe(401);
        const denied = await guest.request.get('/api/products/' + member.id);
        expect(denied.status()).toBe(403);
        expect(await denied.text()).not.toContain('Private synthetic Membership body');
        const search = publicPage.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/search');
        await publicPage.goto('/app/explore/search?term=' + encodeURIComponent('QA complete authored Membership ' + role + ' ' + status));
        expect((await search).status()).toBe(200);
        // Discovery currently includes nonpublic summaries. A summary never grants native content access.
        const card = publicPage.locator('.product-box').filter({ has: publicPage.getByRole('heading', { name: 'QA complete authored Membership ' + role + ' ' + status, exact: true }) });
        const productRead = publicPage.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/' + member.id);
        await card.getByRole('button', { name: 'View Product', exact: true }).click();
        expect((await productRead).status()).toBe(403);
        await expect(publicPage.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
        await expect(publicPage.getByText('Private synthetic Membership body', { exact: false })).toHaveCount(0);
      } finally { await guest.close(); }
    });
  }
}
