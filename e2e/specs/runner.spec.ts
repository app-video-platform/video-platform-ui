import { test, expect, accounts, browserLogin, csrfHeaders, login, privateArticle,
  profile, profilePath, publish, readyCourse } from '../fixtures';

const p0 = { tag: ['@P0', '@pilot'] };
const p0Http = { tag: ['@P0', '@pilot', '@http'] };

test('F0 identity-and-course', { tag: ['@F0', '@http'] }, async ({ playwright, baseURL }) => {
  const roleByEmail = [
    [accounts.buyer, 'USER'], [accounts.buyerTwo, 'USER'],
    [accounts.creator, 'CREATOR'], [accounts.creatorTwo, 'CREATOR'], [accounts.admin, 'ADMIN'],
  ];
  const identities = new Set();
  const creator = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  const guest = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    for (const [email, role] of roleByEmail) {
      const session = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
      try {
        const identity = await login(session, email);
        expect(identity.email).toBe(email);
        expect(identity.roles).toEqual([role]);
        identities.add(identity.id);
      } finally {
        await session.dispose();
      }
    }
    expect(identities.size).toBe(5);
    const owner = await login(creator, accounts.creator);
    const draft = await readyCourse(creator, 'Regression F0 Course');
    expect(draft.userId).toBe(owner.id);
    expect(draft.status).toBe('DRAFT');
    expect((await guest.get(profilePath)).status()).toBe(401);
    expect((await guest.get('/api/products/' + draft.id)).status()).toBe(403);
    expect((await publish(creator, draft.id)).status).toBe('PUBLISHED');
    const publicCourse = await guest.get('/api/products/' + draft.id);
    expect(publicCourse.status()).toBe(200);
    expect(await publicCourse.text()).not.toContain(privateArticle);
  } finally {
    await Promise.all([creator.dispose(), guest.dispose()]);
  }
});

test('NAV-002 guest-products', p0, async ({ page }) => {
  await test.step('Guest Products redirects to sign-in', async () => {
    await page.goto('/app/products');
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Products', exact: true })).toHaveCount(0);
  });
  if (process.env.QA_PROVE_FAILURE === '1') {
    await test.step('P0 failure reporting probe', () => {
      expect(true, 'Deliberate runner verification failure').toBe(false);
    });
  }
});

test('SEC-004 valid-and-mismatched-csrf', p0Http, async ({ request }) => {
  await login(request, accounts.buyer);
  await test.step('Valid CSRF permits persisted profile update', async () => {
    const updated = await request.put(profilePath, {
      headers: await csrfHeaders(request),
      data: { title: 'Regression saved title' },
    });
    expect(updated.status()).toBe(200);
    expect((await profile(request)).title).toBe('Regression saved title');
  });
  await test.step('Mismatched CSRF preserves saved profile', async () => {
    const rejected = await request.put(profilePath, {
      headers: { 'X-XSRF-TOKEN': 'wrong-token' },
      data: { title: 'Unexpected title' },
    });
    expect([401, 403]).toContain(rejected.status());
    expect((await profile(request)).title).toBe('Regression saved title');
  });
});

test('PROD-008 creator-course-draft', p0, async ({ page }) => {
  const creator = await test.step('Normal Creator browser login', () => browserLogin(page, accounts.creator));
  const name = 'Regression authoring Course';
  await test.step('Create Course through UI', async () => {
    await page.goto('/app/products/create');
    await page.getByRole('radio', { name: /Course Multi-lesson/i }).click();
    await page.getByRole('textbox', { name: 'Product title' }).fill(name);
    await page.getByRole('button', { name: 'Continue to Product workspace' }).click();
    await expect(page).toHaveURL(/\/app\/products\/edit\/[a-f0-9-]+$/);
  });
  await test.step('Reload workspace and read persisted Draft', async () => {
    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Basics' })).toHaveAttribute('aria-selected', 'true');
    const persisted = await page.request.get('/api/products/' + id);
    expect(persisted.status()).toBe(200);
    const draft = await persisted.json();
    expect(draft).toMatchObject({ id, name, status: 'DRAFT', type: 'COURSE', userId: creator.id });
    expect(draft.details.sections).toMatchObject([{ title: 'Draft', position: 1 }]);
  });
});
