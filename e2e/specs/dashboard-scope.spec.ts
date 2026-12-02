import { accounts, browserLogin, expect, test } from '../fixtures';
import { reportingCreator, seedCustomerHistory } from '../reporting-fixtures';

test('ANALYTICS-013 forged-creator-selector-and-browser-home-use-current-principal', { tag: '@B7-fake-pending' }, async ({ page, session }) => {
  const history = await seedCustomerHistory(session);
  const other = await reportingCreator(await session(), history.admin, 'scope-other');
  const path = '/api/creator/dashboard/summary';
  const own = await history.owner.request.get(path);
  const foreignSelector = await history.owner.request.get(path, { params: { creatorId: other.id } });
  expect(own.status()).toBe(200);
  expect(foreignSelector.status()).toBe(200);
  const initial = await own.json();
  const forged = await foreignSelector.json();
  expect(forged.metrics).toEqual(initial.metrics);
  expect(forged.topProducts).toEqual(initial.topProducts);
  expect(forged.activities.map(({ id }: { id: string }) => id)).toEqual(initial.activities.map(({ id }: { id: string }) => id));
  const stranger = await other.request.get(path, { params: { creatorId: history.owner.id } });
  expect(stranger.status()).toBe(200);
  expect(await stranger.json()).toMatchObject({
    metrics: [{ value: 'EUR 0' }, { value: '0' }, { value: '0' }, { state: 'unavailable' }],
    topProducts: [], activities: [], attentionItems: [],
  });
  for (const [email, revenue] of [[history.owner.email, 'EUR 12.30'], [other.email, 'EUR 0']] as const) {
    await browserLogin(page, email);
    const response = page.waitForResponse((result) => new URL(result.url()).pathname === path);
    await page.goto('/app');
    expect((await response).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Business metrics' })
      .getByRole('link', { name: 'View Revenue details', exact: true })).toContainText(revenue);
  }
  // Keep a positive role control alongside the API role-denial matrix.
  expect((await (await session(accounts.admin)).get(path)).status()).toBe(403);
});
