import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { test, expect, accounts, accountPassword, browserLogin, browserRegister, capturedVerification, createProduct,
  csrfHeaders, login, profile, profilePath, publish, readyCourse, register, unusableAccessCookie, verifiedAccount } from '../fixtures';
import { expireRefreshTokensForUser, readDatabase, uuid } from '../postgres';

const httpCase = { tag: ['@B1', '@http'] };
const browserCase = { tag: '@B1' };

const changeProfile = async (request: APIRequestContext, data: Record<string, unknown>) =>
  request.put(profilePath, { headers: await csrfHeaders(request), data });

test('AUTH-001 signup-captures-mail-and-requires-verification', browserCase, async ({ page, baseURL }) => {
  const email = 'registration-' + crypto.randomUUID() + '@example.test';
  await browserRegister(page, email);
  await expect(page).toHaveURL((url) => url.pathname === '/auth/email-sent');
  const link = await capturedVerification(email);
  expect(link.origin).toBe(baseURL);
  expect(link.pathname).toBe('/verify-email');
  expect(Boolean(link.searchParams.get('token'))).toBe(true);
  const persisted = await readDatabase(`
    SELECT u.enabled, u.onboardingcompleted, r.role_name, u.auth_provider
    FROM users u JOIN user_roles ur ON u.user_id = ur.user_id JOIN roles r ON ur.role_id = r.role_id
    WHERE u.email = '${email}'
  `);
  expect(persisted).toBe('f|f|USER|LOCAL');
  const signIn = await page.request.post('/api/auth/login', { data: { email, password: accountPassword } });
  expect(signIn.status()).toBe(401);
  expect((await page.request.get(profilePath)).status()).toBe(401);
});

for (const [caseId, variant, status] of [
  ['AUTH-023', 'unknown-account', 404],
  ['AUTH-024', 'wrong-credential', 401],
  ['AUTH-025', 'unverified-account', 401],
] as const) {
  test(caseId + ' ' + variant, httpCase, async ({ request }) => {
    const email = variant === 'wrong-credential' ? accounts.buyer : variant + '@example.test';
    if (variant === 'unverified-account') expect((await register(request, email)).status()).toBe(200);
    const response = await request.post('/api/auth/login', {
      data: { email, password: variant === 'wrong-credential' ? crypto.randomUUID() : accountPassword },
    });
    expect(response.status()).toBe(status);
    expect((await request.storageState()).cookies.some(({ name }) => ['JWT_TOKEN', 'REFRESH_TOKEN'].includes(name))).toBe(false);
    expect((await request.get(profilePath)).status()).toBe(401);
  });
}

test('AUTH-026 existing-email-registration-rejected', httpCase, async ({ request }) => {
  const response = await register(request, accounts.buyer);
  expect(response.status()).toBe(401);
  expect(existsSync(join(process.env.QA_MAIL_DIRECTORY!, accounts.buyer + '.json'))).toBe(false);
  expect((await login(request, accounts.buyer)).email).toBe(accounts.buyer);
});

test('SEC-004 auth-route-csrf-exclusions-preserve-registration-protection', httpCase, async ({ request }) => {
  const email = 'csrf-registration-' + crypto.randomUUID() + '@example.test';
  const registration = await request.post('/api/auth/register', {
    data: { email, firstName: 'Regression', lastName: 'Registration', password: accountPassword },
  });
  expect(registration.status()).toBe(401);
  expect(existsSync(join(process.env.QA_MAIL_DIRECTORY!, email + '.json'))).toBe(false);
  expect((await register(request, email)).status()).toBe(200);
  expect(existsSync(join(process.env.QA_MAIL_DIRECTORY!, email + '.json'))).toBe(true);
  expect((await request.post('/api/auth/refresh')).status()).toBe(401);
  // An absent request body exercises request validation without a provider call.
  expect((await request.post('/api/auth/googleSignIn')).status()).toBe(400);
  const identity = await login(request, accounts.buyer);
  expect((await request.post('/api/auth/refresh')).status()).toBe(200);
  expect((await profile(request)).id).toBe(identity.id);
  expect((await request.post('/api/auth/logout')).status()).toBe(200);
  expect((await request.get(profilePath)).status()).toBe(401);
});

test('AUTH-010 verified-password-sign-in-reload', browserCase, async ({ page }) => {
  const identity = await browserLogin(page, accounts.buyer);
  expect(identity).toMatchObject({ email: accounts.buyer, onboardingCompleted: true, roles: ['USER'] });
  await page.reload();
  await expect(page).toHaveURL(/\/app\/?$/);
  expect((await profile(page.request)).id).toBe(identity.id);
});

test('NAV-007 auth-alias-query-and-fragment', browserCase, async ({ page }) => {
  for (const [legacy, canonical] of [
    ['signin', 'login'], ['login', 'login'], ['signup', 'signup'],
    ['verify-email', 'verify-email'], ['email-sent', 'email-sent'], ['forgot-password', 'forgot-password'],
  ]) {
    await page.goto('/about');
    const token = crypto.randomUUID();
    const verification = legacy === 'verify-email'
      ? page.waitForRequest(request => new URL(request.url()).pathname === '/api/auth/verify') : undefined;
    const query = legacy === 'verify-email' ? '?token=' + token : '?qa=alias';
    await page.goto('/' + legacy + query + '#marker');
    await expect(page).toHaveURL((url) => url.pathname === '/auth/' + canonical
      && url.search === query && url.hash === '#marker');
    if (verification) {
      const request = await verification;
      expect(new URL(request.url()).searchParams.get('token') === token).toBe(true);
    }
    await page.goBack();
    await expect(page).toHaveURL(url => url.pathname === '/about');
  }
});

test('SEC-001 missing-cookie-denies-private-reads-and-valid-role-readbacks-succeed', httpCase, async ({ playwright, session }) => {
  const origin = process.env.QA_BACKEND_HTTP;
  if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/)) throw new Error('Expected the runner backend HTTP origin');
  const guest = await playwright.request.newContext({ baseURL: origin });
  try {
    for (const path of [profilePath, '/api/entitlements/me', '/api/admin/users', '/']) {
      expect((await guest.get(path)).status(), path).toBe(401);
    }
    const buyer = await session(accounts.buyer);
    expect((await buyer.get(profilePath)).status()).toBe(200);
    expect((await buyer.get('/api/entitlements/me')).status()).toBe(200);
    expect((await buyer.get('/api/admin/users')).status()).toBe(403);
    const admin = await session(accounts.admin);
    expect((await admin.get('/api/admin/users')).status()).toBe(200);
  } finally {
    await guest.dispose();
  }
});

for (const cookieState of ['malformed', 'expired'] as const) {
  test(`SEC-001 ${cookieState}-access-cookie-denies-private-reads-over-http`, httpCase, async ({ playwright }) => {
    const origin = process.env.QA_BACKEND_HTTP;
    if (!origin?.match(/^http:\/\/127\.0\.0\.1:\d+$/)) throw new Error('Expected the runner backend HTTP origin');
    const token = await unusableAccessCookie(cookieState);
    const guest = await playwright.request.newContext({ baseURL: origin });
    try {
      for (const path of [profilePath, '/api/entitlements/me', '/api/admin/users', '/']) {
        const response = await guest.get(path, { headers: { Cookie: 'JWT_TOKEN=' + token } });
        expect(response.status(), path).toBe(401);
        expect(response.headersArray().some(header => header.name.toLowerCase() === 'set-cookie'
          && /^JWT_TOKEN=;.*Max-Age=0/i.test(header.value))).toBe(true);
        const body = await response.text();
        expect(body.includes('buyer@example.test') || body.includes(token)).toBe(false);
      }
    } finally {
      await guest.dispose();
    }
  });
}

test('SEC-002 public-read-matrix', httpCase, async ({ request, playwright, baseURL }) => {
  const creator = await login(request, accounts.creator);
  const product = await readyCourse(request, 'Regression public HTTP');
  await publish(request, product.id);
  const guest = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    for (const path of ['/testEndpoint', '/api/products/get-all-products-min',
      '/api/products/search?term=Regression', '/api/products/' + product.id,
      '/api/storefronts/' + creator.id, '/api/calendars/providers']) {
      const response = await guest.get(path);
      expect(response.status(), path.replace(/[a-f0-9-]{36}/g, '{fixture}')).toBe(200);
      if (path === '/testEndpoint') expect(await response.text()).toBe('Still now working mate.');
    }
  } finally {
    await guest.dispose();
  }
});

test('SEC-003 bearer-alone-cannot-authenticate', httpCase, async ({ request, playwright, baseURL }) => {
  const identity = await login(request, accounts.buyer);
  const token = (await request.storageState()).cookies.find(({ name }) => name === 'JWT_TOKEN');
  if (!token) throw new Error('Expected an issued JWT cookie');
  const bearer = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    expect((await bearer.get(profilePath, { headers: { Authorization: 'Bearer ' + token.value } })).status()).toBe(401);
    expect((await profile(request)).id).toBe(identity.id);
  } finally {
    await bearer.dispose();
  }
});

const mockBuild = process.env.QA_UI_MOCKS === '1';
test(`SEC-015 mocks-${mockBuild ? 'enabled' : 'disabled'}-browser-uses-local-reporting-api`, browserCase, async ({ page, baseURL, session }) => {
  const product = await readyCourse(await session(accounts.creator), 'Mock flag regression fixture');
  const messages = new Set<string>();
  page.on('console', message => {
    if (/^\[(USE_MOCKS|Mocks)\]/.test(message.text())) messages.add(message.text());
  });
  await browserLogin(page, accounts.creator);
  expect(messages.has('[USE_MOCKS] ' + String(mockBuild))).toBe(true);
  expect(messages.has('[Mocks] could not load ./_mocks (file not found)')).toBe(mockBuild);
  expect(messages.has('[Mocks] axios-mocks enabled')).toBe(false);
  const endpoint = '/api/creator/analytics/overview';
  const analytics = page.waitForResponse(response => new URL(response.url()).pathname === endpoint);
  await page.goto('/app/analytics');
  const response = await analytics;
  expect(new URL(response.url()).origin).toBe(baseURL);
  expect(response.status()).toBe(200);
  await expect(page.getByRole('region', { name: 'Business metrics' })).toBeVisible();
  await page.goto('/app/products');
  await expect(page.getByRole('link', { name: 'Open ' + product.name + ' product overview' })).toBeVisible();
});

for (const accessState of ['missing', 'expired'] as const) {
  const name = accessState === 'missing' ? 'refresh-rotates-and-consumed-cookie-fails'
    : 'expired-access-refreshes-and-rejects-consumed-cookie';
  test('SEC-006 ' + name, httpCase, async ({ request, playwright, baseURL }) => {
    const identity = await login(request, accounts.buyer);
    const priorState = await request.storageState();
    const expired = accessState === 'expired' ? await unusableAccessCookie('expired') : undefined;
    const cookies = expired
      ? priorState.cookies.map(cookie => cookie.name === 'JWT_TOKEN' ? { ...cookie, value: expired } : cookie)
      : priorState.cookies.filter(({ name }) => name !== 'JWT_TOKEN');
    const storageState = { ...priorState, cookies };
    const refresh = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true, storageState });
    const replay = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true, storageState });
    const savedIds = async () => (await readDatabase(`
      SELECT r.id FROM refresh_tokens r JOIN users u ON u.email = r.user_email
      WHERE u.user_id = ${uuid(identity.id)} ORDER BY r.id
    `)).split('\n').filter(Boolean);
    try {
      if (accessState === 'missing') expect((await refresh.get(profilePath)).status()).toBe(401);
      const before = await savedIds();
      const response = await refresh.post('/api/auth/refresh');
      expect(response.status()).toBe(200);
      expect(response.headers()['content-type']).toContain('text/plain');
      const prior = priorState.cookies.find(({ name }) => name === 'REFRESH_TOKEN');
      const current = (await refresh.storageState()).cookies.find(({ name }) => name === 'REFRESH_TOKEN');
      expect(Boolean(prior && current && prior.value !== current.value), 'refresh cookie was rotated').toBe(true);
      expect((await profile(refresh)).id).toBe(identity.id);
      const after = await savedIds();
      expect(after).toHaveLength(before.length);
      expect(after.filter(id => !before.includes(id))).toHaveLength(1);
      expect(before.filter(id => !after.includes(id))).toHaveLength(1);
      expect((await replay.post('/api/auth/refresh')).status()).toBe(401);
      expect((await replay.get(profilePath)).status()).toBe(401);
    } finally {
      await Promise.all([refresh.dispose(), replay.dispose()]);
    }
  });
}

test('SEC-007 missing-and-unknown-refresh-token', httpCase, async ({ request }) => {
  for (const headers of [undefined, { Cookie: 'REFRESH_TOKEN=synthetic-unknown-token' }]) {
    expect((await request.post('/api/auth/refresh', { headers })).status()).toBe(401);
    expect((await request.get(profilePath)).status()).toBe(401);
  }
});

test('SEC-007 expired-issued-refresh-cookie-cannot-establish-a-new-session', httpCase,
  async ({ request, playwright, baseURL }) => {
    const identity = await verifiedAccount(request, 'expired-refresh');
    expect(await expireRefreshTokensForUser(identity.id)).toBe('1');
    const original = await request.storageState();
    const context = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true,
      storageState: { ...original, cookies: original.cookies.filter(cookie => cookie.name !== 'JWT_TOKEN') },
    });
    try {
      expect((await context.get(profilePath)).status()).toBe(401);
      expect((await context.post('/api/auth/refresh')).status()).toBe(401);
      expect((await context.get(profilePath)).status()).toBe(401);
      expect((await context.storageState()).cookies.some(cookie => cookie.name === 'JWT_TOKEN')).toBe(false);
    } finally {
      await context.dispose();
    }
  });

for (const [role, email] of Object.entries({ USER: accounts.buyer, CREATOR: accounts.creator, ADMIN: accounts.admin })) {
  test('SEC-011 disabled-role-switch-' + role.toLowerCase(), httpCase, async ({ request }) => {
    const identity = await login(request, email);
    const changed = await request.put('/api/user/dev/role', {
      headers: await csrfHeaders(request), data: { role: role === 'USER' ? 'CREATOR' : 'USER' },
    });
    expect([403, 404]).toContain(changed.status());
    expect(await profile(request)).toMatchObject({ id: identity.id, roles: [role] });
  });
}

for (const [role, email] of [['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`SEC-013 ${role}-local-https-cookie-attributes-and-expired-access-recovery`, browserCase,
    async ({ page, baseURL }) => {
      const identity = await browserLogin(page, email);
      const browser = page.context();
      const cookies = await browser.cookies();
      const attributes = cookies.map(({ name, domain, secure, httpOnly, sameSite, path }) =>
        ({ name, domain, secure, httpOnly, sameSite, path }));
      const local = { domain: new URL(baseURL!).hostname, secure: true, sameSite: 'None', path: '/' };
      expect(attributes).toEqual(expect.arrayContaining([
        { ...local, name: 'JWT_TOKEN', httpOnly: true },
        { ...local, name: 'REFRESH_TOKEN', httpOnly: true },
        { ...local, name: 'XSRF-TOKEN', httpOnly: false },
      ]));
      const visible = await page.evaluate(() => document.cookie.split(';').map(c => c.trim().split('=')[0]));
      expect(visible).toContain('XSRF-TOKEN');
      expect(visible).not.toContain('JWT_TOKEN');
      expect(visible).not.toContain('REFRESH_TOKEN');
      const jwt = cookies.find(cookie => cookie.name === 'JWT_TOKEN')!;
      const originalRefresh = cookies.find(cookie => cookie.name === 'REFRESH_TOKEN')!;
      const claims = JSON.parse(Buffer.from(jwt.value.split('.')[1], 'base64url').toString('utf8'));
      expect(Number(jwt.expires) - Number(claims.exp)).toBeGreaterThan(60);
      await browser.addCookies([{ ...jwt, value: await unusableAccessCookie('expired') }]);
      const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/refresh');
      await page.reload();
      expect((await refresh).status()).toBe(200);
      await expect(page.locator('button.user-profile-button').filter({ visible: true })).toBeVisible();
      const renewed = (await browser.cookies()).find(cookie => cookie.name === 'REFRESH_TOKEN');
      expect(Boolean(renewed && renewed.value !== originalRefresh.value)).toBe(true);
      expect(await profile(page.request)).toMatchObject({ id: identity.id, roles: [role.toUpperCase()] });
      const response = await changeProfile(page.request, { title: 'Regression HTTPS cookie' });
      expect(response.status()).toBe(200);
      expect((await profile(page.request)).title).toBe('Regression HTTPS cookie');
      expect((await changeProfile(page.request, { title: identity.title ?? '' })).status()).toBe(200);
    });
}

for (const [kind, origin, allowed] of [
  ['configured', 'https://app.serious-debauchery.click', true],
  ['unapproved', 'https://unapproved.example.test', false],
  ['local-development', 'http://localhost:3000', false],
] as const) {
  test(`SEC-014 ${kind}-real-preflight-and-credentialed-methods`, httpCase, async ({ request }) => {
    const caller = await login(request, accounts.creator);
    const { id } = await createProduct(request, 'COURSE', 'CORS retained fixture ' + kind);
    const productPath = '/api/products/' + id;
    const csrf = await csrfHeaders(request);
    const newName = 'Synthetic CORS create ' + crypto.randomUUID();
    const before = await (await request.get(productPath)).json();
    const methods = [
      { method: 'GET', path: profilePath, status: 200 },
      { method: 'POST', path: '/api/products', status: 201, data: { type: 'COURSE', name: newName, status: 'DRAFT' } },
      { method: 'PUT', path: profilePath, status: 200, data: { title: 'Allowed cross-origin profile' } },
      { method: 'PATCH', path: productPath, status: 200, data: { name: 'Allowed cross-origin Product' } },
      { method: 'DELETE', path: productPath, status: 204 },
    ] as const;
    for (const { method, path } of methods) {
      const response = await request.fetch(path, { method: 'OPTIONS', headers: {
        Origin: origin, 'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'Content-Type,X-XSRF-TOKEN',
      } });
      expect(response.status()).toBe(allowed ? 200 : 403);
      const headers = response.headers();
      expect(headers['access-control-allow-origin']).toBe(allowed ? origin : undefined);
      expect(headers['access-control-allow-credentials']).toBe(allowed ? 'true' : undefined);
      if (allowed) {
        expect(headers['access-control-allow-methods'].split(/,\s*/)).toContain(method);
        expect(headers['access-control-allow-headers'].toLowerCase().split(/,\s*/))
          .toEqual(expect.arrayContaining(['content-type', 'x-xsrf-token']));
      }
    }
    try {
      for (const { method, path, status, ...body } of methods) {
        const response = await request.fetch(path, { method, ...body, headers: { Origin: origin, ...csrf } });
        expect(response.status(), method).toBe(allowed ? status : 403);
        expect(response.headers()['access-control-allow-origin']).toBe(allowed ? origin : undefined);
        expect(response.headers()['access-control-allow-credentials']).toBe(allowed ? 'true' : undefined);
        if (allowed && method === 'PATCH') {
          expect(await (await request.get(productPath)).json()).toMatchObject({ id, name: 'Allowed cross-origin Product' });
        }
      }
      const summaries = await request.get('/api/products/get-all-products-min', { params: { userId: caller.id } });
      expect(summaries.status()).toBe(200);
      expect((await summaries.json()).some((product: { title: string }) => product.title === newName)).toBe(allowed);
      const final = await request.get(productPath);
      expect(final.status()).toBe(allowed ? 404 : 200);
      if (!allowed) expect(await final.json()).toEqual(before);
      expect((await profile(request)).title).toBe(allowed ? 'Allowed cross-origin profile' : caller.title);
    } finally {
      if (allowed) expect((await changeProfile(request, { title: caller.title ?? '' })).status()).toBe(200);
    }
  });
}

test('PROF-011 caller-only-partial-update', httpCase, async ({ request, playwright, baseURL }) => {
  const caller = await login(request, accounts.buyer);
  const other = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const before = await login(other, accounts.buyerTwo);
    expect((await changeProfile(request, { userId: before.id, title: 'Regression own title' })).status()).toBe(200);
    expect(await profile(request)).toMatchObject({
      id: caller.id, title: 'Regression own title', firstName: caller.firstName,
      lastName: caller.lastName, roles: caller.roles,
    });
    expect(await profile(other)).toEqual(before);
  } finally {
    await other.dispose();
  }
});

test('PROF-012 trim-and-clear-public-fields', httpCase, async ({ request }) => {
  await login(request, accounts.buyerTwo);
  expect((await changeProfile(request, { title: 'Keep regression title', publicEmail: 'public@example.test' })).status()).toBe(200);
  expect((await changeProfile(request, { firstName: '  Trimmed  ', lastName: '', publicEmail: '' })).status()).toBe(200);
  expect(await profile(request)).toMatchObject({ firstName: 'Trimmed', lastName: '', publicEmail: null, title: 'Keep regression title' });
  expect((await changeProfile(request, { firstName: '  ' })).status()).toBe(400);
  expect((await profile(request)).firstName).toBe('Trimmed');
});

for (const role of ['USER', 'CREATOR', 'ADMIN'] as const) {
  test(`PROF-013 ${role.toLowerCase()}-migrated-field-and-public-email-length-boundaries`, httpCase,
    async ({ request, session }) => {
      const identity = await verifiedAccount(request, 'profile-boundary');
      if (role !== 'USER') {
        const admin = await session(accounts.admin);
        const changed = await admin.patch('/api/admin/users/' + identity.id + '/role', {
          headers: await csrfHeaders(admin), data: { role },
        });
        expect(changed.status()).toBe(200);
        await login(request, identity.email);
      }
      expect((await profile(request)).roles).toEqual([role]);
      for (const [key, maximum] of Object.entries({
        firstName: 100, lastName: 100, title: 100, city: 100, country: 100,
        bio: 1000, taglineMission: 500, website: 255,
      })) {
        const value = 'x'.repeat(maximum);
        expect((await changeProfile(request, { [key]: value })).status(), key + ' accepts maximum').toBe(200);
        expect((await profile(request))[key]).toBe(value);
        const rejected = await changeProfile(request, { [key]: value + 'x', firstName: key === 'firstName' ? value + 'x' : 'Unwanted change' });
        expect(rejected.status(), key + ' rejects oversized input').toBe(400);
        expect((await rejected.json()).errors).toHaveProperty(key);
        expect((await profile(request))[key]).toBe(value);
        expect((await profile(request)).firstName).toBe('x'.repeat(100));
      }
      const limit = 'a'.repeat(64) + '@' + ['b', 'c', 'd', 'e'].map(label => label.repeat(63)).join('.');
      expect(limit).toHaveLength(320);
      expect((await changeProfile(request, { publicEmail: limit })).status()).toBe(200);
      expect((await profile(request)).publicEmail).toBe(limit);
      for (const publicEmail of ['a' + limit, 'not-an-email']) {
        const rejected = await changeProfile(request, { publicEmail, firstName: 'Unwanted change' });
        expect(rejected.status()).toBe(400);
        expect((await rejected.json()).errors).toHaveProperty('publicEmail');
        expect(await profile(request)).toMatchObject({ publicEmail: limit, firstName: 'x'.repeat(100), email: identity.email });
      }
    });
}

test('PROF-014 replace-and-clear-social-links', httpCase, async ({ request }) => {
  await login(request, accounts.buyer);
  const instagram = { platform: 'INSTAGRAM', url: 'https://example.test/old' };
  expect((await changeProfile(request, { socialLinks: [instagram] })).status()).toBe(200);
  const [original] = (await profile(request)).socialLinks;
  const edited = { id: original.id, platform: 'INSTAGRAM', url: 'https://example.test/edited' };
  const added = { platform: 'YOUTUBE', url: 'https://example.test/new' };
  expect((await changeProfile(request, { socialLinks: [edited, added] })).status()).toBe(200);
  const updated = await profile(request);
  expect(updated.socialLinks).toHaveLength(2);
  expect(updated.socialLinks).toEqual(expect.arrayContaining([expect.objectContaining(edited), expect.objectContaining(added)]));
  expect((await changeProfile(request, { city: 'Regression city' })).status()).toBe(200);
  expect((await profile(request)).socialLinks).toEqual(updated.socialLinks);
  expect((await changeProfile(request, { socialLinks: [] })).status()).toBe(200);
  expect((await profile(request)).socialLinks).toEqual([]);
});

test('PROF-016 profile-api-cannot-change-role-or-credentials', httpCase, async ({ request }) => {
  const identity = await verifiedAccount(request, 'protected-profile-fields');
  const before = await profile(request);
  expect(before).toMatchObject({ id: identity.id, roles: ['USER'], onboardingCompleted: false });
  const response = await changeProfile(request, {
    roles: ['ADMIN'], role: 'ADMIN', onboardingCompleted: !before.onboardingCompleted,
    email: 'different@example.test',
  });
  expect([200, 400]).toContain(response.status());
  expect(await profile(request)).toMatchObject({
    id: before.id, roles: before.roles, onboardingCompleted: before.onboardingCompleted, email: before.email,
  });
});
