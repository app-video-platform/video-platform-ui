import { accounts, browserLogin, createProduct, csrfHeaders, expect, readyCourse, test } from '../fixtures';

for (const type of ['COURSE', 'DOWNLOAD'] as const) {
  test(`LOCAL-009 ${type.toLowerCase()}-remote-picker-panels-and-generic-upload-boundary`,
    { tag: ['@B8', '@controlled'] }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const title = 'Import picker fixture ' + type;
      const product = type === 'COURSE' ? await readyCourse(owner, title) : await createProduct(owner, type, title);
      const sections = '/api/products/' + product.id + '/sections';
      const headers = await csrfHeaders(owner);
      const lessonTitle = 'Remote picker video lesson';
      if (type === 'COURSE') {
        const response = await owner.post(sections + '/' + product.details.sections[0].id + '/lessons',
          { headers, data: { type: 'VIDEO', title: lessonTitle, position: 2 } });
        expect(response.status()).toBe(201);
      } else {
        const response = await owner.post(sections, { headers, data: { title: 'Remote picker file group' } });
        expect(response.status()).toBe(201);
      }
      // The default fixture aborts all non-loopback traffic, including Companion.
      // Enter each panel without signing in or importing a remote object.
      const unexpectedWrites: string[] = [];
      page.on('request', request => {
        const { pathname } = new URL(request.url());
        if (request.method() !== 'GET' && (pathname === '/upload' || pathname.startsWith(sections))) {
          unexpectedWrites.push(pathname);
        }
      });
      await browserLogin(page, accounts.creator);
      await page.goto('/app/products/edit/' + product.id);
      if (type === 'COURSE') {
        await page.getByRole('tab', { name: 'Curriculum', exact: true }).click();
        await page.getByRole('button', { name: 'Edit ' + lessonTitle, exact: true }).click();
      } else {
        await page.getByRole('tab', { name: 'Files', exact: true }).click();
      }
      const dashboard = page.locator('.custom-uppy-dashboard');
      await expect(dashboard).toHaveCount(1);
      for (const provider of ['Google Drive', 'Dropbox', 'OneDrive', 'Link', 'Unsplash']) {
        await test.step('Open and cancel the ' + provider + ' picker', async () => {
          const tab = dashboard.getByRole('tab', { name: provider, exact: true });
          await tab.press('Enter');
          const panel = dashboard.getByRole('tabpanel');
          await expect(panel.getByRole('heading', { name: 'Import from ' + provider, exact: true })).toBeVisible();
          await panel.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
          await expect(panel).toHaveCount(0);
          await expect(tab).toBeVisible();
        });
      }
      await expect(dashboard.getByRole('button', { name: /^Upload(?: \d+ files?)?$/ })).toHaveCount(0);
      expect(unexpectedWrites).toEqual([]);
    });
}
