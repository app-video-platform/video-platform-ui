import { accounts, browserLogin, expect, login, publish, readyCourse, test } from '../fixtures';
const marker = 'zq-search-' + crypto.randomUUID();
const titles: string[] = [];

test.beforeAll(async ({ request }) => {
  await login(request, accounts.creator);
  for (const suffix of ['Alpha & guide', 'Beta + workshop']) {
    const title = marker + ' ' + suffix;
    await publish(request, (await readyCourse(request, title)).id);
    titles.push(title);
  }
});
for (const [role, email] of [['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creator], ['admin', accounts.admin]] as const) {
  test(`UX-008 ${role}-combobox-focus-keyboard-selection-and-escape`, { tag: '@B8' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    const input = page.getByRole('combobox', { name: 'Product search', exact: true });
    await input.focus();
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(input).toHaveAttribute('aria-controls', 'product-search-suggestions');
    const suffix = marker.slice(0, 2);
    await input.pressSequentially(suffix);
    const list = page.getByRole('listbox');
    await expect(list).toHaveAttribute('id', 'product-search-suggestions');
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    const entries = list.getByRole('option');
    await expect(entries).toHaveCount(2);
    expect((await entries.allTextContents()).sort()).toEqual([...titles].sort());
    for (const [key, index] of [['ArrowDown', 0], ['ArrowDown', 1], ['ArrowUp', 0]] as const) {
      await input.press(key);
      await expect(input).toBeFocused();
      await expect(entries.nth(index)).toHaveAttribute('aria-selected', 'true');
      await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
      await expect(input).toHaveAttribute('aria-activedescendant', 'product-search-option-' + index);
    }
    await input.press('Escape');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(suffix);
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(input).not.toHaveAttribute('aria-activedescendant');
    await expect(list).toHaveCount(0);
    await expect(page).toHaveURL(url => url.pathname === '/app/explore/search' && !url.search);

    await input.fill(marker);
    await expect(entries).toHaveCount(2);
    await input.press('ArrowDown');
    const selection = await entries.first().textContent();
    await input.press('Enter');
    await expect(page).toHaveURL(url => url.searchParams.get('term') === selection);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(selection!);
    await expect(page.getByRole('heading', { name: selection!, exact: true })).toBeVisible();
  });
  test('DISC-006 ' + role + '-autocomplete-trim-threshold-request-contract-and-clear', { tag: '@B6' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    await expect(page.getByRole('heading', { name: 'Results for “”', exact: true })).toBeVisible();
    const input = page.getByRole('combobox', { name: 'Product search', exact: true });
    const requests: URL[] = [];
    page.on('request', (request) => { const url = new URL(request.url()); if (url.pathname === '/api/products/search' && url.searchParams.get('size') === '10') requests.push(url); });
    await input.fill('s');
    await page.waitForTimeout(350); // This negative assertion must outwait the 250 ms debounce.
    expect(requests).toHaveLength(0);
    const completed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/products/search');
    await input.fill('  ' + marker + '  ');
    expect((await completed).status()).toBe(200);
    await expect(page.getByRole('option')).toHaveCount(2);
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get('term')).toBe(marker);
    expect(requests[0].searchParams.get('page')).toBe('0');
    expect(requests[0].searchParams.get('size')).toBe('10');
    await input.fill(marker + '-replacement');
    await input.fill('');
    await page.waitForTimeout(350);
    expect(requests).toHaveLength(1);
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('option')).toHaveCount(0);
  });
  test('DISC-007 ' + role + '-keyboard-wraparound-and-pointer-selection-open-encoded-search', { tag: '@B6' }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    const input = page.getByRole('combobox', { name: 'Product search', exact: true });
    await input.fill(marker);
    const options = page.getByRole('option');
    await expect(options).toHaveCount(2);
    const labels = await options.allTextContents();
    expect(labels.sort()).toEqual([...titles].sort());
    for (const [key, expected] of [['ArrowDown', 0], ['ArrowDown', 1], ['ArrowDown', 0], ['ArrowUp', 1]] as const) {
      await input.press(key);
      await expect(options.nth(expected)).toHaveAttribute('aria-selected', 'true');
      await expect(input).toHaveAttribute('aria-activedescendant', 'product-search-option-' + expected);
    }
    const selected = await options.nth(1).textContent();
    await input.press('Enter');
    await expect(page).toHaveURL((url) => url.pathname === '/app/explore/search' && url.searchParams.get('term') === selected && !url.searchParams.has('page'));
    await expect(input).toHaveValue(selected!);
    await input.fill(marker);
    await expect(options).toHaveCount(2);
    const pointerTitle = await options.nth(0).textContent();
    await options.nth(0).click();
    await expect(page).toHaveURL((url) => url.pathname === '/app/explore/search' && url.searchParams.get('term') === pointerTitle);
  });
  test('DISC-008 ' + role + '-escape-outside-click-error-and-query-recovery', { tag: ['@B6', '@controlled'] }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    await page.goto('/app/explore/search');
    const input = page.getByRole('combobox', { name: 'Product search', exact: true });
    await input.fill(marker);
    await expect(page.getByRole('option')).toHaveCount(2);
    await input.press('Escape');
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await input.fill('');
    await input.fill(marker);
    await expect(page.getByRole('option')).toHaveCount(2);
    await page.locator('.results-pagination').click({ position: { x: 1, y: 1 } });
    // Current dropdown has Escape dismissal but no outside-click handler.
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    const failedTerm = marker + '-unavailable';
    let failed = 0;
    await page.route('**/api/products/search?**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('term') === failedTerm && url.searchParams.get('size') === '10') {
        failed++; await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic search outage"}' });
      } else await route.continue();
    });
    await input.fill(failedTerm);
    await expect.poll(() => failed, { timeout: 20_000 }).toBe(4); // Actual QueryClient has three retries.
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('option')).toHaveCount(0);
    await expect(page.getByText('No suggestions', { exact: true })).toBeHidden();
    await input.press('Enter');
    await expect(page).toHaveURL((url) => url.pathname === '/app/explore/search' && url.searchParams.get('term') === failedTerm);
    await expect(page.getByText('No products found for “' + failedTerm + '”.', { exact: true })).toBeVisible();
    await input.fill(marker);
    await expect(page.getByRole('option')).toHaveCount(2);
  });
  test('DISC-010 ' + role + '-zero-results-loading-outage-and-reload-recovery-stay-distinct', { tag: ['@B6', '@controlled'] }, async ({ page }) => {
    if (email) await browserLogin(page, email);
    const noMatch = 'absent-' + crypto.randomUUID();
    await page.goto('/app/explore/search?term=' + noMatch);
    await expect(page.getByText('No products found for “' + noMatch + '”.', { exact: true })).toBeVisible();
    let available = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/products/search?**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('size') !== '20' || url.searchParams.get('term') !== marker || available) { await route.continue(); return; }
      await held;
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Synthetic catalog unavailable"}' });
    });
    await page.goto('/app/explore/search?term=' + marker);
    await expect(page.getByText('Loading results...', { exact: true })).toBeVisible();
    release();
    await expect(page.getByText("Couldn't load results—try again.", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: new RegExp(marker) })).toHaveCount(0);
    available = true;
    await page.reload();
    await expect(page.locator('.results-list h3')).toHaveText([titles[1], titles[0]]);
    await expect(page.getByText("Couldn't load results—try again.", { exact: true })).toHaveCount(0);
  });
}
