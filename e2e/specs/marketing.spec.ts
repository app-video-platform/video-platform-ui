import type { Page } from '@playwright/test';
import { accounts, browserLogin, expect, profile, test } from '../fixtures';

const b8 = { tag: '@B8' };
const roles = [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin],
] as const;

function watchWrites(page: Page) {
  const writes: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && pathname !== '/api/auth/refresh') {
      writes.push(pathname);
    }
  });
  return writes;
}

for (const [role, email] of roles) {
  for (const id of ['MKT-009', 'MKT-010'] as const) {
    test(id + ' ' + role + '-contact-form-submission-stays-local', b8, async ({ page }) => {
      if (email) await browserLogin(page, email);
      await page.goto('/contact');
      const form = page.locator('form.contact-form');
      const submit = form.getByRole('button', { name: 'Beam it Up' });
      const consent = form.getByRole('checkbox', { name: 'I agree to the terms and conditions' });
      const submissions: { prevented: boolean; agreed: boolean }[] = [];
      await page.exposeFunction('recordContactSubmit', (prevented: boolean, agreed: boolean) => {
        submissions.push({ prevented, agreed });
      });
      await form.evaluate((element: HTMLFormElement) => {
        document.addEventListener('submit', (event) => {
          if (event.target === element) {
            const record = (window as unknown as { recordContactSubmit: (prevented: boolean, agreed: boolean) => void })
              .recordContactSubmit;
            record(event.defaultPrevented, new FormData(element).has('agree'));
          }
        });
      });
      const writes = watchWrites(page);
      if (id === 'MKT-009') {
        await submit.click();
        const firstName = form.getByRole('textbox', { name: 'First Name' });
        expect(await firstName.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
        await expect(firstName).toBeFocused();
        expect(submissions).toEqual([]);
      }
      for (const [label, value] of [
        ['First Name', 'Synthetic'], ['Last Name', 'Contact'], ['Email', 'contact@example.test'],
        ['Topic', 'Regression'], ['Message', 'Synthetic contact text'],
      ]) await form.getByRole('textbox', { name: label, exact: true }).fill(value);
      await expect(consent).not.toBeChecked();
      await submit.click();
      await expect.poll(() => submissions).toEqual([{ prevented: true, agreed: false }]);
      if (id === 'MKT-010') {
        await consent.press('Space');
        await expect(consent).toBeChecked();
        await submit.click();
        await expect.poll(() => submissions).toEqual([
          { prevented: true, agreed: false }, { prevented: true, agreed: true },
        ]);
        await form.getByText('I agree to the terms and conditions', { exact: true }).click();
        await expect(consent).not.toBeChecked();
      }
      await expect(page).toHaveURL((url) => url.pathname === '/contact');
      expect(writes).toEqual([]);
    });
  }

  test('MKT-011 ' + role + '-demo-switches-local-previews', b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/demo');
    const writes = watchWrites(page);
    const preview = page.locator('.demo-preview');
    for (const [step, content] of [
      ['Choose what to sell', /Course/], ['Build your product', /Lesson A/],
      ['Publish your storefront', /Your Storefront/], ['Track your growth', null],
    ] as const) {
      const action = page.getByRole('heading', { name: step, exact: true });
      await action.click();
      await expect(page.locator('.demo-step.active').getByRole('heading')).toHaveText(step);
      if (content) await expect(preview).toContainText(content);
      else await expect(preview.locator('.demo-bar')).toHaveCount(3);
    }
    await page.getByRole('button', { name: 'Start demo' }).click();
    await expect(page.locator('.demo-step.active').getByRole('heading')).toHaveText('Choose what to sell');
    await expect(page).toHaveURL((url) => url.pathname === '/demo');
    expect(writes).toEqual([]);
  });

  test('MKT-012 ' + role + '-footer-known-routes-and-placeholder-destinations', b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/');
    const footer = page.getByRole('navigation', { name: 'Footer navigation' });
    for (const [label, path] of [['Help Center', '/help'], ['Contact', '/contact'], ['FAQ', '/contact#faq']]) {
      await footer.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname + url.hash === path);
      if (label === 'FAQ') await expect(page.locator('#faq')).toBeVisible();
    }
    for (const label of ['Terms', 'Privacy', 'Cookies']) {
      await footer.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/' + label.toLowerCase());
      await expect(footer).toHaveCount(0);
      await page.goBack();
      await expect(footer).toBeVisible();
    }
    for (const social of ['f', 'x', 'in', 'ig']) {
      const link = page.getByRole('link', { name: social, exact: true });
      await expect(link).toHaveAttribute('href', '/');
      await link.click();
      await expect(page).toHaveURL((url) => url.pathname === '/');
      await expect(page.getByRole('heading', { name: /^Create Courses That/ })).toBeVisible();
      await page.goto('/contact');
    }
  });

  test('MKT-013 ' + role + '-header-links-and-home-actions-route', b8, async ({ page }) => {
    const identity = email ? await browserLogin(page, email) : undefined;
    await page.goto('/');
    const header = page.locator('nav.website-navbar');
    for (const [label, path] of [
      ['About', '/about'], ['Pricing', '/pricing'], ['Getting Started', '/getting-started'],
      ['Contact Us', '/contact'], ['Home', '/'],
    ]) {
      await header.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === path);
    }
    await page.getByRole('button', { name: 'See how it works' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/pricing');
    await page.goBack();
    await page.getByRole('button', { name: 'Launch Your Universe', exact: true }).first().click();
    await expect(page).toHaveURL((url) => url.pathname === '/pricing');
    await page.goBack();
    await page.getByRole('button', { name: 'See pricing', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/pricing');
    await page.goBack();
    if (identity) {
      await header.getByRole('link', { name: 'Go to Dashboard' }).click();
      await expect(page).toHaveURL(/\/app\/?$/);
      expect((await profile(page.request)).id).toBe(identity.id);
      await page.goBack();
      await page.getByRole('button', { name: 'Launch Your Universe', exact: true }).last().click();
      await expect(page).toHaveURL(/\/app\/?$/);
    } else {
      for (const [label, path] of [['Sign In', '/auth/login'], ['Register', '/auth/signup']]) {
        await header.getByRole('button', { name: label, exact: true }).click();
        await expect(page).toHaveURL((url) => url.pathname === path);
        await page.goBack();
      }
      await page.getByRole('button', { name: 'Launch Your Universe', exact: true }).last().click();
      await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
    }
  });

  test('MKT-014 ' + role + '-help-search-and-articles-remain-static', b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/help');
    const writes = watchWrites(page);
    const search = page.getByPlaceholder('Search for anything...');
    await search.pressSequentially('synthetic query');
    await search.press('Enter');
    await expect(search).toHaveValue('');
    for (const text of [
      'Getting Started', 'Creating Products', 'Payments & Pricing', 'Account & Settings', 'Troubleshooting',
      'How to create your first course', 'How memberships work', 'Setting up a consultation session',
      'How pricing works', 'Uploading files and content',
    ]) {
      const staticText = page.locator('main').getByText(text, { exact: true });
      await staticText.click();
      await expect(page).toHaveURL((url) => url.pathname === '/help');
    }
    await page.getByRole('button', { name: 'Contact Support' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/contact');
    expect(writes).toEqual([]);
  });

  test('MKT-016 ' + role + '-pricing-selects-wraps-and-resets', b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/pricing');
    const writes = watchWrites(page);
    const details = page.locator('.orbit-pricing__details');
    const selected = (duration: string, price: string) => Promise.all([
      expect(details.getByRole('heading')).toHaveText(duration),
      expect(details.getByText(price, { exact: true })).toBeVisible(),
    ]);
    await selected('6 months', '$499');
    for (const [label, duration, price] of [
      ['Yearly', '1 year', '$999'], ['Bi-yearly', '6 months', '$499'], ['Monthly', '1 month', '$99'],
    ]) {
      await page.getByRole('button', { name: 'Select ' + label + ' plan', exact: true }).click();
      await selected(duration, price);
    }
    for (const [button, duration, price] of [['Previous plan', '1 year', '$999'], ['Next plan', '1 month', '$99']]) {
      await page.getByRole('button', { name: button }).click();
      await selected(duration, price);
    }
    await page.keyboard.press('ArrowLeft');
    await selected('1 year', '$999');
    await page.keyboard.press('ArrowRight');
    await selected('1 month', '$99');
    await details.getByRole('button', { name: 'Get Started' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/pricing');
    expect(writes).toEqual([]);
    await page.reload();
    await selected('6 months', '$499');
  });
}

for (const [role, email] of roles) {
  test(`MKT-017 ${role}-home-card-hover-and-focus-survive-scroll-and-revisit`, b8, async ({ page }) => {
    if (email) await browserLogin(page, email);
    const writes = watchWrites(page);
    const featureCards = page.locator('.features-section-wrapper .feature');
    const productCards = page.locator('.products-section-content .product-card');
    const trustCards = page.locator('.trust-cards .trust-card');
    for (const [motion, width] of [['no-preference', 1440], ['reduce', 768]] as const) {
      await page.emulateMedia({ reducedMotion: motion });
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(motion === 'reduce');
      const hero = page.getByRole('button', { name: 'See how it works', exact: true });
      for (const [cards, opacity] of [[trustCards, '0.42'], [productCards, '0.38'], [featureCards, '0.38']] as const) {
        const first = cards.first();
        const neighbor = cards.nth(1);
        if (motion === 'reduce') {
          await expect(first).toHaveCSS('opacity', '1');
          await expect(neighbor).toHaveCSS('opacity', '1');
        }
        await first.scrollIntoViewIfNeeded();
        await expect(first).toHaveCSS('opacity', '1');
        await first.hover();
        await expect(first).toHaveClass(/is-active/);
        await expect(neighbor).toHaveClass(/is-dimmed/);
        await expect(neighbor).toHaveCSS('opacity', opacity);
        await hero.focus();
        await page.mouse.move(1, 1);
        await first.scrollIntoViewIfNeeded();
        await expect(first).not.toHaveClass(/is-active/);
        await expect(neighbor).toHaveCSS('opacity', '1');
      }

      for (const [cards, initial, following] of [
        [productCards, productCards.first().getByRole('button'), productCards.nth(1).getByRole('button')],
        [featureCards, featureCards.first(), featureCards.nth(1)],
      ] as const) {
        await initial.focus();
        await expect(initial).toBeFocused();
        await expect(cards.first()).toHaveClass(/is-active/);
        await page.keyboard.press('Tab');
        await expect(following).toBeFocused();
        await expect(cards.nth(1)).toHaveClass(/is-active/);
        await expect(cards.first()).toHaveCSS('opacity', '0.38');
        await page.keyboard.press('Shift+Tab');
        await expect(initial).toBeFocused();
        await expect(cards.first()).toHaveClass(/is-active/);
        await hero.focus();
        await expect(cards.first()).not.toHaveClass(/is-active/);
      }
    }
    expect(writes).toEqual([]);
  });
}

test('MKT-017 hero-carousel-honors-reduced-motion-preference',
  { tag: ['@B8', '@controlled', '@known-defect'] }, async ({ page }) => {
    await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
    const track = page.locator('.hero-header .word-track');
    const offset = () => track.evaluate(element => {
      const transform = getComputedStyle(element).transform;
      return transform === 'none' ? 0 : Math.round(new DOMMatrixReadOnly(transform).m42);
    });
    const sample = async (reducedMotion: 'no-preference' | 'reduce') => {
      await page.emulateMedia({ reducedMotion });
      await page.goto('/');
      await expect(track).toBeVisible();
      expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches))
        .toBe(reducedMotion === 'reduce');
      const start = await offset();
      await page.clock.runFor(2350);
      return { start, end: await offset() };
    };
    const ordinary = await sample('no-preference');
    expect(ordinary.end).toBeLessThan(ordinary.start);
    const reduced = await sample('reduce');
    const ordinaryTravel = ordinary.start - ordinary.end;
    const reducedTravel = reduced.start - reduced.end;
    test.info().annotations.push({
      type: 'marketing-carousel-travel',
      description: [ordinaryTravel, reducedTravel].join(','),
    });
    if (ordinary.start === reduced.start && reducedTravel > 0 && reducedTravel === ordinaryTravel) {
      test.info().annotations.push({ type: 'issue', description: 'QA-012' });
      test.fail(true, 'QA-012: measured carousel travel is identical with reduced motion');
    }
    await test.step('Reduced motion keeps the hero word in place', () => {
      expect(reduced.end).toBe(reduced.start);
    });
    test.info().annotations.push({ type: 'issue', description: 'QA-012' });
    test.fail(true, 'Remove the QA-012 exception when reduced motion stops the carousel');
  });
