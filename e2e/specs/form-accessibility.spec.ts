import type { Locator, Page } from '@playwright/test';
import { accountPassword, accounts, browserLogin, capturedVerification, createProduct, expect, profile, profilePath, test, verifiedAccount } from '../fixtures';

async function advanceTo(page: Page, control: Locator) {
  await expect(control).toBeVisible();
  for (let tabs = 0; tabs < 20 && !await control.evaluate(element => document.activeElement === element); tabs++) {
    await page.keyboard.press('Tab');
  }
  await expect(control).toBeFocused();
}

for (const [role, identity, expectedRole] of [
  ['user', accounts.buyer, 'USER'], ['creator', accounts.creator, 'CREATOR'], ['admin', accounts.admin, 'ADMIN'],
] as const) {
  test(`UX-016 ${role}-sign-in-keyboard-errors-and-correction`, { tag: '@B8' }, async ({ page }) => {
    await page.goto('/auth/login');
    const email = page.getByRole('textbox', { name: 'Email', exact: true });
    const password = page.getByLabel('Password', { exact: true });
    const submit = page.getByRole('button', { name: 'Sign in', exact: true });
    let posts = 0;
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/login') posts++;
    });
    await advanceTo(page, email);
    await email.pressSequentially('invalid');
    await advanceTo(page, submit);
    await page.keyboard.press('Enter');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toHaveAccessibleDescription('Invalid email format');
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expect(password).toHaveAccessibleDescription('Password is required');
    expect(posts).toBe(0);

    await advanceTo(page, email);
    await page.keyboard.press('ControlOrMeta+A');
    await email.pressSequentially(identity);
    await advanceTo(page, password);
    await password.pressSequentially(accountPassword);
    for (const field of [email, password]) {
      await expect(field).not.toHaveAttribute('aria-invalid', 'true');
      await expect(field).not.toHaveAttribute('aria-describedby');
    }
    await advanceTo(page, submit);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(url => url.pathname === '/app');
    expect(posts).toBe(1);
    expect((await profile(page.request)).roles).toContain(expectedRole);
  });
}

test('UX-016 guest-signup-confirmation-error-and-keyboard-correction', { tag: '@B8' }, async ({ page }) => {
  await page.goto('/auth/signup');
  const identity = 'form-keyboard-' + crypto.randomUUID() + '@example.test';
  const confirm = page.getByLabel('Confirm Password', { exact: true });
  const submit = page.getByRole('button', { name: 'Sign Up', exact: true });
  let posts = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/register') posts++;
  });
  for (const [label, value] of [
    ['First Name', 'Synthetic'], ['Last Name', 'Keyboard'], ['Email', identity], ['Password', accountPassword],
    ['Confirm Password', accountPassword + 'x'],
  ] as const) {
    const input = page.getByLabel(label, { exact: true });
    await advanceTo(page, input);
    await input.pressSequentially(value);
  }
  await advanceTo(page, submit);
  await page.keyboard.press('Enter');
  await expect(confirm).toHaveAttribute('aria-invalid', 'true');
  await expect(confirm).toHaveAccessibleDescription('Passwords do not match');
  expect(posts).toBe(0);
  await advanceTo(page, confirm);
  await page.keyboard.press('ControlOrMeta+A');
  await confirm.pressSequentially(accountPassword);
  await advanceTo(page, submit);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/auth/email-sent');
  expect(posts).toBe(1);
  expect((await capturedVerification(identity)).origin).toBe(new URL(page.url()).origin);
});

test('UX-016 onboarding-title-uses-associated-error-and-saves-keyboard-correction', { tag: '@B8' }, async ({ page, session }) => {
  const identity = await verifiedAccount(await session(), 'accessible-onboarding');
  await browserLogin(page, identity.email);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await advanceTo(page, next);
  await page.keyboard.press('Enter');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await advanceTo(page, title);
  await title.pressSequentially('x');
  await advanceTo(page, next);
  await page.keyboard.press('Enter');
  await expect(title).toHaveAttribute('aria-invalid', 'true');
  await expect(title).toHaveAccessibleDescription('Title must be at least 2 characters');
  expect((await profile(page.request)).title ?? '').toBe('');

  await advanceTo(page, title);
  await page.keyboard.press('ControlOrMeta+A');
  await title.pressSequentially('Synthetic teacher');
  await advanceTo(page, next);
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === profilePath && response.request().method() === 'PUT');
  await page.keyboard.press('Enter');
  expect((await saved).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'About You', exact: true })).toBeVisible();
  expect((await profile(page.request)).title).toBe('Synthetic teacher');
});

for (const [role, email] of [['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [tab, label] of [['subscriptions', 'Subscriptions'], ['privacy', 'Privacy'], ['notifications', 'Notifications']] as const) {
    test(`UX-016 ${role}-settings-${tab}-keyboard-validation-association`, { tag: '@B8' }, async ({ page }) => {
      await browserLogin(page, email);
      await page.goto('/app/settings?tab=' + tab);
      const field = page.locator('.settings-page').getByRole('textbox', { name: label, exact: true });
      await advanceTo(page, field);
      await field.pressSequentially('x');
      await page.keyboard.press('Tab');
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(field).toHaveAccessibleDescription('Title must be at least 2 characters');
      await page.keyboard.press('Shift+Tab');
      await expect(field).toBeFocused();
      await page.keyboard.press('ControlOrMeta+A');
      await field.pressSequentially('Keyboard correction');
      await page.keyboard.press('Tab');
      await expect(field).toHaveValue('Keyboard correction');
      await expect(field).not.toHaveAttribute('aria-invalid', 'true');
      await expect(field).not.toHaveAttribute('aria-describedby');
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`UX-016 ${role}-membership-post-uses-associated-errors-and-keyboard-correction`, { tag: '@B8' }, async ({ page, session }) => {
    const owner = await session(accounts.creator);
    const product = await createProduct(owner, 'MEMBERSHIP', 'Accessible Membership ' + role);
    const endpoint = '/api/products/' + product.id + '/membership';
    await browserLogin(page, email);
    await page.goto('/app/products/edit/' + product.id);
    await page.getByRole('tab', { name: 'Content', exact: true }).press('Enter');
    const add = page.getByRole('button', { name: '+ Add content', exact: true });
    await advanceTo(page, add);
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Add content', exact: true });
    await expect(picker.getByRole('button', { name: 'Close add content', exact: true })).toBeFocused();
    const post = picker.getByRole('button', { name: /^Post / });
    await advanceTo(page, post);
    await page.keyboard.press('Enter');
    const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
    await expect(editor.getByRole('button', { name: 'Close content editor', exact: true })).toBeFocused();
    const title = editor.getByRole('textbox', { name: 'Title', exact: true });
    const body = editor.getByRole('textbox', { name: 'Body', exact: true });
    const save = editor.getByRole('button', { name: 'Save', exact: true });
    let creates = 0;
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === endpoint + '/content') creates++;
    });

    await advanceTo(page, save);
    await page.keyboard.press('Enter');
    await expect(title).toHaveAccessibleDescription('Enter a post title.');
    await expect(body).toHaveAccessibleDescription('Write the member-only post body.');
    expect(creates).toBe(0);
    for (const [field, text] of [[title, 'Keyboard post'], [body, 'Synthetic member-only message.']] as const) {
      await advanceTo(page, field);
      await field.pressSequentially(text);
      await expect(field).not.toHaveAttribute('aria-invalid', 'true');
      await expect(field).not.toHaveAttribute('aria-describedby');
    }
    await advanceTo(page, save);
    await page.keyboard.press('Enter');
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Keyboard post', exact: true })).toBeVisible();
    const persisted = await owner.get(endpoint);
    expect(persisted.status()).toBe(200);
    expect((await persisted.json()).content).toMatchObject([{ title: 'Keyboard post', type: 'POST', status: 'DRAFT' }]);
    expect(creates).toBe(1);
  });
}

test('UX-016 guest-contact-native-required-fields-and-keyboard-correction', { tag: '@B8' }, async ({ page }) => {
  await page.goto('/contact');
  const form = page.locator('form.contact-form');
  const submit = form.getByRole('button', { name: 'Beam it Up', exact: true });
  const first = form.getByRole('textbox', { name: 'First Name', exact: true });
  let writes = 0;
  page.on('request', request => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && new URL(request.url()).pathname !== '/api/auth/refresh') writes++;
  });
  await form.evaluate(element => {
    element.addEventListener('submit', () => { (element as HTMLElement).dataset.keyboardSubmit = 'dispatched'; });
  });
  await advanceTo(page, submit);
  await page.keyboard.press('Enter');
  await expect(first).toBeFocused();
  expect(await first.evaluate((input: HTMLInputElement) => input.validity.valueMissing && !!input.validationMessage)).toBe(true);
  await expect(form).not.toHaveAttribute('data-keyboard-submit');
  for (const [label, value] of [
    ['First Name', 'Synthetic'], ['Last Name', 'Keyboard'], ['Email', 'contact@example.test'],
    ['Topic', 'Regression'], ['Message', 'Synthetic contact message.'],
  ]) {
    const field = form.getByRole('textbox', { name: label, exact: true });
    await expect(field).toHaveAttribute('required', '');
    await advanceTo(page, field);
    await field.pressSequentially(value);
  }
  const consent = form.getByRole('checkbox', { name: 'I agree to the terms and conditions', exact: true });
  await advanceTo(page, consent);
  await expect(consent).toBeEnabled();
  await advanceTo(page, submit);
  await page.keyboard.press('Enter');
  await expect(form).toHaveAttribute('data-keyboard-submit', 'dispatched');
  await expect(page).toHaveURL(url => url.pathname === '/contact');
  expect(writes).toBe(0);
});

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, label] of [['COURSE', 'Course'], ['DOWNLOAD', 'Download'], ['CONSULTATION', 'Consultation'], ['MEMBERSHIP', 'Membership']] as const) {
    test(`UX-016 ${role}-${type.toLowerCase()}-product-basics-names-help-and-keyboard-save`, { tag: '@B8' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, type, 'Keyboard Basics ' + role + ' ' + label);
      const endpoint = '/api/products/' + product.id;
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + product.id);
      const basics = page.getByRole('tabpanel', { name: 'Basics', exact: true });
      const name = basics.getByRole('textbox', { name: label + ' name', exact: true });
      const description = basics.getByRole('textbox', { name: label + ' description', exact: true });
      await expect(name).toHaveAccessibleDescription('Keep it clear and recognizable. You can refine marketing copy on the landing page later.');
      await expect(description).toHaveAccessibleDescription('Summarize the outcome, contents, or experience customers should expect.');
      await advanceTo(page, name);
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      expect(await name.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
      const correctedName = 'Accessible ' + label + ' ' + role;
      await name.pressSequentially(correctedName);
      expect(await name.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
      await advanceTo(page, description);
      await description.pressSequentially('Synthetic customer-facing description.');
      const back = page.getByRole('button', { name: 'Products', exact: true });
      await advanceTo(page, back);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(url => /^(\/app)(\/admin)?\/products$/.test(url.pathname));
      const saved = await owner.get(endpoint);
      expect(saved.status()).toBe(200);
      expect(await saved.json()).toMatchObject({ name: correctedName, description: 'Synthetic customer-facing description.' });
    });
  }
}

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const [type, kind, name, mime] of [
    ['VIDEO', 'video', 'keyboard-video.webm', 'video/webm'],
    ['RESOURCE', 'resource', 'keyboard-resource.txt', 'text/plain'],
  ] as const) {
    test(`UX-016 ${role}-membership-${kind}-keyboard-chooser-and-validation`, { tag: '@B8' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'MEMBERSHIP', 'Accessible Membership asset ' + role + ' ' + kind);
      const endpoint = '/api/products/' + product.id + '/membership';
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + product.id);
      await page.getByRole('tab', { name: 'Content', exact: true }).press('Enter');
      await page.getByRole('button', { name: '+ Add content', exact: true }).press('Enter');
      const picker = page.getByRole('dialog', { name: 'Add content', exact: true });
      await expect(picker.getByRole('button', { name: 'Close add content', exact: true })).toBeFocused();
      const option = picker.getByRole('button', { name: new RegExp('^' + kind[0].toUpperCase() + kind.slice(1) + ' ') });
      await advanceTo(page, option);
      await page.keyboard.press('Enter');
      const editor = page.getByRole('dialog', { name: 'Create ' + kind, exact: true });
      await expect(editor.getByRole('button', { name: 'Close content editor', exact: true })).toBeFocused();
      const title = editor.getByRole('textbox', { name: 'Title', exact: true });
      const save = editor.getByRole('button', { name: 'Save', exact: true });
      const browse = editor.getByRole('button', { name: /browse files/i }).first();
      let attempts = 0;
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === endpoint + '/content') attempts++;
      });
      await advanceTo(page, save);
      await page.keyboard.press('Enter');
      await expect(title).toHaveAccessibleDescription('Enter a ' + kind + ' title.');
      const missing = editor.getByRole('alert').filter({ hasText: 'Select a ' + kind + ' file.' });
      await expect(missing).toBeVisible();
      expect(attempts).toBe(0);

      await advanceTo(page, title);
      await title.pressSequentially('Keyboard ' + kind);
      await expect(title).not.toHaveAttribute('aria-invalid', 'true');
      await expect(title).not.toHaveAttribute('aria-describedby');
      await advanceTo(page, browse);
      const chooser = page.waitForEvent('filechooser');
      await browse.press('Enter');
      const payload = Buffer.from('Synthetic Membership metadata selection');
      await (await chooser).setFiles({ name, mimeType: mime, buffer: payload });
      await expect(missing).toHaveCount(0);
      await expect(editor.getByText('Selected file: ' + name, { exact: false })).toBeVisible();
      await advanceTo(page, save);
      const saved = page.waitForResponse(response => new URL(response.url()).pathname === endpoint + '/content'
        && response.request().method() === 'POST');
      await page.keyboard.press('Enter');
      expect((await saved).status()).toBe(201);
      await expect(editor).toHaveCount(0);
      expect(attempts).toBe(1);
      const stored = await owner.get(endpoint);
      expect(stored.status()).toBe(200);
      expect((await stored.json()).content).toMatchObject([{
        type, title: 'Keyboard ' + kind, status: 'DRAFT',
        [type === 'VIDEO' ? 'video' : 'file']: { fileName: name, fileType: mime, size: payload.length },
      }]);
    });
  }
}

for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`MKT-010 ${role}-contact-consent-keyboard-after-required-validation`, { tag: '@B8' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/contact');
    const form = page.locator('form.contact-form');
    const consent = form.locator('input[type="checkbox"][name="agree"]');
    await expect(consent).toHaveAccessibleName('I agree to the terms and conditions');
    const submit = form.getByRole('button', { name: 'Beam it Up', exact: true });
    const fields = [
      ['First Name', 'Synthetic'], ['Last Name', 'Keyboard'], ['Email', 'contact@example.test'],
      ['Topic', 'Regression'], ['Message', 'Synthetic contact message.'],
    ];
    let writes = 0;
    page.on('request', request => {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && new URL(request.url()).pathname !== '/api/auth/refresh') writes++;
    });
    await form.evaluate(element => {
      element.addEventListener('submit', () => {
        const root = element as HTMLFormElement;
        const value = Number(new FormData(root).has('agree'));
        root.dataset.keyboardConsentSubmissions = (root.dataset.keyboardConsentSubmissions ?? '') + value;
      });
    });
    await advanceTo(page, submit);
    await page.keyboard.press('Enter');
    await expect(form.getByRole('textbox', { name: 'First Name', exact: true })).toBeFocused();
    await expect(form).not.toHaveAttribute('data-keyboard-consent-submissions');
    for (const [label, value] of fields) {
      await test.step('Enter corrected ' + label + ' with the keyboard', async () => {
        const field = form.getByRole('textbox', { name: label, exact: true });
        await advanceTo(page, field);
        await field.pressSequentially(value);
        await expect(field).toHaveValue(value);
      });
    }
    await expect(consent).not.toBeChecked();
    for (const [enabled, expected] of [[true, '1'], [false, '10']] as const) {
      await test.step(enabled ? 'Check consent by keyboard' : 'Uncheck consent by keyboard', async () => {
        if (enabled) await advanceTo(page, consent);
        else await page.keyboard.press('Shift+Tab');
        await expect(consent).toBeFocused();
        await page.keyboard.press('Space');
        await expect(consent).toBeChecked({ checked: enabled });
      });
      await test.step('Submit valid Contact form with consent ' + enabled, async () => {
        await advanceTo(page, submit);
        await page.keyboard.press('Enter');
        await expect(form).toHaveAttribute('data-keyboard-consent-submissions', expected);
      });
    }
    expect(writes).toBe(0);
  });
}

test('UX-016 contact-consent-retains-its-accessible-name-when-checked', { tag: ['@B8', '@known-defect'] }, async ({ page }) => {
  await page.goto('/contact');
  const consent = page.locator('form.contact-form input[type="checkbox"][name="agree"]');
  const expectedName = 'I agree to the terms and conditions';
  await expect(consent).toHaveAccessibleName(expectedName);
  await advanceTo(page, consent);
  await page.keyboard.press('Space');
  await expect(consent).toBeChecked();
  const checked = await consent.ariaSnapshot();
  test.info().annotations.push({
    type: 'contact-consent-name',
    description: [Number(checked.includes('✓')), Number(checked.includes(expectedName)), Number(checked.includes('[checked]'))].join(','),
  });
  await page.keyboard.press('Space');
  await expect(consent).not.toBeChecked();
  await expect(consent).toHaveAccessibleName(expectedName);
  const stableName = 'checkbox "' + expectedName + '" [checked]';
  const hasDecorativeName = !checked.includes(stableName) && checked.includes('✓') && checked.includes(expectedName) && checked.includes('[checked]');
  if (hasDecorativeName) {
    test.info().annotations.push({ type: 'issue', description: 'QA-014' });
    test.fail(true, 'QA-014: a decorative tick becomes part of the checked control’s accessible name');
  }
  await test.step('Checking consent keeps the same accessible name', () => {
    expect(checked).toContain(stableName);
  });
  test.info().annotations.push({ type: 'issue', description: 'QA-014' });
  test.fail(true, 'Remove the QA-014 exception when the accessible name is stable');
});

test('UX-016 onboarding-bio-tagline-and-website-keyboard-errors-and-correction', { tag: '@B8' }, async ({ page, session }) => {
  const identity = await verifiedAccount(await session(), 'accessible-profile-steps');
  await browserLogin(page, identity.email);
  const next = page.getByRole('button', { name: 'Next', exact: true });
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === profilePath) writes++;
  });
  const advance = async () => {
    await advanceTo(page, next);
    await page.keyboard.press('Enter');
  };
  const replace = async (field: Locator, value: string) => {
    await advanceTo(page, field);
    await page.keyboard.press('ControlOrMeta+A');
    await field.pressSequentially(value);
  };
  await advance();
  await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toBeVisible();
  await advance();
  const bio = page.getByRole('textbox', { name: 'Bio', exact: true });
  const tagline = page.getByRole('textbox', { name: 'Tagline / Mission', exact: true });
  await replace(bio, 'short bio');
  await replace(tagline, 'short');
  const beforeBio = writes;
  await advance();
  await expect(bio).toHaveAccessibleDescription('Your bio should be at least 30 characters long');
  await expect(tagline).toHaveAccessibleDescription('Your tagline should be at least 10 characters');
  expect(writes).toBe(beforeBio);

  const validBio = 'Synthetic biography for keyboard onboarding.';
  const validTagline = 'Synthetic mission';
  await replace(bio, validBio);
  await replace(tagline, validTagline);
  await advance();
  const website = page.getByRole('textbox', { name: 'Website', exact: true });
  await expect(website).toBeVisible();
  expect(await profile(page.request)).toMatchObject({ bio: validBio, taglineMission: validTagline });
  await replace(website, 'invalid website');
  const beforeWebsite = writes;
  await advance();
  await expect(website).toHaveAccessibleDescription('Enter a valid URL (e.g. https://example.com or www.example.com)');
  expect(writes).toBe(beforeWebsite);
  const validWebsite = 'https://profile.example.test';
  await replace(website, validWebsite);
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === profilePath);
  await advance();
  expect((await saved).status()).toBe(200);
  expect((await profile(page.request)).website).toBe(validWebsite);
  await expect(website).toHaveCount(0);
});
