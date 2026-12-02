import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const test = base.extend<{ session: (email?: string) => Promise<APIRequestContext> }>({
  session: async ({ playwright, baseURL }, use) => {
    const contexts: APIRequestContext[] = [];
    try {
      await use(async (email) => {
        const request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
        contexts.push(request);
        if (email) await login(request, email);
        return request;
      });
    } finally {
      await Promise.all(contexts.map((request) => request.dispose()));
    }
  },
  context: async ({ context, baseURL }, use) => {
    await context.route('**/*', (route) => (
      new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort()
    ));
    await use(context);
  },
});
export { expect };

export const profilePath = '/api/user/userInfo';
export const accountPassword = process.env.QA_ACCOUNT_PASSWORD!;
export const accounts = {
  buyer: 'buyer@example.test',
  buyerTwo: 'buyer-two@example.test',
  creator: 'creator@example.test',
  creatorTwo: 'creator-two@example.test',
  admin: 'admin@example.test',
};

export async function profile(request: APIRequestContext) {
  const response = await request.get(profilePath);
  expect(response.status(), 'signed-in profile HTTP status').toBe(200);
  return response.json();
}

export async function login(request: APIRequestContext, email: string, password = accountPassword) {
  const response = await request.post('/api/auth/login', { data: { email, password } });
  expect(response.status(), 'login HTTP status').toBe(200);
  return profile(request);
}

export async function browserLogin(page: Page, email: string, password = accountPassword) {
  if (new URL(page.url()).pathname !== '/auth/login') await page.goto('/auth/login');
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === '/api/auth/login'
    && candidate.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  expect((await response).status(), 'browser login HTTP status').toBe(200);
  await expect(page).toHaveURL(/\/(app|onboarding)\/?$/);
  return profile(page.request);
}

export async function browserLogout(page: Page) {
  await page.locator('button.user-profile-button').filter({ visible: true }).click();
  const loggedOut = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/logout'
    && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Logout', exact: true }).click();
  expect((await loggedOut).status()).toBe(200);
  await expect(page).toHaveURL((url) => url.pathname === '/');
}

export async function browserRegister(page: Page, email: string) {
  await page.goto('/auth/signup');
  await page.getByLabel('First Name').fill('Verification');
  await page.getByLabel('Last Name').fill('Regression');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(accountPassword);
  await page.getByLabel('Confirm Password', { exact: true }).fill(accountPassword);
  const registration = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/register' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
  expect((await registration).status()).toBe(200);
}

export async function register(request: APIRequestContext, email: string) {
  const csrf = await request.get('/api/auth/csrf');
  expect(csrf.status()).toBe(200);
  return request.post('/api/auth/register', {
    headers: { 'X-XSRF-TOKEN': (await csrf.json()).token },
    data: { firstName: 'Regression', lastName: 'Registration', email, password: accountPassword },
  });
}

export async function capturedVerification(email: string) {
  const mail = JSON.parse(await readFile(join(process.env.QA_MAIL_DIRECTORY!, email + '.json'), 'utf8'));
  expect(mail.personalizations[0].to[0].email).toBe(email);
  return new URL(mail.content[0].value.split('Click the following link to verify: ')[1]);
}

export async function verifiedAccount(request: APIRequestContext, label: string) {
  if (!/^[a-z0-9-]{1,31}$/.test(label)) throw new Error('Expected a synthetic account label of at most 31 characters');
  // Keep the local part within the email contract's 64-character limit.
  const email = label + '-' + crypto.randomUUID().replaceAll('-', '') + '@example.test';
  expect((await register(request, email)).status()).toBe(200);
  const verification = await capturedVerification(email);
  const response = await request.get('/api/auth/verify', { params: { token: verification.searchParams.get('token')! } });
  expect(response.status()).toBe(200);
  const identity = await login(request, email);
  return { id: identity.id as string, email };
}

export async function csrfHeaders(request: APIRequestContext) {
  const cookie = (await request.storageState()).cookies.find(({ name }) => name === 'XSRF-TOKEN');
  if (!cookie?.value) throw new Error('Missing server-issued CSRF cookie');
  return { 'X-XSRF-TOKEN': cookie.value };
}

export async function unusableAccessCookie(state: 'malformed' | 'expired') {
  if (state === 'malformed') return 'malformed-test-token';
  const file = process.env.QA_EXPIRED_COOKIE_PATH;
  if (!file) throw new Error('Expected the isolated expired access cookie fixture');
  return readFile(file, 'utf8');
}

export async function createProduct(request: APIRequestContext, type: string, name: string) {
  const response = await request.post('/api/products', {
    data: { type, name, status: 'DRAFT' },
    headers: await csrfHeaders(request),
  });
  expect(response.status(), 'Product creation HTTP status').toBe(201);
  return response.json();
}

export const privateArticle = 'Synthetic private Article body';

export async function readyCourse(request: APIRequestContext, name: string, price = 'free') {
  const draft = await createProduct(request, 'COURSE', name);
  const section = draft.details.sections[0];
  const headers = await csrfHeaders(request);
  const lesson = await request.post(`/api/products/${draft.id}/sections/${section.id}/lessons`, {
    headers,
    data: { type: 'ARTICLE', title: 'Regression Article', content: privateArticle, position: 1 },
  });
  expect(lesson.status(), 'Article creation HTTP status').toBe(201);
  const response = await request.patch('/api/products/' + draft.id, {
    headers, data: { price, description: 'Synthetic Product description' },
  });
  expect(response.status(), 'Course pricing HTTP status').toBe(200);
  return response.json();
}

export async function readyConsultation(request: APIRequestContext, name: string, price: string) {
  const response = await request.post('/api/products', {
    headers: await csrfHeaders(request),
    data: {
      type: 'CONSULTATION', name, price, status: 'DRAFT',
      details: {
        durationMinutes: 60, meetingMethod: 'PHONE',
        weeklyAvailability: [{ day: 'MONDAY', enabled: true, windows: [{ startTime: '09:00', endTime: '12:00' }] }],
      },
    },
  });
  expect(response.status(), 'Consultation creation HTTP status').toBe(201);
  return response.json();
}

export async function publish(request: APIRequestContext, id: string) {
  const response = await request.patch('/api/products/' + id, {
    headers: await csrfHeaders(request), data: { status: 'PUBLISHED' },
  });
  expect(response.status(), 'Publish HTTP status').toBe(200);
  return response.json();
}

export async function checkout(request: APIRequestContext, productIds: string[]) {
  const response = await request.post('/api/commerce/checkout-sessions', {
    headers: { ...await csrfHeaders(request), 'Idempotency-Key': crypto.randomUUID() },
    data: { productIds },
  });
  expect(response.status(), 'Checkout HTTP status').toBe(201);
  return response.json();
}

export async function refund(admin: APIRequestContext, orderId: string) {
  const response = await admin.post('/api/dev/commerce/orders/' + orderId + '/simulate', {
    headers: await csrfHeaders(admin), data: { outcome: 'REFUNDED' },
  });
  expect(response.status(), 'Refund HTTP status').toBe(200);
  return response.json();
}

export function observeSessionCancellation(page: Page) {
  let loggedCancellation = false;
  const checks: Promise<boolean>[] = [];
  const observe = (message: import('@playwright/test').ConsoleMessage) => {
    if (message.type() !== 'error') return;
    if (/CanceledError|Session changed/.test(message.text())) loggedCancellation = true;
    for (const argument of message.args()) checks.push(argument.evaluate(value => {
      if (!value || typeof value !== 'object') return false;
      const error = value as { name?: unknown; message?: unknown };
      return error.name === 'CanceledError' || error.message === 'Session changed';
    }).catch(() => false));
  };
  page.on('console', observe);
  return async () => {
    page.off('console', observe);
    return loggedCancellation || (await Promise.all(checks)).some(Boolean);
  };
}

export async function openProductFromSearch(page: Page, title: string, guest = false, keyboard = false) {
  const sessionPath = guest ? '/api/auth/refresh' : profilePath;
  const resolved = page.waitForResponse((response) => new URL(response.url()).pathname === sessionPath);
  await page.goto('/app/explore/search?term=' + encodeURIComponent(title));
  expect((await resolved).status(), 'session bootstrap HTTP status').toBe(guest ? 401 : 200);
  const card = page.locator('.product-box').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const open = card.getByRole('button', { name: 'View Product', exact: true });
  if (keyboard) await open.press('Enter');
  else await open.click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}
