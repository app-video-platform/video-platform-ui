import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, profile, publish, readyCourse, test } from '../fixtures';
import { reportingCreator } from '../reporting-fixtures';
import { uploadThumbnail } from '../storage';

for (const motion of ['no-preference', 'reduce'] as const) {
  test(`UX-017 creator-products-${motion}-loading-alert-and-keyboard-recovery`,
    { tag: ['@B8', '@controlled'] }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const { id } = await profile(owner);
      const title = 'Product status feedback ' + motion;
      await publish(owner, (await readyCourse(owner, title)).id);
      await page.emulateMedia({ reducedMotion: motion });
      await browserLogin(page, accounts.creator);
      expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(motion === 'reduce');
      const isOwnerList = (url: URL) => url.pathname === '/api/products' && url.searchParams.get('ownerId') === id;
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      await page.route(isOwnerList, async route => {
        await hold;
        await route.fulfill({ status: 503, json: { message: 'Synthetic Product list outage' } });
      });
      const loading = page.locator('.products-state--loading');
      const error = page.getByRole('alert').filter({ hasText: 'Products could not load' });
      const overview = page.getByRole('link', { name: `Open ${title} product overview`, exact: true });
      try {
        await page.goto('/app/products');
        await expect(loading).toBeVisible();
        await expect(loading).toHaveAttribute('aria-live', 'polite');
        await expect(loading).toHaveText('');
        await expect(error).toHaveCount(0);
        await expect(overview).toHaveCount(0);
      } finally { release(); }
      await expect(error).toBeVisible();
      await expect(loading).toHaveCount(0);
      await page.unroute(isOwnerList);
      const retrieved = page.waitForResponse(response => isOwnerList(new URL(response.url())));
      await error.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      expect((await retrieved).status()).toBe(200);
      await expect(overview).toBeVisible();
      await expect(page.locator('.products-management-row').filter({ has: overview })
        .getByText('Published', { exact: true })).toBeVisible();
      await expect(error).toHaveCount(0);
      await expect(loading).toHaveCount(0);
    });
}

for (const [surface, role, email, path, endpoint] of [
  ['sales', 'creator', accounts.creator, '/app/sales', '/api/creator/orders'],
  ['library', 'user', accounts.buyer, '/app/library/all-products', '/api/entitlements/me'],
] as const) {
  for (const motion of ['no-preference', 'reduce'] as const) {
    test(`UX-017 ${role}-${surface}-${motion}-loading-error-and-restored-status`,
      { tag: ['@B8', '@controlled'] }, async ({ page, session }) => {
        const title = 'Status announcement library ' + motion;
        if (surface === 'library') {
          const owner = await session(accounts.creator);
          const product = await publish(owner, (await readyCourse(owner, title)).id);
          const buyer = await session(email);
          expect((await buyer.post('/api/entitlements/products/' + product.id + '/enroll', {
            headers: await csrfHeaders(buyer),
          })).status()).toBe(201);
        }
        const identity = surface === 'sales'
          ? (await reportingCreator(await session(), await session(accounts.admin), 'accessible-sales')).email
          : email;
        await page.emulateMedia({ reducedMotion: motion });
        await browserLogin(page, identity);
        expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(motion === 'reduce');
        const matchEndpoint = (url: URL) => url.pathname === endpoint;
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        await page.route(matchEndpoint, async route => {
          await hold;
          await route.fulfill({ status: 503, json: { message: 'Synthetic status verification outage' } });
        });
        const loading = surface === 'sales'
          ? page.getByRole('status').filter({ hasText: 'Loading sales' })
          : page.getByText('Loading your library...', { exact: true });
        const error = surface === 'sales'
          ? page.getByRole('status').filter({ hasText: 'Sales data is not available yet' })
          : page.getByRole('alert').filter({ hasText: 'Your library could not be loaded.' });
        try {
          await page.goto(path);
          await expect(loading).toBeVisible();
          await expect(error).toHaveCount(0);
        } finally { release(); }

        await expect(error).toBeVisible();
        await expect(loading).toHaveCount(0);
        await page.unroute(matchEndpoint);
        const restored = page.waitForResponse(response => matchEndpoint(new URL(response.url())));
        await page.reload();
        expect((await restored).status()).toBe(200);
        const success = page.getByRole('heading', { name: surface === 'sales' ? 'No sales yet' : title, exact: true });
        await expect(success).toBeVisible();
        await expect(error).toHaveCount(0);
        await expect(loading).toHaveCount(0);
      });
  }
}

for (const motion of ['no-preference', 'reduce'] as const) {
  test(`UX-017 user-cart-${motion}-checkout-processing-disables-and-recovers-with-text`,
    { tag: ['@B8', '@controlled'] }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = 'Accessible checkout ' + motion;
      const product = await readyCourse(owner, title, '12.50');
      await uploadThumbnail(owner, product.id);
      await publish(owner, product.id);
      await page.emulateMedia({ reducedMotion: motion });
      await browserLogin(page, accounts.buyer);
      await openProductFromSearch(page, title);
      await page.getByRole('button', { name: 'Add to cart', exact: true }).press('Enter');
      await expect(page.getByRole('button', { name: 'Already in cart', exact: true })).toBeDisabled();
      await page.goto('/app/cart');
      expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(motion === 'reduce');
      const checkout = page.getByRole('button', { name: 'Proceed to checkout', exact: true });
      await expect(checkout).toBeEnabled();
      const endpoint = '/api/commerce/checkout-sessions';
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      let attempts = 0;
      await page.route(url => url.pathname === endpoint, async route => {
        attempts++;
        await hold;
        await route.fulfill({ status: 503, json: { message: 'Synthetic unavailable payment adapter' } });
      });
      const posted = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === endpoint);
      try {
        await checkout.press('Enter');
        await posted;
        const processing = page.getByRole('button', { name: 'Processing...', exact: true });
        await expect(processing).toBeVisible();
        await expect(processing).toBeDisabled();
        await page.keyboard.press('Enter');
      } finally { release(); }
      await expect(page.getByText('Payments are not configured right now. Please try again later.', { exact: true })).toBeVisible();
      await expect(checkout).toBeEnabled();
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      expect(attempts).toBe(1);
      const access = await page.request.get('/api/entitlements/products/' + product.id + '/access');
      expect(access.status()).toBe(200);
      expect(await access.json()).toMatchObject({ hasAccess: false });
    });
}
