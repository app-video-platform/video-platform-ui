import type { APIRequestContext } from '@playwright/test';
import { accounts, browserLogin, browserLogout, createProduct, csrfHeaders, expect, profile, profilePath, readyCourse, test,
  verifiedAccount } from '../fixtures';

const shared = ['/app/settings', '/app/cart', ...['', '/all-products', '/my-courses', '/my-download-packages', '/my-consultation', '/my-wishlist'].map((suffix) => '/app/library' + suffix)];
for (const [caseId, role, email] of [['NAV-003', 'user', accounts.buyer], ['NAV-004', 'creator', accounts.creator], ['NAV-005', 'admin', accounts.admin]] as const) {
  test(caseId + ' ' + role + '-shared-pages-and-role-denied-route-matrix', { tag: '@B1' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const course = await readyCourse(owner, 'QA route gate Course ' + role);
    await browserLogin(page, email);
    for (const path of shared) {
      await page.goto(path);
      await expect(page).toHaveURL((url) => url.pathname === path);
      await expect(page.getByRole('heading', { name: '401 - Unauthorized', exact: true })).toHaveCount(0);
      if (path.startsWith('/app/library')) await expect(page.getByRole('heading', { name: 'My Library', exact: true })).toBeVisible();
      if (path === '/app/settings') await expect(page.getByRole('heading', { name: 'Public Profile', exact: true })).toBeVisible();
      if (path === '/app/cart') await expect(page.getByRole('heading', { name: 'Shopping Cart', exact: true })).toBeVisible();
    }
    const management = ['/app/products', '/app/products/create', '/app/products/edit/' + course.id,
      '/app/products/edit/COURSE/' + course.id, '/app/products/' + course.id, '/app/products/' + course.id + '/landing-page', '/app/products/' + course.id + '/preview'];
    const creator = ['/app/customers', '/app/customers/' + (await profile(await session(accounts.buyer))).id, '/app/sales', '/app/analytics', '/app/storefront'];
    const admin = ['/app/admin', '/app/admin/users', '/app/admin/products', '/app/admin/products/create', '/app/admin/audit'];
    const denied = role === 'user' ? [...management, ...creator, ...admin] : role === 'creator' ? admin : creator;
    let deniedDataReads = 0;
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/(admin|creator)\//.test(path)) deniedDataReads++;
    });
    for (const path of denied) {
      await page.goto(path);
      await expect(page).toHaveURL((url) => url.pathname === '/unauthorized');
      await expect(page.getByRole('heading', { name: '401 - Unauthorized', exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Login', exact: true })).toHaveAttribute('href', '/auth/login');
    }
    expect(deniedDataReads).toBe(0);
  });
}
for (const [role, email, home] of [['user', accounts.buyer, 'Welcome back, dude!'], ['creator', accounts.creator, 'Dashboard'], ['admin', accounts.admin, 'Admin']] as const) {
  test('NAV-010 ' + role + '-legacy-preview-gate-and-unknown-app-fallback', { tag: '@B1' }, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app/my-page-preview');
    await expect(page).toHaveURL((url) => url.pathname === (role === 'creator' ? '/app/storefront' : '/unauthorized'));
    for (const path of ['/app/help', '/app/dashboard', '/app/unknown']) {
      await page.goto(path);
      await expect(page).toHaveURL((url) => url.pathname === '/app');
      await expect(page.getByRole('heading', { name: home, exact: true })).toBeVisible();
    }
  });
  test('NAV-016 ' + role + '-role-menu-is-visible-but-disabled-flag-rejects-switch-without-navigation', { tag: '@B1' }, async ({ page }) => {
    await browserLogin(page, email);
    const before = await profile(page.request);
    const path = new URL(page.url()).pathname;
    await page.locator('button.user-profile-button').filter({ visible: true }).click();
    await expect(page.getByText('Role: ' + role.toUpperCase(), { exact: true })).toBeVisible();
    const options = ['USER', 'CREATOR', 'ADMIN'].filter((value) => value !== role.toUpperCase());
    for (const name of options) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
    const response = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === '/api/user/dev/role');
    await page.getByRole('button', { name: options[0], exact: true }).click();
    expect((await response).status()).toBe(403);
    await expect(page).toHaveURL((url) => url.pathname === path);
    expect(await profile(page.request)).toEqual(before);
  });
}

test('NAV-010 guest-unknown-app-fallback-and-legacy-preview-remain-protected', { tag: '@B1' }, async ({ page }) => {
  for (const path of ['/app/my-page-preview', '/app/help', '/app/dashboard', '/app/unknown']) {
    await page.goto(path);
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  }
});

test('NAV-011 unknown-marketing-and-auth-paths-retain-current-empty-fallback', { tag: '@B1' }, async ({ page }) => {
  for (const path of ['/unknown', '/terms', '/privacy', '/cookies', '/resend-verification', '/auth/unknown']) {
    await page.goto(path);
    await expect(page).toHaveURL((url) => url.pathname === path);
    await expect(page.locator('#root')).toBeAttached();
    await expect(page.getByRole('heading')).toHaveCount(0);
    await expect(page.getByText(/404|not found/i)).toHaveCount(0);
  }
});

test('NAV-017 user-home-remains-placeholder-before-and-after-real-enrollment', { tag: '@B1' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const learner = await session(accounts.buyer);
  const course = await readyCourse(owner, 'QA User home actual enrollment');
  expect((await owner.patch('/api/products/' + course.id, { headers: await csrfHeaders(owner), data: { status: 'PUBLISHED' } })).status()).toBe(200);
  await browserLogin(page, accounts.buyer);
  const inspect = async () => {
    await page.goto('/app');
    for (const name of ['Continue your courses', 'What to learn next', 'New courses you might like', 'How about joining our content creator team?']) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(page.locator('.course-cards')).toBeEmpty();
    await expect(page.getByRole('heading', { name: course.name, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /apply|become a creator/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Docusaurus', exact: true })).toHaveAttribute('target', '_blank');
  };
  await inspect();
  expect((await learner.post('/api/entitlements/products/' + course.id + '/enroll', { headers: await csrfHeaders(learner) })).status()).toBe(201);
  await inspect();
});

test('NAV-014 creator-sidebar-links-reach-their-destinations-and-help-remains-disabled', { tag: '@B1' }, async ({ page }) => {
  await browserLogin(page, accounts.creator);
  await page.goto('/app');
  const navigation = page.getByRole('navigation', { name: 'Creator navigation', exact: true });
  const links = [['Dashboard', '/app'], ['Products', '/app/products'], ['Customers', '/app/customers'],
    ['Sales', '/app/sales'], ['Analytics', '/app/analytics'], ['Storefront', '/app/storefront'], ['Settings', '/app/settings']] as const;
  for (const [label, path] of links) {
    const link = navigation.getByRole('link', { name: label, exact: true });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === path);
  }
  const help = navigation.getByRole('button', { name: 'Help', exact: true });
  await expect(help).toHaveAttribute('aria-disabled', 'true');
  await help.focus();
  await help.press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/app/settings');
  await expect(navigation.getByRole('link', { name: /marketing|reviews|messages/i })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(url => url.pathname === '/app/storefront');
  await expect(page.getByRole('heading', { name: 'Storefront Builder', exact: true })).toBeVisible();
});

test('NAV-015 user-marketplace-links-from-product-search-and-library-child-use-canonical-paths', { tag: '@B1' }, async ({ page, session }) => {
  const owner = await session(accounts.creator);
  const course = await readyCourse(owner, 'Navigation from a deep Product');
  const published = await owner.patch('/api/products/' + course.id, { headers: await csrfHeaders(owner), data: { status: 'PUBLISHED' } });
  expect(published.status()).toBe(200);
  await browserLogin(page, accounts.buyerTwo);
  const home = '/app/library/all-products';
  for (const [label, start] of [['Product', '/app/product/' + course.id], ['Search', '/app/explore/search?term=navigation'],
    ['Library', '/app/library/my-courses']] as const) {
    await page.goto(start);
    const top = page.locator('nav.top-navbar');
    await test.step(`Open Explore from ${label}`, async () => {
      await top.getByRole('link', { name: 'Explore', exact: true }).click();
      await expect(page).toHaveURL(url => url.pathname === '/app/explore');
    });
    await page.goBack();
    const library = top.getByRole('link', { name: 'Library', exact: true });
    await expect(library).toHaveAttribute('href', home);
    await library.click();
    await expect(page).toHaveURL(url => url.pathname === home);
    await top.getByRole('button', { name: 'Open shopping cart', exact: true }).click();
    await top.getByRole('button', { name: 'Go to checkout', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/cart');
    await page.keyboard.press('Escape');
    await top.getByRole('button', { name: 'Open wishlist', exact: true }).click();
    await top.getByRole('button', { name: 'Go to wishlist', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/library/my-wishlist');
    await page.keyboard.press('Escape');
    await expect(top.locator('.wishlist-dropdown-panel')).not.toBeVisible();
    await top.locator('button.user-profile-button').click();
    await expect(top.locator('.account-dropdown-panel')).toBeVisible();
    await expect(top.locator('.account-dropdown-panel').getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
  }
  await page.goto('/app/settings');
  await expect(page.getByRole('heading', { name: 'Public Profile', exact: true })).toBeVisible();
});

const buildMode = process.env.QA_WEBPACK_MODE ?? 'production';
for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`NAV-012 ${buildMode}-${role}-public-dev-dashboard-and-mode-specific-route-inventory`, { tag: '@B1' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/dev-dashboard');
    const dashboard = page.getByRole('link', { name: 'Normal Dashboard', exact: true });
    await expect(dashboard).toHaveAttribute('href', '/app/dashboard');
    await dashboard.click();
    await expect(page).toHaveURL(url => url.pathname === (email ? '/app' : '/auth/login'));
    await page.goto('/dev-dashboard');
    const landing = page.getByRole('link', { name: 'Landing page', exact: true });
    await expect(landing).toHaveAttribute('href', '/');
    await landing.click();
    await expect(page).toHaveURL(url => url.pathname === '/');
    await expect(page.locator('.dev-dashboard')).toHaveCount(0);
    await page.goto('/__routes-dev');
    await expect(page).toHaveURL(url => url.pathname === '/__routes-dev');
    if (buildMode === 'development') {
      for (const name of ['Route JSON', 'Markdown table', 'Mermaid diagram', 'Permissions matrix']) {
        await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      }
    } else {
      await expect(page.locator('#root')).toBeAttached();
      await expect(page.getByRole('heading')).toHaveCount(0);
    }
  });
}

const b1 = { tag: '@B1' };
const managementNav = 'Creator navigation';

for (const [role, email, heading] of [
  ['user', accounts.buyer, 'Welcome back, dude!'],
  ['creator', accounts.creator, 'Dashboard'],
  ['admin', accounts.admin, 'Admin'],
] as const) {
  test(`NAV-006 ${role}-direct-app-home-and-reload`, b1, async ({ page }) => {
    await browserLogin(page, email);
    await page.goto('/app');
    const verify = async () => {
      await expect(page).toHaveURL(url => url.pathname.replace(/\/$/, '') === '/app');
      await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
      const sidebar = page.getByRole('navigation', { name: managementNav, exact: true });
      if (role === 'user') {
        await expect(sidebar).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Library', exact: true })).toBeVisible();
      } else {
        await expect(sidebar.getByRole('link', { name: 'Dashboard', exact: true })).toHaveAttribute('aria-current', 'page');
        await expect(sidebar.getByRole('link', { name: role === 'admin' ? 'Admin' : 'Storefront', exact: true })).toBeVisible();
        await expect(sidebar.getByRole('link', { name: role === 'admin' ? 'Storefront' : 'Admin', exact: true })).toHaveCount(0);
      }
    };
    await verify();
    await page.reload();
    await verify();
  });
}

test('NAV-006 guest-app-home-requires-sign-in-after-direct-entry-and-reload', b1, async ({ page }) => {
  await page.goto('/app');
  await expect(page).toHaveURL(url => url.pathname === '/auth/login');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^(Welcome back, dude!|Dashboard|Admin)$/ })).toHaveCount(0);
});

const roleCases = [['USER', accounts.buyer], ['CREATOR', accounts.creator], ['ADMIN', accounts.admin]] as const;

async function incompleteAccount(session: (email?: string) => Promise<APIRequestContext>, role: typeof roleCases[number][0]) {
  const identity = await verifiedAccount(await session(), 'direct-onboarding');
  if (role !== 'USER') {
    const admin = await session(accounts.admin);
    const updated = await admin.patch('/api/admin/users/' + identity.id + '/role', {
      headers: await csrfHeaders(admin), data: { role },
    });
    expect(updated.status()).toBe(200);
  }
  return identity;
}

for (const [role] of roleCases) {
  test(`NAV-009 ${role.toLowerCase()}-incomplete-account-enters-and-reloads-onboarding`, b1, async ({ page, session }) => {
    const identity = await incompleteAccount(session, role);
    expect(await browserLogin(page, identity.email)).toMatchObject({
      id: identity.id, roles: [role], onboardingCompleted: false,
    });
    const welcome = page.getByRole('heading', { name: /^Welcome,/ });
    await expect(page).toHaveURL(url => url.pathname === '/onboarding');
    await expect(welcome).toBeVisible();
    await page.goto('/onboarding?entry=direct');
    await expect(page).toHaveURL(url => url.pathname === '/onboarding' && url.searchParams.get('entry') === 'direct');
    await expect(welcome).toBeVisible();
    await page.reload();
    await expect(welcome).toBeVisible();
    expect(await profile(page.request)).toMatchObject({ id: identity.id, onboardingCompleted: false });
  });
  test(`NAV-009 ${role.toLowerCase()}-app-prefixed-onboarding-entry-mounts-the-same-wizard`,
    { tag: ['@B1', '@known-defect'] }, async ({ page, session }) => {
    const identity = await incompleteAccount(session, role);
    expect(await browserLogin(page, identity.email)).toMatchObject({ onboardingCompleted: false, roles: [role] });
    const welcome = page.getByRole('heading', { name: /^Welcome,/ });
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await expect(welcome).toBeVisible();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.name));
    const legacy = '/app/onboarding?entry=legacy';
    const homes = { USER: 'Welcome back, dude!', CREATOR: 'Dashboard', ADMIN: 'Admin' };
    const home = page.getByRole('heading', { name: homes[role], exact: true, level: 1 });
    const readState = async () => {
      await expect(welcome.or(home)).toBeVisible();
      expect(await profile(page.request)).toMatchObject({ id: identity.id, onboardingCompleted: false, roles: [role] });
      const url = new URL(page.url());
      const keepsPath = ['/app/onboarding', '/onboarding'].includes(url.pathname) && url.searchParams.get('entry') === 'legacy';
      const roleHomeFallback = ['/app', '/app/'].includes(url.pathname) && !url.search;
      return [Number(keepsPath), Number(await welcome.isVisible() && await next.isVisible()),
        Number(roleHomeFallback && await home.isVisible())];
    };
    expect((await page.goto(legacy))?.status()).toBe(200);
    const initial = await readState();
    expect((await (initial[0] ? page.reload() : page.goto(legacy)))?.status()).toBe(200);
    const reloaded = await readState();
    expect(pageErrors).toEqual([]);
    const evidence = [initial, reloaded];
    test.info().annotations.push({ type: 'legacy-onboarding-visibility', description: JSON.stringify(evidence) });
    if (evidence.every(([keepsPath, wizard, roleHome]) => !keepsPath && !wizard && roleHome)) {
      test.info().annotations.push({ type: 'issue', description: 'QA-010' });
      test.fail(true, 'QA-010: the app-prefixed onboarding entry redirects to the role home');
    }
    await test.step('Legacy onboarding opens the wizard and retains its entry query', async () => {
      expect(evidence).toEqual([[1, 1, 0], [1, 1, 0]]);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-010' });
    test.fail(true, 'Remove the QA-010 exception after legacy onboarding opens the wizard');
  });
}

test('NAV-009 guest-cannot-mount-canonical-or-legacy-onboarding', b1, async ({ page }) => {
  for (const path of ['/onboarding', '/app/onboarding']) {
    await page.goto(path);
    await expect(page).toHaveURL(url => url.pathname === '/auth/login');
    await expect(page.getByRole('heading', { name: /^Welcome,/ })).toHaveCount(0);
  }
});

for (const [role, email, path, heading, dataPath] of [
  ['user', accounts.buyer, '/app/library/all-products', 'My Library', '/api/entitlements/me'],
  ['creator', accounts.creator, '/app/products', 'Products', '/api/products/get-all-products-min'],
  ['admin', accounts.admin, '/app/admin/users', 'Users', '/api/admin/users'],
] as const) {
  test(`NAV-008 ${role}-held-and-failed-session-never-mounts-protected-content`,
    { tag: ['@B1', '@controlled'] }, async ({ page }) => {
      await browserLogin(page, email);
      let release = () => {};
      const pending = new Promise<void>(resolve => { release = resolve; });
      const privateReads: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === dataPath) privateReads.push(dataPath);
      });
      await page.route(url => url.pathname === profilePath, async route => {
        await pending;
        await route.fulfill({ status: 503, json: { message: 'Synthetic profile outage' } });
      }, { times: 1 });
      const content = page.getByRole('heading', { name: heading, exact: true });
      try {
        await page.goto(path);
        await expect(page.locator('.spinner')).toBeVisible();
        await expect(content).toHaveCount(0);
        expect(privateReads).toEqual([]);
      } finally {
        release();
      }
      const unavailable = page.getByRole('alert', { name: 'Session unavailable', exact: true });
      await expect(unavailable).toBeVisible();
      await expect(content).toHaveCount(0);
      expect(privateReads).toEqual([]);
      await unavailable.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(content).toBeVisible();
      await expect(unavailable).toHaveCount(0);

      await browserLogout(page);
      await page.goto(path);
      await expect(page).toHaveURL(url => url.pathname === '/auth/login');
      await expect(content).toHaveCount(0);
    });
}

test('NAV-008 guest-with-pending-session-does-not-mount-protected-route', { tag: ['@B1', '@controlled'] }, async ({ page }) => {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === profilePath, async route => {
    await pending;
    await route.continue();
  }, { times: 1 });
  const settings = page.getByRole('tab', { name: 'Profile', exact: true });
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/refresh');
  try {
    await page.goto('/app/settings');
    await expect(page.locator('.spinner')).toBeVisible();
    await expect(settings).toHaveCount(0);
  } finally {
    release();
  }
  expect((await refresh).status()).toBe(401);
  await expect(page).toHaveURL(url => url.pathname === '/auth/login');
  await expect(settings).toHaveCount(0);
});

for (const [role, email] of [['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`NAV-013 ${role}-management-workspace-preview-and-landing-use-their-own-shells`, b1, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const ownerId = (await profile(owner)).id;
    const title = 'Management shell fixture ' + role;
    const { id } = await createProduct(owner, 'COURSE', title);
    const sidebar = page.getByRole('navigation', { name: managementNav, exact: true });
    const marketSearch = page.getByRole('combobox', { name: 'Product search', exact: true });
    const workspace = page.getByRole('complementary', { name: 'Workspace sections', exact: true });
    const manage = async () => {
      await expect(sidebar).toBeVisible();
      await expect(marketSearch).toHaveCount(0);
      await expect(workspace).toHaveCount(0);
    };
    await browserLogin(page, email);
    await page.goto(role === 'admin' ? '/app/admin/products' : '/app/products');
    await manage();
    if (role === 'admin') {
      await page.getByRole('textbox', { name: 'Search products', exact: true }).fill(title);
      await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();
      await page.goto('/app/products/' + id);
    } else {
      await page.getByRole('link', { name: 'Open ' + title + ' product overview', exact: true }).click();
    }
    await expect(page).toHaveURL(url => url.pathname === '/app/products/' + id);
    await manage();
    await page.getByRole('button', { name: 'Edit product', exact: true }).click();
    await expect(workspace).toBeVisible();
    await expect(sidebar).toHaveCount(0);
    await expect(marketSearch).toHaveCount(0);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/products/' + id + '/preview');
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(marketSearch).toBeVisible();
    await expect(sidebar).toHaveCount(0);
    await expect(workspace).toHaveCount(0);
    await page.goto('/app/products/' + id);
    await page.getByRole('button', { name: 'Edit landing page', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Landing page controls', exact: true })).toBeVisible();
    await manage();
    await page.goto(role === 'admin' ? '/app/admin/products/create?ownerId=' + ownerId : '/app/products/create');
    await expect(page.getByRole('heading', { name: /create.*product/i, level: 1 })).toBeVisible();
    await expect(sidebar).toHaveCount(0);
    await expect(marketSearch).toHaveCount(0);
  });
}
