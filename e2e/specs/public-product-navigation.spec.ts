import { accounts, browserLogin, expect, openProductFromSearch, profilePath, publish, readyConsultation, readyCourse, test } from '../fixtures';
import { confirmedDownload } from '../storage';

const roles = [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin]] as const;
const pathFor = (id: string) => '/api/products/' + id;
const productUrl = (id: string) => '/app/product/' + id;
const controlled = { tag: ['@B6', '@controlled'] };

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

for (const [type, fixture] of [
  ['course', readyCourse], ['download', confirmedDownload], ['consultation', readyConsultation],
] as const) {
  test(`PROD-031 ${type}-canonical-public-reload-preserves-price-through-session-startup`,
    { tag: ['@B2', '@controlled', '@known-defect'] }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = 'Public reload price ' + type;
      const { id } = await fixture(owner, title, '25.50');
      await publish(owner, id);
      const path = pathFor(id);
      await browserLogin(page, accounts.creator);
      await openProductFromSearch(page, title);
      const visible = page.getByRole('heading', { name: title, exact: true });
      const loading = page.getByRole('heading', { name: 'Loading Product', exact: true });
      const price = page.locator('.product-landing__commerce h2');
      await expect(price).toHaveText('€25.50');
      const profileGate = latch();
      await page.route(url => url.pathname === profilePath, async route => {
        await profileGate.promise;
        await route.continue();
      }, { times: 1 });
      let reads = 0;
      page.on('request', request => {
        if (new URL(request.url()).pathname === path) reads++;
      });
      const productRead = page.waitForResponse(r => new URL(r.url()).pathname === path);
      try {
        await page.reload();
        const response = await productRead;
        expect(response.status()).toBe(200);
        expect(await response.json()).toMatchObject({ id, name: title, status: 'PUBLISHED', price: '25.50' });
        await expect(visible).toBeVisible();
        await expect(price).toHaveText('€25.50');
      } finally { profileGate.release(); }

      await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
      await expect(visible.or(loading)).toBeVisible();
      const coldVisible = await visible.isVisible();
      const coldLoading = await loading.isVisible();
      const coldReads = reads;
      const coldPrice = coldVisible ? await price.textContent() : null;
      await openProductFromSearch(page, title);
      await expect(visible).toBeVisible();
      await expect(price).toHaveText('€25.50');
      test.info().annotations.push({ type: 'public-product-bootstrap',
        description: [200, 1, coldReads, Number(coldVisible), Number(coldLoading)].join(',') });
      const signature = !coldVisible && coldLoading && coldReads === 1;
      if (signature) {
        test.info().annotations.push({ type: 'issue', description: 'QA-007' });
        test.fail(true, 'QA-007: cold reload discards a valid published Product after the session starts');
      }
      await test.step('Published Product and price remain visible after the session resolves', async () => {
        expect(coldVisible).toBe(true);
        expect(coldPrice).toBe('€25.50');
      });
      test.info().annotations.push({ type: 'issue', description: 'QA-007' });
      test.fail(true, 'Remove the QA-007 exception after cold reload preserves the Product and price');
    });
}

for (const [role, email] of roles) {
  test(`DISC-014 ${role}-valid-product-response-survives-cold-session-bootstrap`, { tag: [...controlled.tag, '@known-defect'] }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const title = 'Public Product cold start ' + role;
    const product = await publish(owner, (await readyCourse(owner, title)).id);
    if (email) await browserLogin(page, email);
    const path = pathFor(product.id);
    const profileGate = latch();
    await page.route(url => url.pathname === profilePath, async route => {
      await profileGate.promise;
      await route.continue();
    }, { times: 1 });
    let reads = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === path) reads++;
    });
    const productRead = page.waitForResponse(r => new URL(r.url()).pathname === path);
    const visible = page.getByRole('heading', { name: title, exact: true });
    const loading = page.getByRole('heading', { name: 'Loading Product', exact: true });
    try {
      await page.goto(productUrl(product.id));
      const response = await productRead;
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ id: product.id, name: title });
      await expect(visible).toBeVisible();
    } finally { profileGate.release(); }
    if (email) await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
    await expect(visible.or(loading)).toBeVisible();
    const coldVisible = await visible.isVisible();
    const coldLoading = await loading.isVisible();
    const coldReads = reads;
    // Post-bootstrap navigation must show exactly the same Product.
    await openProductFromSearch(page, title, !email);
    await expect(visible).toBeVisible();
    test.info().annotations.push({ type: 'public-product-bootstrap', description: [200, 1, coldReads, Number(coldVisible), Number(coldLoading)].join(',') });
    const signature = !coldVisible && coldLoading && coldReads === 1;
    expect(signature || coldVisible).toBe(true);
    if (signature) {
      test.info().annotations.push({ type: 'issue', description: 'QA-007' });
      test.fail(true, 'QA-007: the rendered Product is discarded and loading never restarts');
    }
    await test.step('Published Product remains visible after the real session resolves', async () => {
      expect(coldVisible).toBe(true);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-007' });
    test.fail(true, 'Remove the QA-007 exception after intended behavior passes');
  });

  for (const fault of ['http', 'network']) {
    test(`DISC-014 ${role}-${fault}-next-product-clears-stale-detail-and-reloads`, controlled, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const firstTitle = 'Public stale control one ' + role + ' ' + fault;
      const nextTitle = 'Public stale control two ' + role + ' ' + fault;
      const first = await publish(owner, (await readyCourse(owner, firstTitle)).id);
      const next = await publish(owner, (await readyCourse(owner, nextTitle)).id);
      if (email) await browserLogin(page, email);
      await openProductFromSearch(page, firstTitle, !email);
      expect(new URL(page.url()).pathname).toContain(first.id);
      const nextPath = pathFor(next.id);
      const gate = latch();
      const started = latch();
      await page.route(url => url.pathname === nextPath, async route => {
        started.release();
        await gate.promise;
        if (fault === 'network') await route.abort('failed');
        else await route.fulfill({ status: 503, json: { message: 'Synthetic Product read outage' } });
      }, { times: 1 });
      // Use the shared search within the running app so the previous
      // Product remains in the same Redux store until the new route loads.
      const search = page.getByRole('combobox', { name: 'Product search', exact: true });
      await search.fill(nextTitle);
      await search.press('Enter');
      const card = page.locator('.product-box').filter({ has: page.getByRole('heading', { name: nextTitle, exact: true }) });
      try {
        await card.getByRole('button', { name: 'View Product', exact: true }).click();
        await started.promise;
        await expect(page.getByRole('heading', { name: 'Loading Product', exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name: firstTitle, exact: true })).toHaveCount(0);
      } finally { gate.release(); }
      await expect(page.getByRole('heading', { name: 'Product unavailable', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: firstTitle, exact: true })).toHaveCount(0);
      // Cover the alternate cold ordering by allowing Product to render before
      // session resolution. The reverse ordering has its own assertion above.
      const profileGate = latch();
      await page.route(url => url.pathname === profilePath, async route => {
        await profileGate.promise;
        await route.continue();
      }, { times: 1 });
      const recovered = page.waitForResponse(r => new URL(r.url()).pathname === nextPath);
      try {
        await page.reload();
        expect((await recovered).status()).toBe(200);
        await expect(page.getByRole('heading', { name: nextTitle, exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name: firstTitle, exact: true })).toHaveCount(0);
      } finally { profileGate.release(); }
    });
  }
}
