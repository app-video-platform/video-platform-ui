import type { Locator } from '@playwright/test';
import { accountPassword, accounts, capturedVerification, expect, openProductFromSearch, profile, profilePath, publish, readyCourse, test } from '../fixtures';
import { withNativeZoom } from '../native-zoom';

async function activate(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport({ ratio: 0.85 });
  await control.focus();
  await expect(control).toBeFocused();
  await control.press('Enter');
}

test('UX-015 marketing-hero-keeps-trust-heading-clear-at-native-zoom', { tag: ['@B8', '@known-defect'] }, async ({ baseURL }, testInfo) => {
  await withNativeZoom(baseURL!, testInfo, async page => {
    const overlaps: number[] = [];
    for (const mode of ['direct', 'reload']) {
      await test.step('Check the Marketing layout after ' + mode, async () => {
        if (mode === 'direct') await page.goto('/');
        else await page.reload();
        const action = page.getByRole('button', { name: 'See how it works', exact: true });
        const trust = page.getByRole('heading', { name: 'Built for Serious Creators', exact: true });
        await action.scrollIntoViewIfNeeded();
        await action.focus();
        await expect(action).toBeFocused();
        await expect(trust).toBeVisible();
        const button = (await action.boundingBox())!;
        const heading = (await trust.boundingBox())!;
        const width = Math.max(0, Math.min(button.x + button.width, heading.x + heading.width) - Math.max(button.x, heading.x));
        const height = Math.max(0, Math.min(button.y + button.height, heading.y + heading.height) - Math.max(button.y, heading.y));
        overlaps.push(Math.round(width * height));
      });
    }
    testInfo.annotations.push({ type: 'marketing-hero-overlap', description: JSON.stringify(overlaps) });
    if (overlaps.every(area => area > 0) || overlaps.every(area => area === 0)) {
      testInfo.annotations.push({ type: 'issue', description: 'QA-015' });
      test.fail(true, 'QA-015: the focused Marketing hero action overlaps the trust heading after direct load and reload');
    }
    expect(overlaps, 'The Marketing hero action leaves the trust heading unobstructed').toEqual([0, 0]);
  });
});

test('UX-015 guest-marketing-actions-at-native-zoom', { tag: '@B8' }, async ({ baseURL }, testInfo) => {
  await withNativeZoom(baseURL!, testInfo, async page => {
    const footer = page.getByRole('navigation', { name: 'Footer navigation', exact: true });
    for (const path of ['/about', '/getting-started', '/features']) {
      await test.step('Follow the Contact link from ' + path, async () => {
        await page.goto(path);
        await activate(footer.getByRole('link', { name: 'Contact', exact: true }));
        await expect(page).toHaveURL(url => url.pathname === '/contact');
      });
    }
    await test.step('Open Contact Support and submit the empty Contact form', async () => {
      await page.goto('/help');
      await activate(page.getByRole('button', { name: 'Contact Support', exact: true }));
      await expect(page).toHaveURL(url => url.pathname === '/contact');
      const form = page.locator('form.contact-form');
      await activate(form.getByRole('button', { name: 'Beam it Up', exact: true }));
      const firstName = form.getByRole('textbox', { name: 'First Name', exact: true });
      await expect(firstName).toBeFocused();
      expect(await firstName.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
    });
    await test.step('Advance the Pricing carousel and reset the Demo', async () => {
      await page.goto('/pricing');
      const active = page.locator('.orbit-pricing__planet--active');
      const initialPlan = await active.getAttribute('aria-label');
      expect(initialPlan).toMatch(/^Select .* plan$/);
      await activate(page.getByRole('button', { name: 'Next plan', exact: true }));
      await expect(active).not.toHaveAccessibleName(initialPlan!);

      await page.goto('/demo');
      await page.getByRole('heading', { name: 'Build your product', exact: true }).click();
      const selected = page.locator('.demo-step.active').getByRole('heading');
      await expect(selected).toHaveText('Build your product');
      await activate(page.getByRole('button', { name: 'Start demo', exact: true }));
      await expect(selected).toHaveText('Choose what to sell');
    });
  });
});

test('UX-015 guest-signup-and-recovery-actions-at-native-zoom', { tag: ['@B8', '@controlled'] }, async ({ baseURL }, testInfo) => {
  await withNativeZoom(baseURL!, testInfo, async page => {
    const email = 'zoom-signup-' + crypto.randomUUID() + '@example.test';
    await page.goto('/auth/signup');
    for (const [label, value] of [
      ['First Name', 'Verification'], ['Last Name', 'Regression'], ['Email', email],
      ['Password', accountPassword], ['Confirm Password', accountPassword],
    ]) await page.getByLabel(label, { exact: true }).fill(value);
    const registered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/register'
      && response.request().method() === 'POST');
    await activate(page.getByRole('button', { name: 'Sign Up', exact: true }));
    expect((await registered).status(), 'synthetic registration HTTP status').toBe(200);
    await expect(page).toHaveURL(url => url.pathname === '/auth/email-sent');
    const link = await capturedVerification(email);
    expect(link.origin).toBe(baseURL);

    await test.step('Use the verified email sign-in link at 200% zoom', async () => {
      // Keep the route action independent of the guest bootstrap race covered by QA-001.
      let releaseProfile!: () => void;
      const holdProfile = new Promise<void>(resolve => { releaseProfile = resolve; });
      await page.route(new URL(profilePath, baseURL).href, async route => {
        await holdProfile;
        await route.continue();
      }, { times: 1 });
      const verified = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/verify');
      try {
        await page.goto(link.href);
        expect((await verified).status(), 'synthetic verification HTTP status').toBe(200);
        await activate(page.getByRole('link', { name: 'log in', exact: true }));
        await expect(page).toHaveURL(url => url.pathname === '/auth/login');
      } finally { releaseProfile(); }
    });

    await page.goto('/auth/forgot-password');
    await page.getByLabel('Enter email address', { exact: true }).fill(email);
    await activate(page.getByRole('button', { name: 'Continue', exact: true }));
    await expect(page.getByRole('heading', { name: 'Enter code', exact: true })).toBeInViewport();
    await expect(page).toHaveURL(url => url.pathname === '/auth/forgot-password');
  });
});

for (const [role, email] of [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const) {
  test(`UX-015 ${role}-primary-actions-activate-by-keyboard-at-native-zoom`,
    { tag: '@B8' }, async ({ baseURL, session }, testInfo) => {
      const owner = await session(accounts.creator);
      const { id: creatorId } = await profile(owner);
      const title = 'Native zoom keyboard actions ' + role;
      const product = await publish(owner, (await readyCourse(owner, title)).id);
      const productPath = '/app/product/' + product.id;
      await withNativeZoom(baseURL!, testInfo, async page => {
        if (email) {
          await test.step('Submit the sign-in form at 200% zoom', async () => {
            await page.goto('/auth/login');
            await page.getByRole('textbox', { name: 'Email' }).fill(email);
            await page.getByLabel('Password', { exact: true }).fill(accountPassword);
            await activate(page.getByRole('button', { name: 'Sign in', exact: true }));
            await expect(page).toHaveURL(url => url.pathname === '/app');
            expect((await profile(page.request)).email).toBe(email);
          });
        }
        await test.step('Open the Product from Search and activate the role-specific action', async () => {
          await openProductFromSearch(page, title, !email, true);
          await expect(page).toHaveURL(url => url.pathname === productPath);
          const landing = page.locator('.product-landing');
          const primary = role === 'admin' ? 'Edit product' : 'Enroll for free';
          await activate(landing.getByRole('button', { name: primary, exact: true }));
          if (role === 'guest') await expect(page).toHaveURL(url => url.pathname === '/auth/login');
          else if (role === 'admin') await expect(page).toHaveURL(url => url.pathname === '/app/products/edit/' + product.id);
          else await expect(landing.getByRole('button', { name: 'In your library', exact: true })).toBeDisabled();
        });
        await test.step('Activate the published Storefront offer', async () => {
          await page.goto('/app/store/' + creatorId);
          const offer = page.getByRole('region', { name: 'Browse current offers' }).locator('article').filter({
            has: page.getByRole('heading', { name: title, exact: true }),
          });
          await activate(offer.getByRole('button', { name: 'View product', exact: true }));
          await expect(page).toHaveURL(url => url.pathname === productPath);
        });
        if (role === 'user') {
          await test.step('Open Cart and the course collection from marketplace controls', async () => {
            await page.goto('/app/library/all-products');
            const nav = page.locator('nav.top-navbar');
            const menu = nav.getByRole('button', { name: 'Menu', exact: true });
            if (await menu.isVisible()) await activate(menu);
            await activate(nav.getByRole('button', { name: 'Open shopping cart', exact: true }));
            await activate(nav.getByRole('button', { name: 'Go to checkout', exact: true }));
            await expect(page).toHaveURL(url => url.pathname === '/app/cart');
            await expect(page.getByRole('heading', { name: 'Shopping Cart', exact: true })).toBeVisible();
            await page.goto('/app/library/all-products');
            const all = page.getByRole('tab', { name: 'All products', exact: true });
            await expect(all).toHaveAttribute('tabindex', '0');
            await all.focus();
            await all.press('ArrowRight');
            await expect(page).toHaveURL(url => url.pathname === '/app/library/my-courses');
            await expect(page.getByRole('tab', { name: 'Courses', selected: true })).toBeFocused();
            await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
          });
        }
      });
    });
}
