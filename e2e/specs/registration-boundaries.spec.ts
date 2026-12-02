import type { Page } from '@playwright/test';
import { accounts, accountPassword, csrfHeaders, expect, profilePath, test } from '../fixtures';
const fields = { firstName: 'Boundary', lastName: 'Regression', password: accountPassword };
const email = () => 'registration-' + crypto.randomUUID().replaceAll('-', '') + '@example.test';
async function fill(page: Page, data: { email: string; firstName: string; lastName: string; password: string }) {
  await page.getByLabel('First Name', { exact: true }).fill(data.firstName);
  await page.getByLabel('Last Name', { exact: true }).fill(data.lastName);
  await page.getByLabel('Email', { exact: true }).fill(data.email);
  await page.getByLabel('Password', { exact: true }).fill(data.password);
  await page.getByLabel('Confirm Password', { exact: true }).fill(data.password);
}
for (const [field, lengths, minimum, maximum] of [
  ['firstName', [1, 7, 8, 50, 51], 8, 50], ['lastName', [0, 1, 50, 51], 1, 50], ['password', [1, 7, 8, 64, 65], 8, 64],
] as const) {
  for (const length of lengths) {
    test('AUTH-003 ' + field.toLowerCase() + '-length-' + length + '-api-and-browser-contract', { tag: '@B1' }, async ({ page, session }) => {
      const data = { ...fields, email: email(), [field]: 'x'.repeat(length) };
      const request = await session();
      expect((await request.get('/api/auth/csrf')).status()).toBe(200);
      const api = await request.post('/api/auth/register', { headers: await csrfHeaders(request), data });
      const accepted = length >= minimum && length <= maximum;
      expect(api.status()).toBe(accepted ? 200 : 400);
      if (!accepted) expect((await api.json()).errors).toHaveProperty(field);
      await page.goto('/auth/signup');
      await fill(page, { ...data, email: email() });
      if (length === 0) {
        let writes = 0;
        page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/auth/register') writes++; });
        await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
        expect(await page.locator('input[name="' + field + '"]').evaluate((element: HTMLInputElement) => element.validity.valueMissing)).toBe(true);
        expect(writes).toBe(0);
      } else {
        const sent = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/register');
        await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
        expect((await sent).status()).toBe(accepted ? 200 : 400);
        if (accepted) await expect(page).toHaveURL(/\/auth\/email-sent$/);
        else {
          await expect(page.getByRole('alert')).toBeVisible();
          await expect(page.getByRole('button', { name: 'Sign Up', exact: true })).toBeEnabled();
        }
      }
      expect((await page.request.get(profilePath)).status()).toBe(401);
    });
  }
}
for (const variation of ['firstName', 'lastName', 'email', 'password', 'confirmPassword', 'malformed-email', 'mismatch']) {
  test('AUTH-002 ' + variation.toLowerCase() + '-client-validation-blocks-registration', { tag: '@B1' }, async ({ page }) => {
    await page.goto('/auth/signup');
    await fill(page, { ...fields, email: email() });
    let writes = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/auth/register') writes++; });
    const target = variation === 'malformed-email' ? 'email' : variation === 'mismatch' ? 'confirmPassword' : variation;
    await page.locator('input[name="' + target + '"]').fill(variation === 'malformed-email' ? 'not-an-email' : variation === 'mismatch' ? 'different-valid-password' : '');
    await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
    if (variation === 'mismatch') await expect(page.getByText('Passwords do not match', { exact: true })).toBeVisible();
    else expect(await page.locator('input[name="' + target + '"]').evaluate((element: HTMLInputElement) => !element.validity.valid)).toBe(true);
    expect(writes).toBe(0);
    await expect(page).toHaveURL(/\/auth\/signup$/);
    await fill(page, { ...fields, email: email() });
    const corrected = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/register');
    await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
    expect((await corrected).status()).toBe(200);
    await expect(page).toHaveURL(/\/auth\/email-sent$/);
    expect(writes).toBe(1);
  });
}

test('AUTH-004 duplicate-and-whitespace-rejected-with-recoverable-browser-feedback', { tag: '@B1' }, async ({ page, session }) => {
  const request = await session();
  expect((await request.get('/api/auth/csrf')).status()).toBe(200);
  for (const data of [{ ...fields, email: accounts.buyer }, { ...fields, email: email(), firstName: ' '.repeat(8) }, { ...fields, email: email(), lastName: ' ' }]) {
    const response = await request.post('/api/auth/register', { headers: await csrfHeaders(request), data });
    const expected = data.email === accounts.buyer ? 401 : 400;
    expect(response.status()).toBe(expected);
    await page.goto('/auth/signup');
    await fill(page, data);
    const sent = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === '/api/auth/register');
    await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
    expect((await sent).status()).toBe(expected);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign Up', exact: true })).toBeEnabled();
  }
});

test('AUTH-004 pending-registration-disables-inputs-and-prevents-duplicate-submit', { tag: ['@B1', '@controlled'] }, async ({ page }) => {
  await page.goto('/auth/signup');
  await fill(page, { ...fields, email: email() });
  let writes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/auth/register', async (route) => { writes++; await gate; await route.continue(); });
  await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Signing up…', exact: true })).toBeDisabled();
  for (const name of ['firstName', 'lastName', 'email', 'password', 'confirmPassword']) await expect(page.locator('input[name="' + name + '"]')).toBeDisabled();
  await page.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(writes).toBe(1);
  release();
  await expect(page).toHaveURL(/\/auth\/email-sent$/);
  expect(writes).toBe(1);
});

test('AUTH-005 fresh-guest-registration-bootstrap-and-csrf-rejection', { tag: '@B1' }, async ({ page, session }) => {
  const request = await session();
  const data = { ...fields, email: email() };
  const missing = await request.post('/api/auth/register', { data });
  expect(missing.status()).toBe(401);
  expect((await request.get('/api/auth/csrf')).status()).toBe(200);
  const mismatch = await request.post('/api/auth/register', { headers: { 'X-XSRF-TOKEN': 'synthetic-mismatch' }, data });
  expect(mismatch.status()).toBe(401);
  await page.goto('/auth/signup');
  await fill(page, data);
  const bootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/csrf');
  const sent = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/register');
  await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
  expect((await bootstrap).status()).toBe(200);
  const registration = await sent;
  expect(registration.status()).toBe(200);
  expect(Boolean(registration.request().headers()['x-xsrf-token'])).toBe(true);
  await expect(page).toHaveURL(/\/auth\/email-sent$/);
});
