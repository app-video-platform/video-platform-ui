import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, publish, readyConsultation, test } from '../fixtures';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test('CONS-008 ' + role + '-numeric-metadata-boundaries-and-overflow-rollback', { tag: ['@B4', '@http'] }, async ({ session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyConsultation(owner, 'QA Consultation timezone metadata ' + role, '25.00');
    const path = '/api/products/' + product.id;
    const headers = await csrfHeaders(caller);
    for (const value of [-2147483648, -1, 0, 1, 2147483647]) {
      const details = { bufferBeforeMinutes: value, bufferAfterMinutes: value, maxSessionsPerDay: value };
      const response = await caller.patch(path, { headers, data: { consultationDetails: details } });
      expect(response.status()).toBe(200);
      expect((await response.json()).details).toMatchObject(details);
    }
    const before = await (await owner.get(path)).json();
    for (const field of ['bufferBeforeMinutes', 'bufferAfterMinutes', 'maxSessionsPerDay']) {
      for (const value of [-2147483649, 2147483648]) {
        expect((await caller.patch(path, { headers, data: { consultationDetails: { [field]: value } } })).status()).toBe(400);
        expect(await (await owner.get(path)).json()).toEqual(before);
      }
    }
    const restored = await caller.patch(path, { headers, data: { consultationDetails: {
      bufferBeforeMinutes: 5, bufferAfterMinutes: 10, maxSessionsPerDay: 4,
    } } });
    expect(restored.status()).toBe(200);
    expect((await restored.json()).details).toMatchObject({ bufferBeforeMinutes: 5, bufferAfterMinutes: 10, maxSessionsPerDay: 4 });
  });

  test('CONS-008 ' + role + '-two-timezones-preserve-authoring-and-public-metadata', { tag: '@B4' }, async ({ browser, baseURL, session }) => {
    const owner = await session(accounts.creator);
    const caller = await session(email);
    const product = await readyConsultation(owner, 'QA Consultation timezone comparison ' + role, '25.00');
    const path = '/api/products/' + product.id;
    const configured = await caller.patch(path, { headers: await csrfHeaders(caller), data: { consultationDetails: {
      bufferBeforeMinutes: 5, bufferAfterMinutes: 10, maxSessionsPerDay: 4,
    } } });
    expect(configured.status()).toBe(200);
    await publish(caller, product.id);
    for (const timezoneId of ['America/New_York', 'Asia/Tokyo']) {
      const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, locale: 'en-GB', timezoneId, serviceWorkers: 'block' });
      try {
        await context.route('**/*', (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
        const page = await context.newPage();
        expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(timezoneId);
        await browserLogin(page, email);
        await page.goto('/app/products/edit/' + product.id);
        await page.getByRole('tab', { name: 'Availability', exact: true }).click();
        await expect(page.getByLabel('Monday range 1 start', { exact: true })).toHaveValue('09:00');
        await expect(page.getByLabel('Monday range 1 end', { exact: true })).toHaveValue('12:00');
        await expect(page.getByLabel('Buffer before (minutes)', { exact: true })).toHaveValue('5');
        await expect(page.getByLabel('Maximum sessions per day', { exact: true })).toHaveValue('4');
        await expect(page.getByLabel(/time.?zone/i)).toHaveCount(0);
        await context.clearCookies();
        await openProductFromSearch(page, product.name, true);
        const summary = page.getByRole('region', { name: 'Session format', exact: true });
        await expect(page.getByRole('heading', { name: 'Session format', exact: true })).toBeVisible();
        await expect(summary).toContainText('60 minutes');
        await expect(summary).toContainText('5 min before, 10 min after');
        await expect(summary).toContainText('4 sessions per day');
        await expect(summary.getByRole('button', { name: /book|schedule/i })).toHaveCount(0);
        const read = await owner.get(path);
        expect(read.status()).toBe(200);
        expect((await read.json()).details.weeklyAvailability[0]).toMatchObject({ day: 'MONDAY', enabled: true,
          windows: [{ startTime: '09:00', endTime: '12:00' }] });
      } finally { await context.close(); }
    }
  });
}
