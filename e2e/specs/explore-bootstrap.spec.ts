import { accounts, browserLogin, expect, login, observeSessionCancellation, profilePath, publish, readyCourse, test } from '../fixtures';
const catalogPath = '/api/products/get-all-products-min';
const title = 'QA Explore bootstrap ' + crypto.randomUUID();
let productId: string;
test.beforeAll(async ({ request }) => {
  await login(request, accounts.creator);
  const product = await readyCourse(request, title);
  await publish(request, product.id);
  productId = product.id;
});
for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test('DISC-002 ' + role + '-successful-public-catalogue-must-survive-session-bootstrap', { tag: ['@B6', '@controlled', '@known-defect'] }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0; let catalogueStatus = 0; let containsFixture = false;
    const sessionCancellation = observeSessionCancellation(page);
    await page.route('**' + catalogPath, async (route) => {
      requests++;
      if (requests > 1) { await route.continue(); return; }
      const response = await route.fetch();
      catalogueStatus = response.status();
      containsFixture = (await response.json()).some(({ id }: { id: string }) => id === productId);
      await gate;
      await route.fulfill({ response });
    });
    const resolved = page.waitForResponse((response) => new URL(response.url()).pathname === (email ? profilePath : '/api/auth/refresh'));
    const catalogued = page.waitForResponse((response) => new URL(response.url()).pathname === catalogPath);
    await page.goto('/app/explore');
    expect((await resolved).status()).toBe(email ? 200 : 401);
    if (email) await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
    release();
    expect((await catalogued).status()).toBe(200);
    const intro = page.getByRole('heading', { name: 'Check this out', exact: true });
    const failure = page.getByText('Failed to load products.', { exact: true });
    await expect(intro.or(failure)).toBeVisible();
    const sessionChanged = await sessionCancellation();
    const coldVisible = await intro.isVisible();
    const signature = !coldVisible && await failure.isVisible() && sessionChanged && catalogueStatus === 200 && containsFixture;
    test.info().annotations.push({ type: 'explore-bootstrap-statuses', description: [catalogueStatus, Number(containsFixture), Number(sessionChanged), Number(coldVisible)].join(',') });
    // Same API and fixture through normal post-bootstrap navigation must work.
    await page.goto('/app/explore/search');
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === catalogPath);
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    expect((await loaded).status()).toBe(200);
    await expect(intro).toBeVisible();
    await expect(page.locator('.product-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })).toBeVisible();
    expect(signature || coldVisible).toBe(true);
    if (signature) {
      test.info().annotations.push({ type: 'issue', description: 'QA-005' });
      test.fail(true, 'QA-005: successful public catalogue is discarded after session bootstrap');
    }
    await test.step('Successful public catalogue remains visible after ordinary session bootstrap', async () => {
      expect(coldVisible).toBe(true);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-005' });
    test.fail(true, 'Remove the QA-005 exception after intended behavior passes');
  });
}

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const fault of ['http', 'network']) {
    test('DISC-002 ' + role + '-' + fault + '-loading-error-and-reload-recovery-with-catalogue-first-schedule', { tag: ['@B6', '@controlled'] }, async ({ page }) => {
      if (email) await browserLogin(page, email);
      const sessionRead = page.waitForResponse((response) => new URL(response.url()).pathname === (email ? profilePath : '/api/auth/refresh'));
      await page.goto('/app/explore/search');
      expect((await sessionRead).status()).toBe(email ? 200 : 401);
      if (email) await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
      else await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
      let outage = true; let calls = 0; let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route('**' + catalogPath, async (route) => {
        calls++;
        if (!outage) { await route.continue(); return; }
        await held;
        if (fault === 'network') await route.abort('failed');
        else await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic catalogue outage"}' });
      });
      await page.getByRole('link', { name: 'Explore', exact: true }).click();
      await expect(page.getByText('Loading products…', { exact: true })).toBeVisible();
      release();
      await expect(page.getByText('Failed to load products.', { exact: true })).toBeVisible();
      await expect(page.locator('.product-card')).toHaveCount(0);
      outage = false;
      let releaseProfile!: () => void;
      const profileGate = new Promise<void>((resolve) => { releaseProfile = resolve; });
      await page.route('**' + profilePath, async (route) => { await profileGate; await route.continue(); }, { times: 1 });
      const profileRead = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath);
      try {
        await page.reload();
        await expect(page.getByRole('heading', { name: 'Check this out', exact: true })).toBeVisible();
        await expect(page.locator('.product-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })).toBeVisible();
      } finally { releaseProfile(); }
      expect((await profileRead).status()).toBe(email ? 200 : 401);
      expect(calls).toBe(2);
      await expect(page.getByText('Failed to load products.', { exact: true })).toHaveCount(0);
    });
  }
  test('DISC-003 ' + role + '-controlled-empty-catalogue-retains-intro-without-fabricated-cards', { tag: ['@B6', '@controlled'] }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    await expect(page.getByRole('heading', { name: 'Results for “”', exact: true })).toBeVisible();
    await page.route('**' + catalogPath, (route) => route.fulfill({ contentType: 'application/json', body: '[]' }));
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Check this out', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'These are our best products', exact: true })).toBeVisible();
    await expect(page.locator('.product-card')).toHaveCount(0);
    await expect(page.getByText('Failed to load products.', { exact: true })).toHaveCount(0);
  });
}
