import type { Page } from '@playwright/test';
import { accounts, browserLogin, csrfHeaders, expect, login, profile, profilePath, test } from '../fixtures';

const b1 = { tag: '@B1' };
async function resetProfile(page: Page, email: string) {
  await login(page.request, email);
  expect((await page.request.put(profilePath, { headers: await csrfHeaders(page.request), data: {
    firstName: 'Regression', lastName: 'Account', title: '', bio: '', taglineMission: '', website: '', publicEmail: '', socialLinks: [],
  } })).status()).toBe(200);
  await browserLogin(page, email);
}
for (const [role, email] of Object.entries({ user: accounts.buyer, creator: accounts.creator, admin: accounts.admin })) {
  test('PROF-004 ' + role + '-settings-save-persists-text-social-and-public-email-after-reload', b1, async ({ page }) => {
    await resetProfile(page, email);
    await page.goto('/app/settings?tab=profile');
    await expect(page.locator('.input-wrapper').filter({ has: page.locator('label').filter({ hasText: /^Email$/ }) }).locator('input')).toBeDisabled();
    const fields = { 'First Name': 'SavedProfile', 'Last Name': 'Regression', 'Title': 'Synthetic public title',
      'Bio': 'A synthetic biography long enough to pass the profile editor rules.', 'Tagline / Mission': 'Synthetic public mission',
      'Website': 'https://profile.example.test', 'Public email': 'public-' + role + '@example.test' };
    for (const [label, value] of Object.entries(fields)) await page.getByLabel(label, { exact: true }).fill(value);
    const handles = ['facebook', 'instagram', 'xPlatform', 'youtube', 'tiktok'];
    for (const name of handles) await page.locator('input[name="' + name + '"]').fill('synthetic-' + role);
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.getByText('Profile saved.', { exact: true })).toBeVisible();
    const persisted = await profile(page.request);
    expect(persisted).toMatchObject({ firstName: fields['First Name'], lastName: fields['Last Name'], title: fields.Title,
      bio: fields.Bio, taglineMission: fields['Tagline / Mission'], website: fields.Website, publicEmail: fields['Public email'], email });
    expect(persisted.socialLinks).toHaveLength(5);
    expect(persisted.socialLinks.every(({ url }: { url: string }) => url.endsWith('/synthetic-' + role))).toBe(true);
    await page.reload();
    for (const [label, value] of Object.entries(fields)) await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
    for (const name of handles) await expect(page.locator('input[name="' + name + '"]')).toHaveValue('synthetic-' + role);
  });
  test('PROF-005 ' + role + '-settings-validation-stops-write-then-corrects-and-clears-optionals', b1, async ({ page }) => {
    await resetProfile(page, email);
    await page.goto('/app/settings');
    let writes = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === profilePath && request.method() === 'PUT') writes++; });
    await page.getByLabel('Bio', { exact: true }).fill('Short');
    await page.getByLabel('Tagline / Mission', { exact: true }).fill('x');
    await page.getByLabel('Website', { exact: true }).fill('invalid website');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Your bio should be at least 30 characters long', { exact: true })).toBeVisible();
    await expect(page.getByText('Your tagline should be at least 10 characters', { exact: true })).toBeVisible();
    await expect(page.getByText('Enter a valid URL (e.g. https://example.com or www.example.com)', { exact: true })).toBeVisible();
    expect(writes).toBe(0);
    await page.getByLabel('Tagline / Mission', { exact: true }).fill('x'.repeat(121));
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Your tagline can not exceed 120 characters', { exact: true })).toBeVisible();
    expect(writes).toBe(0);
    await expect(page.getByLabel('Bio', { exact: true })).toHaveAttribute('maxlength', '250');
    await page.getByLabel('Bio', { exact: true }).fill('x'.repeat(251));
    expect((await page.getByLabel('Bio', { exact: true }).inputValue()).length).toBe(250);
    for (const label of ['Bio', 'Tagline / Mission', 'Website']) await page.getByLabel(label, { exact: true }).fill('');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Profile saved.', { exact: true })).toBeVisible();
    expect(writes).toBe(1);
    expect(await profile(page.request)).toMatchObject({ bio: '', taglineMission: '', website: '', publicEmail: null });
  });
  test('PROF-006 ' + role + '-avatar-and-phone-editing-disabled-without-requests', b1, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings');
    await expect(page.getByRole('button', { name: 'Change picture', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Remove picture', exact: true })).toBeDisabled();
    await expect(page.getByLabel('Phone number', { exact: true })).toBeDisabled();
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    await expect(page.getByText('Phone and profile image editing are not available yet.', { exact: true })).toBeVisible();
  });
  test('PROF-007 ' + role + '-account-controls-local-password-unchanged-and-no-deletion', b1, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings?tab=account');
    const before = await profile(page.request);
    const writes: string[] = [];
    page.on('request', (request) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && !request.url().endsWith('/api/auth/refresh')) writes.push(new URL(request.url()).pathname); });
    const password = page.locator('input[name="newPassword"]');
    const confirm = page.locator('input[name="confirmPassword"]');
    await password.fill('short'); await confirm.fill('different');
    await expect(page.locator('.input-wrapper.settings-form-input__error').filter({ has: password })).toHaveCount(1);
    await expect(page.getByText('Passwords do not match', { exact: true })).toBeVisible();
    await password.fill('proposed-synthetic-password'); await confirm.fill('proposed-synthetic-password');
    await expect(page.getByText('Passwords do not match', { exact: true })).toHaveCount(0);
    await page.getByLabel('Time Format', { exact: true }).fill('Synthetic time');
    await page.getByLabel('Currency', { exact: true }).fill('USD');
    for (const name of ['Save', 'Cancel', 'Delete Account']) await page.getByRole('button', { name, exact: true }).click();
    expect(writes).toEqual([]);
    expect(await profile(page.request)).toEqual(before);
    await page.reload();
    await expect(password).toHaveValue('');
    await expect(page.getByLabel('Currency', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Time Format', { exact: true })).toHaveValue('');
    const rejected = await page.request.post('/api/auth/login', { data: { email, password: 'proposed-synthetic-password' } });
    expect(rejected.status()).toBe(401);
    expect((await login(page.request, email)).id).toBe(before.id);
  });
  test('PROF-008 ' + role + '-payment-business-and-connect-local-only', b1, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/settings?tab=payment');
    const writes: string[] = [];
    page.on('request', (request) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && !request.url().endsWith('/api/auth/refresh')) writes.push(new URL(request.url()).pathname); });
    await page.getByLabel('Business Name', { exact: true }).fill('Synthetic business');
    await page.getByLabel('VAT / Tax ID', { exact: true }).fill('SYNTHETIC-VAT');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    expect(writes).toEqual([]);
    await page.reload();
    await expect(page.getByLabel('Business Name', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('VAT / Tax ID', { exact: true })).toHaveValue('');
  });
  for (const [slug, label] of [['subscriptions', 'Subscriptions'], ['privacy', 'Privacy'], ['notifications', 'Notifications']]) {
    test('PROF-009 ' + role + '-' + slug + '-placeholder-validation-correction-and-reload', b1, async ({ page }) => {
      await browserLogin(page, email);
      await page.goto('/app/settings?tab=' + slug);
      const writes: string[] = [];
      page.on('request', (request) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && !request.url().endsWith('/api/auth/refresh')) writes.push(new URL(request.url()).pathname); });
      const input = page.locator('.settings-page').getByLabel(label, { exact: true });
      await input.fill('x'); await input.blur();
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByText('Title must be at least 2 characters', { exact: true })).toBeVisible();
      await input.fill('Valid synthetic choice'); await input.blur();
      await expect(page.getByText('Title must be at least 2 characters', { exact: true })).toHaveCount(0);
      await input.fill('x'.repeat(51)); await input.blur();
      await expect(page.getByText('Titles must be 50 characters or fewer', { exact: true })).toBeVisible();
      await page.getByRole('tab', { name: 'Profile', exact: true }).click();
      await page.getByRole('tab', { name: label, exact: true }).click();
      await expect(input).toHaveValue('');
      await input.fill('Another synthetic preference');
      await page.reload();
      await expect(input).toHaveValue('');
      expect(writes).toEqual([]);
    });
  }
  test('PROF-019 ' + role + '-profile-read-forced-csrf-and-settings-save-use-real-cookies', b1, async ({ page }) => {
    await resetProfile(page, email);
    const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === profilePath && candidate.request().method() === 'GET');
    await page.goto('/app/settings');
    const get = await response;
    expect(get.status()).toBe(200);
    const headers = get.request().headers();
    expect(headers['x-csrf-force']).toBe('true');
    expect(Boolean(headers.cookie?.includes('JWT_TOKEN='))).toBe(true);
    await page.getByLabel('Title', { exact: true }).fill('CSRF client interoperability');
    const saved = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === profilePath && candidate.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const put = await saved;
    expect(put.status()).toBe(200);
    expect(Boolean(put.request().headers()['x-xsrf-token'])).toBe(true);
    expect((await profile(page.request)).title).toBe('CSRF client interoperability');
  });
}

for (const [role, email] of Object.entries({ user: accounts.buyer, creator: accounts.creator, admin: accounts.admin })) {
  test('SEC-005 ' + role + '-real-profile-csrf-rejection-keeps-edits-and-retries-with-cookie-pair', { tag: ['@B1', '@controlled'] }, async ({ page }) => {
    await resetProfile(page, email);
    await page.goto('/app/settings');
    await page.getByLabel('Title', { exact: true }).fill('Retained CSRF correction');
    let writes = 0;
    let release!: () => void;
    const retryGate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/user/userInfo', async (route) => {
      if (route.request().method() !== 'PUT') { await route.continue(); return; }
      writes++;
      if (writes === 1) await route.continue({ headers: { ...route.request().headers(), 'x-xsrf-token': 'synthetic-forced-mismatch' } });
      else { await retryGate; await route.continue(); }
    });
    const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const rejectedStatus = (await rejected).status();
    expect([401, 403]).toContain(rejectedStatus);
    expect((await profile(page.request)).title).toBe('');
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath
      && response.request().method() === 'PUT' && response.status() === 200);
    try {
      if (rejectedStatus === 403) {
        await expect(page.getByText('Could not save your profile. Please try again.', { exact: true })).toBeVisible();
        await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Retained CSRF correction');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
      }
      // A filter-originated 401 takes the existing cookie-refresh replay path;
      // a 403 is retried explicitly. Both must preserve the rejected write.
      await expect.poll(() => writes).toBe(2);
    } finally { release(); }
    expect((await saved).status()).toBe(200);
    expect((await profile(page.request)).title).toBe('Retained CSRF correction');
    expect(writes).toBe(2);
  });
}
