import { readdir } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { accounts, accountPassword, browserLogin, capturedVerification, csrfHeaders, expect,
  login, profilePath, register, test } from '../fixtures';
import { expireVerificationToken, readDatabase, uuid } from '../postgres';

const b1 = { tag: '@B1' };
const mailCount = async () => (await readdir(process.env.QA_MAIL_DIRECTORY!)).length;
const newEmail = (prefix: string) => prefix + '-' + crypto.randomUUID() + '@example.test';

test('AUTH-007 missing-verification-token-never-sends-verification', b1, async ({ page }) => {
  const attempts: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/verify') attempts.push(path);
  });
  for (const visit of ['open', 'reload']) {
    if (visit === 'open') await page.goto('/auth/verify-email');
    else await page.reload();
    await expect(page.getByRole('alert')).toContainText('This verification link is missing');
    await expect(page.getByRole('link', { name: 'log in', exact: true })).toHaveCount(0);
  }
  expect(attempts).toEqual([]);
});

for (const [variation, expectedStatus, message] of [
  ['invalid', 400, 'This verification link is invalid or has already been used.'],
  ['expired', 401, 'This verification link has expired.'],
] as const) {
  test('AUTH-008 ' + variation + '-token-rejected-by-browser-and-api',
    { tag: ['@B1', '@controlled'] }, async ({ page, session, baseURL }) => {
      const request = await session();
      const email = newEmail('verification-rejected');
      expect((await register(request, email)).status()).toBe(200);
      const link = await capturedVerification(email);
      expect(link.origin).toBe(baseURL);
      const actualToken = link.searchParams.get('token')!;
      if (variation === 'expired') expect(await expireVerificationToken(actualToken)).toBe('1');
      else link.searchParams.set('token', crypto.randomUUID());
      const refresh = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/refresh');
      let release = () => {};
      const guestGate = new Promise<void>((resolve) => { release = resolve; });
      await page.route(new URL(profilePath, baseURL).href, async (route) => {
        await guestGate;
        await route.continue();
      }, { times: 1 });
      const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === '/api/auth/verify');
      try {
        await page.goto(link.href);
        expect((await response).status()).toBe(expectedStatus);
        await expect(page.getByRole('alert')).toContainText(message);
        await expect(page.getByRole('link', { name: 'log in', exact: true })).toHaveCount(0);
        await expect(page.getByRole('link', { name: /resend/i })).toHaveCount(0);
      } finally {
        release();
      }
      expect((await refresh).status()).toBe(401);
      expect(await readDatabase(`
        SELECT u.enabled FROM users u JOIN verification_tokens v ON v.user_id = u.user_id
        WHERE v.token = ${uuid(actualToken)}::text
      `)).toBe('f');
    });
}

const googleScript = 'https://accounts.google.com/gsi/client';
const controlledGoogle = `
  let configured = false;
  window.google = { accounts: { id: {
    initialize({ client_id }) {
      configured = client_id === 'synthetic';
      document.documentElement.dataset.qaGoogleClient = configured ? 'configured' : client_id ? 'other' : 'missing';
    },
    renderButton(host) {
      if (!configured) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Synthetic Google sign-in';
      button.addEventListener('click', () => {
        document.documentElement.dataset.qaGoogleClick = 'observed';
      });
      host.append(button);
    },
  } } };
`;
const googleClientMissing = process.env.QA_GOOGLE_CLIENT_MISSING === '1';
const googleModes = googleClientMissing ? ['missing-client'] : ['blocked-script', 'late-script'];
for (const mode of googleModes) {
  for (const [route, submit] of [['login', 'Sign in'], ['signup', 'Sign Up']] as const) {
    test(`AUTH-022 ${route}-${mode}-keeps-google-availability-scoped`,
      { tag: ['@B1', '@controlled'] }, async ({ page }) => {
        const requests: string[] = [];
        page.on('request', request => {
          if (new URL(request.url()).pathname === '/api/auth/googleSignIn') requests.push(request.method());
        });
        const googleButton = page.getByRole('button', { name: 'Synthetic Google sign-in', exact: true });
        const bookend = page.getByRole('button', { name: submit, exact: true });
        if (mode === 'blocked-script') {
          await page.route(googleScript, interception => interception.abort('blockedbyclient'));
          const blocked = page.waitForEvent('requestfailed', request => request.url() === googleScript);
          await page.goto('/auth/' + route);
          await blocked;
        } else {
          let release = () => {};
          const gate = new Promise<void>(resolve => { release = resolve; });
          await page.route(googleScript, async interception => {
            await gate;
            await interception.fulfill({ contentType: 'application/javascript', body: controlledGoogle });
          });
          const loaded = page.waitForResponse(response => response.url() === googleScript);
          try {
            await page.goto('/auth/' + route, { waitUntil: 'commit' });
            await expect(bookend).toBeVisible();
            await expect(googleButton).toHaveCount(0);
          } finally {
            release();
          }
          expect((await loaded).status()).toBe(200);
          await page.waitForLoadState('load');
          if (route === 'login') {
            await expect(page.locator('html')).toHaveAttribute('data-qa-google-client',
              googleClientMissing ? 'missing' : 'configured');
          }
        }
        if (route === 'login' && mode === 'late-script') {
          await expect(googleButton).toBeVisible();
          await googleButton.click();
          await expect(page.locator('html')).toHaveAttribute('data-qa-google-click', 'observed');
        } else {
          await expect(googleButton).toHaveCount(0);
        }
        await expect(bookend).toBeVisible();
        expect(requests).toEqual([]);
        expect((await page.request.get(profilePath)).status()).toBe(401);
      });
  }
}

test('AUTH-021 rejected-google-callback-does-not-attempt-dashboard-navigation',
  { tag: ['@B1', '@controlled', '@known-defect'] }, async ({ page }) => {
    await page.addInitScript(() => {
      const visit: string[] = [];
      const push = history.pushState.bind(history);
      const replace = history.replaceState.bind(history);
      function target(url: Parameters<History['pushState']>[2]) {
        if (url) visit.push(new URL(url, location.href).pathname);
        document.documentElement.dataset.qaGoogleNavigation = JSON.stringify(visit);
      }
      history.pushState = (data, unused, url) => { target(url); push(data, unused, url); };
      history.replaceState = (data, unused, url) => { target(url); replace(data, unused, url); };
    });
    await page.route(googleScript, route => route.fulfill({
      contentType: 'application/javascript',
      body: `
        window.google = { accounts: { id: {
          initialize({ callback }) { this.receive = callback; },
          renderButton(host) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Synthetic Google callback';
            button.addEventListener('click', () => this.receive({ credential: 'rejected-local-fixture' }));
            host.append(button);
          },
        } } };
      `,
    }));
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/refresh');
    await page.goto('/auth/login');
    expect((await refreshed).status()).toBe(401);
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/googleSignIn');
    const possibleProfile = page.waitForResponse(
      response => new URL(response.url()).pathname === profilePath, { timeout: 2500 },
    ).catch(error => {
      if (error instanceof Error && error.name === 'TimeoutError') return undefined;
      throw error;
    });
    await page.getByRole('button', { name: 'Synthetic Google callback', exact: true }).press('Enter');
    expect((await rejected).status()).toBe(401);
    const checkedProfile = await possibleProfile;
    if (checkedProfile) expect(checkedProfile.status()).toBe(401);
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === '/auth/login');
    expect((await page.request.get(profilePath)).status()).toBe(401);
    const routes: string[] = JSON.parse(await page.locator('html').getAttribute('data-qa-google-navigation') ?? '[]');
    const signature = Boolean(checkedProfile) && routes.includes('/app') && routes.at(-1) === '/auth/login';
    if (signature) {
      test.info().annotations.push({ type: 'issue', description: 'QA-013' });
      test.fail(true, 'QA-013: rejected actions still trigger a dashboard navigation that the route guard reverses');
    }
    await test.step('Rejected credential never attempts to enter the dashboard', () => {
      expect(routes).not.toContain('/app');
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-013' });
    test.fail(true, 'Remove the QA-013 exception when a rejected credential never navigates');
  });

test('AUTH-009 email-sent-page-and-reload-are-static', b1, async ({ page, session }) => {
  const initiallyCaptured = await mailCount();
  await page.goto('/auth/email-sent');
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  expect(await mailCount()).toBe(initiallyCaptured);
  const request = await session();
  const email = newEmail('email-sent');
  expect((await register(request, email)).status()).toBe(200);
  const count = await mailCount();
  for (const visit of ['open', 'reload']) {
    if (visit === 'open') await page.goto('/auth/email-sent');
    else await page.reload();
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    await expect(page.getByText(/please follow the link in the email/i)).toBeVisible();
  }
  expect(await mailCount()).toBe(count);
  const loginResponse = await request.post('/api/auth/login', { data: { email, password: accountPassword } });
  expect(loginResponse.status()).toBe(401);
});

test('AUTH-010 verified-new-user-is-routed-to-onboarding', b1, async ({ page, session, baseURL }) => {
  const request = await session();
  const email = newEmail('onboarding-login');
  expect((await register(request, email)).status()).toBe(200);
  const link = await capturedVerification(email);
  expect(link.origin).toBe(baseURL);
  const verification = await request.get('/api/auth/verify', { params: { token: link.searchParams.get('token')! } });
  expect(verification.status()).toBe(200);
  expect(await browserLogin(page, email)).toMatchObject({ email, roles: ['USER'], onboardingCompleted: false });
  await expect(page).toHaveURL((url) => url.pathname === '/onboarding');
  await page.reload();
  await expect(page).toHaveURL((url) => url.pathname === '/onboarding');
});

test('AUTH-011 invalid-sign-in-fields-do-not-submit-and-correction-signs-in', b1, async ({ page }) => {
  await page.goto('/auth/login');
  const address = page.getByRole('textbox', { name: 'Email', exact: true });
  const password = page.getByLabel('Password', { exact: true });
  const submit = page.getByRole('button', { name: 'Sign in', exact: true });
  const loginPath = '/api/auth/login';
  let logins = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === loginPath) logins++;
  });
  for (const [email, pass, errors] of [
    ['', '', ['Email is required', 'Password is required']],
    ['', accountPassword, ['Email is required']],
    ['malformed-email', accountPassword, ['Invalid email format']],
    [accounts.buyer, '', ['Password is required']],
  ] as const) {
    await address.fill(email);
    await password.fill(pass);
    await submit.click();
    for (const error of errors) await expect(page.getByText(error, { exact: true })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === '/auth/login');
    expect(logins).toBe(0);
  }
  await address.fill(accounts.buyer);
  await password.fill(accountPassword);
  const response = page.waitForResponse(candidate => candidate.request().method() === 'POST'
    && new URL(candidate.url()).pathname === loginPath);
  await submit.click();
  expect((await response).status()).toBe(200);
  await expect(page).toHaveURL(url => url.pathname === '/app');
  expect(logins).toBe(1);
});

for (const [variation, status] of [['unknown-account', 404], ['wrong-credential', 401], ['unverified-account', 401]] as const) {
  test('AUTH-012 ' + variation + '-sign-in-stays-unauthenticated', b1, async ({ page, session }) => {
    const email = variation === 'wrong-credential' ? accounts.buyer : newEmail(variation);
    if (variation === 'unverified-account') expect((await register(await session(), email)).status()).toBe(200);
    await page.goto('/auth/login');
    await page.getByRole('textbox', { name: 'Email' }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(variation === 'wrong-credential' ? crypto.randomUUID() : accountPassword);
    const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === '/api/auth/login');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    expect((await response).status()).toBe(status);
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    expect((await page.request.get(profilePath)).status()).toBe(401);
    const cookies = await page.context().cookies();
    expect(cookies.some(({ name }) => name === 'JWT_TOKEN' || name === 'REFRESH_TOKEN')).toBe(false);
  });
}

test('AUTH-012 sign-in-service-outage-keeps-protected-state-closed-and-retries',
  { tag: ['@B1', '@controlled'] }, async ({ page }) => {
    const path = '/api/auth/login';
    await page.goto('/auth/login');
    const address = page.getByRole('textbox', { name: 'Email', exact: true });
    const password = page.getByLabel('Password', { exact: true });
    const submit = page.getByRole('button', { name: 'Sign in', exact: true });
    await address.fill(accounts.buyer);
    await password.fill(accountPassword);
    await page.route(url => url.pathname === path, route =>
      route.fulfill({ status: 503, json: { message: 'Synthetic sign-in outage' } }), { times: 1 });
    const login = () => page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path);
    const denied = login();
    await submit.click();
    expect((await denied).status()).toBe(503);
    await expect(page).toHaveURL(url => url.pathname === '/auth/login');
    await expect(address).toHaveValue(accounts.buyer);
    await expect(submit).toBeEnabled();
    expect((await page.request.get(profilePath)).status()).toBe(401);
    expect((await page.context().cookies()).some(({ name }) => ['JWT_TOKEN', 'REFRESH_TOKEN'].includes(name))).toBe(false);
    const retried = login();
    await submit.click();
    expect((await retried).status()).toBe(200);
    await expect(page).toHaveURL(url => url.pathname === '/app');
    expect((await page.request.get(profilePath)).status()).toBe(200);
  });

async function openRecovery(page: Page) {
  const writes: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path !== '/api/auth/refresh') writes.push(path);
  });
  await page.goto('/auth/forgot-password');
  return {
    writes,
    email: page.getByRole('textbox', { name: 'Enter email address' }),
    continue: page.getByRole('button', { name: 'Continue', exact: true }),
  };
}

test('AUTH-015 recovery-email-validation-and-local-code-step', b1, async ({ page }) => {
  const recovery = await openRecovery(page);
  const count = await mailCount();
  await recovery.continue.click();
  expect(await recovery.email.evaluate((element: HTMLInputElement) => element.validity.valueMissing)).toBe(true);
  await recovery.email.fill('invalid-email');
  await recovery.continue.click();
  expect(await recovery.email.evaluate((element: HTMLInputElement) => element.validity.typeMismatch)).toBe(true);
  await expect(page.getByRole('heading', { name: 'Forgot your password' })).toBeVisible();
  await recovery.email.fill(accounts.buyer);
  await recovery.continue.click();
  await expect(page.getByRole('heading', { name: 'Enter code' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to Sign In' }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/auth/forgot-password');
  expect(recovery.writes).toEqual([]);
  expect(await mailCount()).toBe(count);
});

for (const [id, variation, length] of [
  ['AUTH-016', 'local-password-step-does-not-change-server-credentials', 4],
  ['AUTH-028', 'blank-code-and-resend-do-not-change-server-credentials', 0],
  ['AUTH-028', 'partial-code-and-resend-do-not-change-server-credentials', 1],
] as const) {
  test(id + ' ' + variation, b1, async ({ page, session }) => {
    const recovery = await openRecovery(page);
    const count = await mailCount();
    await recovery.email.fill(accounts.buyer);
    await recovery.continue.click();
    await expect(page.getByRole('heading', { name: 'Enter code' })).toBeVisible();
    const digits = page.locator('.otp-container input');
    await expect(digits).toHaveCount(4);
    for (let index = 0; index < length; index++) await digits.nth(index).fill(String(index + 1));
    if (length < 4) {
      await page.getByRole('button', { name: 'Send it again!' }).click();
      await expect(digits.first()).toHaveValue(length ? '1' : '');
      await expect(digits.nth(1)).toHaveValue('');
    }
    await recovery.continue.click();
    const proposed = crypto.randomUUID();
    await page.getByLabel('Password', { exact: true }).fill(proposed);
    await page.getByLabel('Confirm Password', { exact: true }).fill(proposed);
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    expect(recovery.writes).toEqual([]);
    expect(await mailCount()).toBe(count);
    const api = await session();
    expect((await api.post('/api/auth/login', { data: { email: accounts.buyer, password: proposed } })).status()).toBe(401);
    expect((await login(api, accounts.buyer)).email).toBe(accounts.buyer);
  });
}

test('AUTH-017 unused-recovery-endpoint-cannot-send-mail-or-reset-password', { tag: ['@B1', '@http'] }, async ({ session }) => {
  const count = await mailCount();
  for (const email of [undefined, accounts.buyer, accounts.creator, accounts.admin]) {
    const request = await session(email);
    const bootstrap = await request.get('/api/auth/csrf');
    expect(bootstrap.status()).toBe(200);
    const headers = { ...await csrfHeaders(request), 'Content-Type': 'application/json' };
    for (const target of [accounts.buyer, newEmail('unknown-recovery')]) {
      expect((await request.post('/api/auth/forgot', { headers, data: JSON.stringify(target) })).status()).toBe(400);
    }
  }
  expect(await mailCount()).toBe(count);
  expect((await login(await session(), accounts.buyer)).email).toBe(accounts.buyer);
});
