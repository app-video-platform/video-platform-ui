import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, profile, publish, readyConsultation, test } from '../fixtures';
import { withNativeBrowser } from '../native-zoom';
import { calendarCallback, calendarCode, calendarInit, calendarList, calendarPath } from '../calendar';

for (const email of [accounts.creator, accounts.admin]) {
  const role = email === accounts.admin ? 'admin' : 'creator';
  test('CAL-001 ' + role + '-settings-lists-public-provider-options', { tag: '@B4' }, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings?tab=calendar');
    await expect(page.getByRole('heading', { name: 'Connected Calendars', exact: true })).toBeVisible();
    const options = page.getByLabel('Calendar Providers', { exact: true }).locator('option');
    expect(await options.evaluateAll((items) => items.map((item) => (item as HTMLOptionElement).value).filter(Boolean))).toEqual(['GOOGLE', 'MICROSOFT', 'ICLOUD']);
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
  });
  test('CAL-004 ' + role + '-selection-inflight-popup-block-and-retry', { tag: ['@B4', '@controlled'] }, async ({ page }) => {
    await browserLogin(page, email);
    await page.evaluate(() => {
      (window as any).__qaOpenCalls = [];
      window.open = ((url: string, target: string, features: string) => {
        (window as any).__qaOpenCalls.push({ url, target, features });
        return null; // Browser-blocked popup; no external page is opened.
      }) as typeof window.open;
    });
    // Install on each navigation so the instrumented native call remains run-local.
    await page.addInitScript(() => {
      (window as any).__qaOpenCalls = [];
      window.open = ((url: string, target: string, features: string) => {
        (window as any).__qaOpenCalls.push({ url, target, features }); return null;
      }) as typeof window.open;
    });
    await page.goto('/app/settings?tab=calendar');
    const button = page.getByRole('button', { name: 'Connect', exact: true });
    await expect(button).toBeDisabled();
    let writes = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/calendars/connect', async (route) => { writes++; if (writes === 1) await held; await route.continue(); });
    const select = page.getByLabel('Calendar Providers', { exact: true });
    await select.selectOption('MICROSOFT');
    await page.getByLabel('Email', { exact: true }).fill('popup+hint@example.test');
    await button.click();
    await expect(page.getByRole('button', { name: 'Connecting…', exact: true })).toBeDisabled();
    await expect(select).toBeDisabled();
    release();
    await expect(button).toBeEnabled();
    await expect(select).toHaveValue('MICROSOFT');
    await expect.poll(() => page.evaluate(() => (window as any).__qaOpenCalls.length)).toBe(1);
    await button.click();
    await expect.poll(() => page.evaluate(() => (window as any).__qaOpenCalls.length)).toBe(2);
    expect(writes).toBe(2);
    expect(await page.evaluate(() => (window as any).__qaOpenCalls.every((call: any) => {
      const url = new URL(call.url);
      return url.protocol === 'https:' && url.hostname === 'login.microsoftonline.com'
        && url.searchParams.get('login_hint') === 'popup+hint@example.test'
        && call.target === '_blank' && call.features === 'noopener,noreferrer';
    }))).toBe(true);
    // Current UI has no popup-completion listener. Retrying starts fresh state, never a connection.
    expect((await calendarList(page.request)).length).toBe(0);
    await expect(page.getByRole('button', { name: /disconnect/i })).toHaveCount(0);
  });
  for (const [provider, host] of [['GOOGLE', 'accounts.google.com'], ['MICROSOFT', 'login.microsoftonline.com']] as const) {
    test(`CAL-004 ${role}-${provider.toLowerCase()}-native-popup-opens-isolated-without-consent`,
      { tag: ['@B4', '@provider'] }, async ({ page, context }) => {
        const marker = 'Isolated authorization fixture';
        let authorization: URL | undefined;
        await context.route(url => url.hostname === host, route => {
          authorization = new URL(route.request().url());
          return route.fulfill({ contentType: 'text/html', body: '<h1>' + marker + '</h1>' });
        });
        await browserLogin(page, email);
        await page.goto('/app/settings?tab=calendar');
        const providers = page.getByLabel('Calendar Providers', { exact: true });
        const connect = page.getByRole('button', { name: 'Connect', exact: true });
        await expect(connect).toBeDisabled();
        await providers.selectOption(provider);
        const hint = 'calendar-popup@example.test';
        await page.getByLabel('Email', { exact: true }).fill(hint);
        const initiated = page.waitForResponse(response => new URL(response.url()).pathname === '/api/calendars/connect'
          && response.request().method() === 'POST');
        const opened = context.waitForEvent('page');
        await connect.click();
        expect((await initiated).status()).toBe(200);
        const child = await opened;
        try {
          await expect(child.getByRole('heading', { name: marker, exact: true })).toBeVisible();
          const url = authorization!;
          expect(url.origin).toBe('https://' + host);
          expect(url.searchParams.get('login_hint') === hint).toBe(true);
          expect(Boolean(url.searchParams.get('state'))).toBe(true);
          expect(await child.evaluate(() => window.opener === null)).toBe(true);
        } finally {
          await child.close();
        }
        await expect(connect).toBeEnabled();
        await expect(providers).toHaveValue(provider);
        expect(await calendarList(page.request)).toEqual([]);
      });
  }
  for (const failure of ['http', 'network']) {
    test('CAL-007 ' + role + '-settings-' + failure + '-connect-error-keeps-selection-and-retries', { tag: ['@B4', '@controlled'] }, async ({ page }) => {
      await browserLogin(page, email);
      await page.addInitScript(() => { window.open = (() => null) as typeof window.open; });
      await page.goto('/app/settings?tab=calendar');
      await page.getByLabel('Calendar Providers', { exact: true }).selectOption('GOOGLE');
      let count = 0;
      await page.route('**/api/calendars/connect', async (route) => {
        count++;
        if (count === 1) {
          if (failure === 'network') await route.abort('failed');
          else await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Synthetic provider unavailable' }) });
        } else await route.continue();
      });
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveText('Could not start GOOGLE Calendar connection. Check your details and try again.');
      await expect(page.getByLabel('Calendar Providers', { exact: true })).toHaveValue('GOOGLE');
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(count).toBe(2);
      expect((await calendarList(page.request)).length).toBe(0);
    });
  }
  test('CAL-008 ' + role + '-icloud-missing-flow-shows-retryable-error', { tag: '@B4' }, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings?tab=calendar');
    await page.getByLabel('Calendar Providers', { exact: true }).selectOption('ICLOUD');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('Could not start ICLOUD Calendar connection. Check your details and try again.');
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
    expect((await calendarList(page.request)).length).toBe(0);
  });
  test('CAL-010 ' + role + '-user-cannot-init-callback-list-or-delete-foreign-calendar', { tag: ['@B4', '@http', '@provider'] }, async ({ session }) => {
    const owner = await session(email);
    const user = await session(accounts.buyer);
    const init = await calendarInit(owner, 'MICROSOFT');
    const fixture = calendarCode();
    const connectedResponse = await calendarCallback(owner, 'MICROSOFT', init.state, fixture.code);
    expect(connectedResponse.status()).toBe(200);
    const connected = await connectedResponse.json();
    const userHeaders = await csrfHeaders(user);
    expect((await user.post(calendarPath + '/connect', { headers: userHeaders, data: { provider: 'MICROSOFT' } })).status()).toBe(403);
    expect((await calendarCallback(user, 'MICROSOFT', init.state, fixture.code)).status()).toBe(403);
    expect((await user.get(calendarPath)).status()).toBe(403);
    expect((await user.delete(calendarPath + '/' + connected.id, { headers: userHeaders })).status()).toBe(403);
    expect(await calendarList(owner)).toEqual([connected]);
    expect((await owner.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  });
}

test('CAL-009 callback-list-disconnect-updates-derived-consultation-on-reload', { tag: ['@B4', '@provider'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const consultation = await readyConsultation(owner, 'QA Calendar derived summary', 'free');
  const init = await calendarInit(owner, 'GOOGLE');
  const fixture = calendarCode();
  const connectedResponse = await calendarCallback(owner, 'GOOGLE', init.state, fixture.code);
  expect(connectedResponse.status()).toBe(200);
  const connected = await connectedResponse.json();
  await browserLogin(page, accounts.creator);
  await page.goto('/app/products/edit/' + consultation.id);
  await page.getByRole('tab', { name: 'Availability', exact: true }).click();
  await expect(page.locator('.calendar-status-list')).toContainText(connected.id);
  await expect(page.locator('.calendar-status-list')).toContainText('GOOGLE');
  await page.getByRole('button', { name: 'Manage calendars', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/settings\?tab=calendar$/);
  await expect(page.getByRole('button', { name: /disconnect/i })).toHaveCount(0);
  expect((await owner.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  await page.goto('/app/products/edit/' + consultation.id);
  await page.getByRole('tab', { name: 'Availability', exact: true }).click();
  await expect(page.getByText('No calendar connected', { exact: true })).toBeVisible();
  expect(await calendarList(owner)).toEqual([]);
});

test('CAL-012 connected-published-consultation-exposes-metadata-without-scheduler', { tag: ['@B4', '@provider'] }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const init = await calendarInit(owner, 'MICROSOFT');
  const fixture = calendarCode();
  const connectedResponse = await calendarCallback(owner, 'MICROSOFT', init.state, fixture.code);
  expect(connectedResponse.status()).toBe(200);
  const connected = await connectedResponse.json();
  try {
    const consultation = await readyConsultation(owner, 'QA Calendar no scheduling ' + crypto.randomUUID(), '25.00');
    await publish(owner, consultation.id);
    await openProductFromSearch(page, consultation.name, true);
    await expect(page.getByRole('region', { name: 'Session format', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /book|schedule|create appointment|refresh token|import busy|insert event/i })).toHaveCount(0);
    await expect(page.getByLabel(/appointment date|busy time|available slots/i)).toHaveCount(0);
    expect(await calendarList(owner)).toEqual([connected]);
  } finally {
    expect((await owner.delete(calendarPath + '/' + connected.id, { headers: await csrfHeaders(owner) })).status()).toBe(204);
  }
});

interface PopupSiteSettings {
  contentSettings: {
    popups: {
      set(filter: { primaryPattern: string; setting: 'block' | 'allow' }): Promise<void>;
      get(filter: { primaryUrl: string }): Promise<{ setting: string }>;
    };
  };
}

for (const [role, email] of [['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [provider, host] of [['GOOGLE', 'accounts.google.com'], ['MICROSOFT', 'login.microsoftonline.com']] as const) {
    test(`CAL-004 ${role}-${provider.toLowerCase()}-native-site-popup-denial-and-retry`,
      { tag: ['@B4', '@provider'] }, async ({ baseURL }, testInfo) => {
        await withNativeBrowser(baseURL!, testInfo, async (page, worker) => {
          const context = page.context();
          const marker = 'Isolated authorization response';
          await context.route(url => url.protocol === 'https:' && url.hostname === host, route =>
            route.fulfill({ contentType: 'text/html', body: '<h1>' + marker + '</h1>' }),
          );
          await page.addInitScript(() => {
            const original = window.open;
            window.open = (...args) => {
              const root = document.documentElement;
              root.dataset.popupAttempts = String(Number(root.dataset.popupAttempts ?? 0) + 1);
              return original.apply(window, args);
            };
          });
          const setSitePopups = (mode: 'block' | 'allow') => worker.evaluate(async ({ origin, setting }) => {
            const { contentSettings } = (globalThis as unknown as { chrome: PopupSiteSettings }).chrome;
            await contentSettings.popups.set({ primaryPattern: origin + '/*', setting });
            return (await contentSettings.popups.get({ primaryUrl: origin + '/' })).setting;
          }, { origin: baseURL!, setting: mode });

          await browserLogin(page, email);
          await page.goto('/app/settings?tab=calendar');
          const providers = page.getByLabel('Calendar Providers', { exact: true });
          const connect = page.getByRole('button', { name: 'Connect', exact: true });
          await expect(connect).toBeDisabled();
          await providers.selectOption(provider);
          await page.getByLabel('Email', { exact: true }).fill('native-popup@example.test');

          const cdp = await context.newCDPSession(page);
          const endpoint = (url: URL) => url.pathname === '/api/calendars/connect';
          const start = (mode: 'blocked' | 'allowed') => test.step('Start Calendar connection with site popups ' + mode, async () => {
            let release!: () => void;
            const hold = new Promise<void>(resolve => { release = resolve; });
            await page.route('**/api/calendars/connect', async route => {
              const upstream = await route.fetch();
              await hold;
              await route.fulfill({ response: upstream });
            }, { times: 1 });
            const received = page.waitForResponse(response => endpoint(new URL(response.url())) && response.request().method() === 'POST',
              { timeout: 20_000 }).then(response => ({ response }), error => ({ error }));
            try {
              await test.step('Submit Calendar provider and hold the HTTP response', async () => {
                await connect.click();
                await expect(page.getByRole('button', { name: 'Connecting…', exact: true })).toBeDisabled();
              });
              // Chromium permits popups during transient user activation, even for sites with blocking enabled.
              await test.step('Wait for Chromium user activation to expire', async () => {
                // Playwright evaluation requests a user gesture. Read the browser flag without renewing it.
                await expect.poll(async () => {
                  const { result } = await cdp.send('Runtime.evaluate', {
                    expression: 'navigator.userActivation.isActive', userGesture: false, returnByValue: true,
                  });
                  return result.value;
                }, { timeout: 10_000 }).toBe(false);
              });
            } finally { release(); }
            return test.step('Receive real Calendar authorization response', async () => {
              const attempt = await received;
              if ('error' in attempt) throw attempt.error;
              const { response } = attempt;
              expect(response.status()).toBe(200);
              await expect(connect).toBeEnabled();
              const authorization = new URL((await response.json()).authorizationUrl);
              expect(authorization.origin).toBe('https://' + host);
              const state = authorization.searchParams.get('state');
              expect(Boolean(state)).toBe(true);
              return state;
            });
          });

          expect(await setSitePopups('block')).toBe('block');
          const children: typeof page[] = [];
          context.on('page', child => { children.push(child); });
          const blockedState = await start('blocked');
          await test.step('Native popup blocker prevents the first window from opening', async () => {
            await expect(page.locator('html')).toHaveAttribute('data-popup-attempts', '1');
            expect(children).toHaveLength(0);
          });

          expect(await setSitePopups('allow')).toBe('allow');
          const opened = context.waitForEvent('page', { timeout: 20_000 })
            .then(child => ({ child }), error => ({ error }));
          const allowedState = await start('allowed');
          expect(allowedState === blockedState).toBe(false);
          await expect(page.locator('html')).toHaveAttribute('data-popup-attempts', '2');
          const openedPage = await opened;
          if ('error' in openedPage) throw openedPage.error;
          const { child } = openedPage;
          try {
            await expect(child.getByRole('heading', { name: marker, exact: true })).toBeVisible();
            expect(children).toHaveLength(1);
            expect(new URL(child.url()).searchParams.get('state') === allowedState).toBe(true);
            expect(await child.evaluate(() => window.opener === null)).toBe(true);
          } finally { await child.close(); }
          await expect(providers).toHaveValue(provider);
          expect(await calendarList(page.request)).toEqual([]);
        }, { sitePopups: true });
      });
  }
}
