import type { Page } from '@playwright/test';
import { browserLogin, browserLogout, expect, profile, profilePath, test, verifiedAccount } from '../fixtures';

async function nextSaved(page: Page) {
  const saved = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath && response.request().method() === 'PUT');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  expect((await saved).status()).toBe(200);
}

test('PROF-001 onboarding-steps-await-real-profile-writes-and-reload-saved-fields', { tag: '@B1' }, async ({ page, session }) => {
  const identity = await verifiedAccount(await session(), 'onboarding-fields');
  await browserLogin(page, identity.email);
  await expect(page).toHaveURL(/\/onboarding$/);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Basic Profile', exact: true })).toBeVisible();
  await page.getByLabel('Title', { exact: true }).fill('  Synthetic teacher  ');
  await page.getByLabel('Title', { exact: true }).blur();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Synthetic teacher');
  await nextSaved(page);
  await expect(page.getByRole('heading', { name: 'About You', exact: true })).toBeVisible();
  await page.getByLabel('Bio', { exact: true }).fill('Synthetic biography that contains more than thirty characters.');
  await page.getByLabel('Tagline / Mission', { exact: true }).fill('A synthetic mission');
  await nextSaved(page);
  await expect(page.getByRole('heading', { name: 'Additional information', exact: true })).toBeVisible();
  await page.getByLabel('Website', { exact: true }).fill('https://onboarding.example.test');
  await nextSaved(page);
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  const saved = await profile(page.request);
  expect(saved).toMatchObject({ title: 'Synthetic teacher', bio: 'Synthetic biography that contains more than thirty characters.', taglineMission: 'A synthetic mission', website: 'https://onboarding.example.test', onboardingCompleted: false });
  await page.reload();
  await expect(page.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(saved.title);
  await nextSaved(page);
  await expect(page.getByLabel('Bio', { exact: true })).toHaveValue(saved.bio);
  await expect(page.getByLabel('Tagline / Mission', { exact: true })).toHaveValue(saved.taglineMission);
  await nextSaved(page);
  await expect(page.getByLabel('Website', { exact: true })).toHaveValue(saved.website);
});

test('PROF-001 failed-save-keeps-step-and-edits-until-explicit-retry-succeeds', { tag: ['@B1', '@controlled'] }, async ({ page, session }) => {
  const identity = await verifiedAccount(await session(), 'onboarding-retry');
  await browserLogin(page, identity.email);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  let writes = 0;
  await page.route('**/api/user/userInfo', async (route) => {
    if (route.request().method() !== 'PUT') { await route.continue(); return; }
    writes++;
    if (writes === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic profile failure"}' });
    else await route.continue();
  });
  await page.getByLabel('Title', { exact: true }).fill('Retained onboarding title');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('We could not save your profile changes. Your answers are still here; retry to continue.');
  await expect(page.getByRole('heading', { name: 'Basic Profile', exact: true })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Retained onboarding title');
  expect((await profile(page.request)).title).not.toBe('Retained onboarding title');
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'About You', exact: true })).toBeVisible();
  expect((await profile(page.request)).title).toBe('Retained onboarding title');
  expect(writes).toBe(2);
});

test('PROF-002 onboarding-populated-boundaries-and-optional-empty-values', { tag: '@B1' }, async ({ page, session }) => {
  const identity = await verifiedAccount(await session(), 'onboarding-validation');
  await browserLogin(page, identity.email);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('x');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Title must be at least 2 characters', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveAttribute('maxlength', '50');
  await page.getByLabel('Title', { exact: true }).fill('  AB  ');
  await page.getByLabel('Title', { exact: true }).blur();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('AB');
  await nextSaved(page);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('x'.repeat(51));
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('x'.repeat(50));
  await nextSaved(page);
  await page.getByLabel('Bio', { exact: true }).fill('x'.repeat(29));
  await page.getByLabel('Tagline / Mission', { exact: true }).fill('x'.repeat(9));
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Your bio should be at least 30 characters long', { exact: true })).toBeVisible();
  await expect(page.getByText('Your tagline should be at least 10 characters', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Bio', { exact: true })).toHaveAttribute('maxlength', '250');
  await expect(page.getByLabel('Tagline / Mission', { exact: true })).toHaveAttribute('maxlength', '120');
  await page.getByLabel('Bio', { exact: true }).fill('x'.repeat(30));
  await page.getByLabel('Tagline / Mission', { exact: true }).fill('x'.repeat(10));
  await nextSaved(page);
  expect(await profile(page.request)).toMatchObject({ bio: 'x'.repeat(30), taglineMission: 'x'.repeat(10) });
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByLabel('Bio', { exact: true }).fill('x'.repeat(251));
  await page.getByLabel('Tagline / Mission', { exact: true }).fill('x'.repeat(121));
  await expect(page.getByLabel('Bio', { exact: true })).toHaveValue('x'.repeat(250));
  await expect(page.getByLabel('Tagline / Mission', { exact: true })).toHaveValue('x'.repeat(120));
  await nextSaved(page);
  await page.getByLabel('Website', { exact: true }).fill('invalid website');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Enter a valid URL (e.g. https://example.com or www.example.com)', { exact: true })).toBeVisible();
  for (const website of ['www.example.test', 'https://profile.example.test/path?synthetic=1', '']) {
    await page.getByLabel('Website', { exact: true }).fill(website);
    await nextSaved(page);
    expect((await profile(page.request)).website).toBe(website);
    if (website) await page.getByRole('button', { name: 'Back', exact: true }).click();
  }
  const saved = await profile(page.request);
  expect(saved.title).toHaveLength(50); expect(saved.bio).toHaveLength(250); expect(saved.taglineMission).toHaveLength(120);
  expect(saved.website).toBe('');
});

for (const exit of ['skip', 'continue']) {
  test('PROF-003 ' + exit + '-navigates-home-without-changing-completion-and-signin-reenters-onboarding', { tag: '@B1' }, async ({ page, session }) => {
    const identity = await verifiedAccount(await session(), 'onboarding-exit');
    await browserLogin(page, identity.email);
    if (exit === 'continue') {
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      for (let index = 0; index < 3; index++) await nextSaved(page);
    }
    await page.getByRole('button', { name: exit === 'skip' ? 'Skip' : 'Continue', exact: true }).click();
    await expect(page).toHaveURL(/\/app$/);
    expect((await profile(page.request)).onboardingCompleted).toBe(false);
    await browserLogout(page);
    await browserLogin(page, identity.email);
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.reload();
    await expect(page.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
    expect((await profile(page.request)).onboardingCompleted).toBe(false);
  });
}

for (const [platform, label] of [['FACEBOOK', 'Facebook'], ['INSTAGRAM', 'Instagram'], ['X', 'X'], ['YOUTUBE', 'Youtube'], ['TIKTOK', 'Tiktok']]) {
  test('PROF-018 ' + platform.toLowerCase() + '-editor-confirm-outside-close-clear-and-persist', { tag: '@B1' }, async ({ page, session }) => {
    const identity = await verifiedAccount(await session(), 'onboarding-social');
    await browserLogin(page, identity.email);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await nextSaved(page); await nextSaved(page);
    await expect(page.getByRole('heading', { name: 'Additional information', exact: true })).toBeVisible();
    const open = async () => { await page.getByTitle(label, { exact: true }).click(); return page.getByPlaceholder('Enter value...', { exact: true }); };
    const first = await open();
    await first.fill('https://social.example.test/original'); await first.press('Enter');
    await expect(first).toHaveCount(0);
    const edit = await open();
    await expect(edit).toHaveValue('https://social.example.test/original');
    await edit.fill('https://social.example.test/edited');
    await page.locator('.input-panel button').click();
    await expect(edit).toHaveCount(0);
    const cancel = await open();
    await expect(cancel).toHaveValue('https://social.example.test/edited');
    await cancel.fill('https://social.example.test/discarded');
    await page.getByRole('heading', { name: 'Additional information', exact: true }).click();
    await expect(cancel).toHaveCount(0);
    await nextSaved(page);
    let saved = await profile(page.request);
    expect(saved.socialLinks).toMatchObject([{ platform, url: 'https://social.example.test/edited' }]);
    expect(saved.socialLinks).toHaveLength(1);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    const clear = await open();
    await expect(clear).toHaveValue('https://social.example.test/edited');
    await clear.fill(''); await page.locator('.input-panel button').click();
    await expect(clear).toHaveCount(0);
    await nextSaved(page);
    saved = await profile(page.request);
    expect(saved.socialLinks).toEqual([]);
    await page.reload();
    expect((await profile(page.request)).socialLinks).toEqual([]);
  });
}

for (const failure of ['none', 'http', 'network']) {
  test('PROF-017 controlled-location-' + failure + '-lookup-and-profile-city-country-persistence', { tag: ['@B1', '@controlled'] }, async ({ page, session }) => {
    const identity = await verifiedAccount(await session(), 'onboarding-location');
    await browserLogin(page, identity.email);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await nextSaved(page); await nextSaved(page);
    const place = { lat: '37.3891', lon: '-5.9845', type: 'city', class: 'place', osm_id: 1,
      licence: 'Synthetic location fixture', osm_type: 'relation', place_id: 1, importance: 1,
      display_name: 'Synthetic Seville, Spain', boundingbox: [] };
    let searches = 0; let reverses = 0;
    await page.route('https://nominatim.openstreetmap.org/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/search') { searches++; await route.fulfill({ contentType: 'application/json', body: JSON.stringify([place]) }); return; }
      expect(url.pathname).toBe('/reverse');
      expect(url.searchParams.get('lat')).toBe(place.lat); expect(url.searchParams.get('lon')).toBe(place.lon);
      reverses++;
      if (reverses === 1 && failure !== 'none') {
        if (failure === 'network') await route.abort('failed'); else await route.fulfill({ status: 503, body: '{}' });
      } else await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ address: { city: 'Synthetic Seville', country: 'Spain' } }) });
    });
    // The current component exposes search selection, with no native-location action.
    await expect(page.getByRole('button', { name: /use (my |current )?location|locate me/i })).toHaveCount(0);
    await page.getByPlaceholder('Search city or country', { exact: true }).pressSequentially('Synthetic Seville');
    await page.getByRole('menuitem', { name: place.display_name, exact: true }).click();
    if (failure !== 'none') {
      await expect(page.getByRole('alert')).toContainText('We could not look up this location. Retry the lookup or choose another result.');
      const prior = await profile(page.request);
      expect(prior.city === 'Synthetic Seville').toBe(false);
      await page.getByRole('button', { name: 'Retry location lookup', exact: true }).click();
    }
    await expect.poll(() => reverses).toBe(failure === 'none' ? 1 : 2);
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === profilePath && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ city: 'Synthetic Seville', country: 'Spain' });
    expect(response.request().postDataJSON()).not.toHaveProperty('lat');
    expect(response.request().postDataJSON()).not.toHaveProperty('long');
    expect(await profile(page.request)).toMatchObject({ city: 'Synthetic Seville', country: 'Spain' });
    await page.reload();
    expect(await profile(page.request)).toMatchObject({ city: 'Synthetic Seville', country: 'Spain' });
    expect(searches).toBeGreaterThan(0); expect(reverses).toBe(failure === 'none' ? 1 : 2);
  });
}
