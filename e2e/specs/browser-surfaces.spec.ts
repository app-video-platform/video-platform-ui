import { test, expect, accounts, browserLogin, csrfHeaders, profile, profilePath } from '../fixtures';

const b8 = { tag: '@B8' };
const marketing = [
  ['MKT-001', '/', 'Create Courses That'],
  ['MKT-002', '/about', 'Our Space Mission'],
  ['MKT-003', '/pricing', 'Select'],
  ['MKT-004', '/contact', 'Send us a signal'],
  ['MKT-005', '/getting-started', 'Start building your creator universe'],
  ['MKT-006', '/features', 'Everything you need to sell your knowledge'],
  ['MKT-007', '/help', 'How can we help?'],
  ['MKT-008', '/demo', 'See Galactica in action'],
];

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer],
  ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [id, path, name] of marketing) {
    test(`${id} ${role}-marketing-desktop-and-mobile-direct-reload-and-back`, b8, async ({ page }) => {
      if (email) await browserLogin(page, email);
      const content = path === '/pricing' ? page.getByRole('button', { name: /^Select .* plan$/ }).first()
        : page.getByRole('heading', { name: path === '/' ? /^Create Courses That/ : name });
      const nav = page.getByRole('navigation').filter({ has: page.getByRole('link', { name: 'Galactica', exact: true }) });
      const menu = nav.getByRole('button', { name: 'Menu', exact: true });
      const footer = page.getByRole('navigation', { name: 'Footer navigation' });
      const destination = path === '/' ? '/about' : '/';
      const link = nav.getByRole('link', { name: path === '/' ? 'About' : 'Home', exact: true });
      const verify = async (mobile: boolean, followLink = false) => {
        await expect(content).toBeVisible();
        await expect(footer).toBeVisible();
        if (mobile) {
          await expect(menu).toHaveAttribute('aria-expanded', 'false');
          await menu.click();
          await expect(menu).toHaveAttribute('aria-expanded', 'true');
        } else {
          await expect(menu).toBeHidden();
        }
        await expect(link).toHaveAttribute('href', destination);
        if (email) {
          await expect(nav.getByRole('link', { name: 'Go to Dashboard', exact: true })).toHaveAttribute('href', '/app');
          await expect(nav.getByRole('button', { name: 'Sign In', exact: true })).toHaveCount(0);
        } else {
          await expect(nav.getByRole('button', { name: 'Sign In', exact: true })).toBeVisible();
          await expect(nav.getByRole('button', { name: 'Register', exact: true })).toBeVisible();
        }
        if (followLink) {
          await link.click();
          await expect(page).toHaveURL(url => url.pathname === destination);
        } else if (mobile) {
          await menu.click();
        }
      };
      for (const [mobile, width] of [[false, 1366], [true, 375]] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(path);
        await verify(mobile);
        await page.reload();
        await verify(mobile, true);
        await page.goBack();
        await expect(page).toHaveURL(url => url.pathname === path);
        await verify(mobile);
      }
    });
  }
}

const faqRoutes = [
  ['/contact#faq', [
    ['How do I reset my password?', false, 'Forgot Password'],
    ['Where can I find my purchase history?', true, 'account dashboard'],
    ['How can I contact support?', false, 'contact form above'],
  ]],
  ['/help', [
    ['How do I create my first product?', false, 'follow the guided flow'],
    ['Can I sell both courses and memberships?', false, 'create multiple product types'],
    ['How do I get paid?', false, 'the Sales section'],
  ]],
] as const;

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer],
  ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`MKT-015 ${role}-contact-and-help-faq-pointer-keyboard-and-defaults`, b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    for (const [path, questions] of faqRoutes) {
      await page.goto(path);
      for (const [question, expanded, text] of questions) {
        const toggle = page.getByRole('button', { name: question, exact: true });
        await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
        const panelId = await toggle.getAttribute('aria-controls');
        const panel = page.locator(`[id="${panelId}"]`);
        await expect(panel).toHaveAttribute('aria-labelledby', (await toggle.getAttribute('id'))!);
        await expect(panel).toHaveAttribute('aria-hidden', String(!expanded));
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', String(!expanded));
        await expect(panel).toHaveAttribute('aria-hidden', String(expanded));
        if (!expanded) await expect(page.getByRole('region', { name: question, exact: true })).toContainText(text);
        await toggle.press('Space');
        await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
        await expect(toggle).toBeFocused();
        if (expanded) await expect(page.getByRole('region', { name: question, exact: true })).toContainText(text);
        await toggle.press('Enter');
        await expect(panel).toHaveAttribute('aria-hidden', String(expanded));
      }
      await page.reload();
      for (const [question, expanded] of questions) {
        await expect(page.getByRole('button', { name: question, exact: true }))
          .toHaveAttribute('aria-expanded', String(expanded));
      }
    }
  });
}

for (const [role, email, labels] of [
  ['creator', accounts.creator, ['Dashboard', 'Products', 'Customers', 'Sales', 'Analytics', 'Storefront', 'Settings']],
  ['admin', accounts.admin, ['Dashboard', 'Products', 'Admin', 'Settings']],
] as const) {
  test(`UX-002 ${role}-collapsed-sidebar-keeps-names-tab-order-and-current-page`, b8, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await browserLogin(page, email);
    const nav = page.getByRole('navigation', { name: 'Creator navigation' });
    await nav.getByRole('button', { name: 'Collapse sidebar', exact: true }).press('Enter');
    await expect(nav.getByRole('button', { name: 'Expand sidebar', exact: true })).toBeVisible();
    const dashboard = nav.getByRole('link', { name: 'Dashboard', exact: true });
    const products = nav.getByRole('link', { name: 'Products', exact: true });
    await expect(dashboard).toHaveAttribute('aria-current', 'page');
    await expect(products).not.toHaveAttribute('aria-current');
    await dashboard.focus();
    for (const [index, label] of labels.entries()) {
      if (index > 0) await page.keyboard.press('Tab');
      const link = nav.getByRole('link', { name: label, exact: true });
      await expect(link).toBeFocused();
      await expect(link.locator('span')).toHaveCount(0);
    }
    await products.press('Enter');
    await expect(page).toHaveURL(/\/app\/products$/);
    await expect(products).toHaveAttribute('aria-current', 'page');
    await expect(dashboard).not.toHaveAttribute('aria-current');
  });

  test(`UX-003 ${role}-mobile-management-drawer-and-desktop-transition`, b8, async ({ page, session }) => {
    const request = await session(email);
    const { firstName, lastName } = await profile(request);
    const changeName = async (data: { firstName: string; lastName: string }) =>
      request.put(profilePath, { headers: await csrfHeaders(request), data });
    const longName = { firstName: 'Management'.repeat(7), lastName: 'Navigation'.repeat(6) };
    expect((await changeName(longName)).status()).toBe(200);
    try {
      await browserLogin(page, email);
      const opener = page.getByRole('button', { name: 'Open navigation', exact: true });
      const visibleSidebar = page.getByRole('navigation', { name: 'Creator navigation', exact: true });
      const drawer = page.getByRole('complementary', { name: 'Creator navigation', exact: true });
      const mobileNavigationState: number[][] = [];
      for (const width of [375, 480, 768]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('/app');
        await expect(opener).toBeVisible();
        await expect(visibleSidebar).toHaveCount(0);
        const account = page.locator('.creator-app-shell__mobile-bar .user-profile-button');
        await expect(account).toBeInViewport();
        await expect(account).toContainText(longName.firstName + ' ' + longName.lastName);
        await opener.press('Enter');
        await expect(opener).toHaveAttribute('aria-expanded', 'true');
        await expect(drawer).toBeVisible();
        const focusStaysOnOpener = await opener.evaluate(element => element === document.activeElement);
        await page.keyboard.press('Escape');
        const staysOpenOnEscape = await drawer.isVisible();
        mobileNavigationState.push([width, Number(focusStaysOnOpener), Number(staysOpenOnEscape)]);
        if (!staysOpenOnEscape) await opener.press('Enter');
        await drawer.getByRole('link', { name: 'Products', exact: true }).press('Enter');
        await expect(page).toHaveURL(/\/app\/products$/);
        await expect(drawer).toHaveCount(0);
        await expect(opener).toHaveAttribute('aria-expanded', 'false');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          'Products document fits at ' + width + 'px').toBeLessThanOrEqual(1);
        await opener.click();
        await expect(drawer.getByRole('link', { name: 'Products', exact: true })).toHaveAttribute('aria-current', 'page');
        await drawer.getByRole('link', { name: 'Settings', exact: true }).press('Enter');
        await expect(page).toHaveURL(/\/app\/settings/);
        await expect(drawer).toHaveCount(0);
        await expect(page.getByRole('tab', { name: 'Profile', exact: true })).toBeVisible();
        const saveProfile = page.getByRole('button', { name: 'Save', exact: true });
        await expect(saveProfile).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          'Settings document fits at ' + width + 'px').toBeLessThanOrEqual(1);
        await opener.click();
        await expect(drawer.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
        await page.setViewportSize({ width: 1440, height: 900 });
        await expect(opener).toBeHidden();
        await expect(drawer).toBeHidden();
        await expect(visibleSidebar.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
        await page.setViewportSize({ width, height: 800 });
        const retainedOnReturn = await drawer.isVisible();
        mobileNavigationState.at(-1)!.push(Number(retainedOnReturn));
        if (retainedOnReturn) {
          await drawer.getByRole('button', { name: 'Close navigation', exact: true }).click();
          await expect(drawer).toHaveCount(0);
        }
      }
      test.info().annotations.push({ type: 'mobile-navigation-state', description: JSON.stringify(mobileNavigationState) });
    } finally {
      expect((await changeName({ firstName, lastName })).status()).toBe(200);
    }
  });

  test(`UX-003 ${role}-long-name-keeps-account-control-inside-mobile-topbar`,
    { tag: ['@B8', '@known-defect'] }, async ({ page, session }) => {
    const request = await session(email);
    const { firstName, lastName } = await profile(request);
    const changeName = async (data: { firstName: string; lastName: string }) =>
      request.put(profilePath, { headers: await csrfHeaders(request), data });
    const longName = { firstName: 'Management'.repeat(7), lastName: 'Navigation'.repeat(6) };
    const account = page.locator('.creator-app-shell__mobile-bar .user-profile-button');
    await browserLogin(page, email);
    const measure = async (name: string) => {
      const rightEdges: number[] = [];
      for (const width of [375, 480, 768]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('/app/products');
        await expect(account).toContainText(name.trim());
        const bounds = await account.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        rightEdges.push(Math.ceil(bounds!.x + bounds!.width));
      }
      return rightEdges;
    };
    const short = await measure(firstName + ' ' + lastName);
    const widths = [375, 480, 768];
    const fits = (edges: number[]) => edges.every((edge, index) => edge <= widths[index] + 1);
    expect(fits(short)).toBe(true);
    let long: number[];
    try {
      expect((await changeName(longName)).status()).toBe(200);
      long = await measure(longName.firstName + ' ' + longName.lastName);
    } finally {
      expect((await changeName({ firstName, lastName })).status()).toBe(200);
    }
    test.info().annotations.push({ type: 'mobile-account-right-edges', description: JSON.stringify([short, long]) });
    if (long.every((edge, index) => edge > widths[index] + 1) && Math.max(...long) - Math.min(...long) <= 2) {
      test.info().annotations.push({ type: 'issue', description: 'QA-009' });
      test.fail(true, 'QA-009: the long label gives the account control a fixed offscreen right edge');
    }
    await test.step('Long display name leaves the full account control in the viewport', async () => {
      expect(fits(long)).toBe(true);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-009' });
    test.fail(true, 'Remove the QA-009 exception after the mobile account control fits');
  });
}
