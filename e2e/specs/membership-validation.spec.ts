import { accounts, browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    for (const type of ['POST', 'VIDEO', 'RESOURCE']) {
      test('MEM-005 ' + role + '-' + status.toLowerCase() + '-' + type.toLowerCase() + '-required-data-and-selection-correct-before-persistence', { tag: '@B4' }, async ({ page, session }) => {
        const owner = await session(accounts.creator);
        const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership validation ' + role + ' ' + status + ' ' + type);
        const productPath = '/api/products/' + product.id;
        const path = productPath + '/membership';
        if (status === 'HIDDEN') expect((await owner.patch(productPath, { headers: await csrfHeaders(owner), data: { status } })).status()).toBe(200);
        await browserLogin(page, email);
        const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
        await page.goto('/app/products/edit/' + product.id);
        expect((await loaded).status()).toBe(200);
        await page.getByRole('tab', { name: 'Content', exact: true }).click();
        let creates = 0;
        page.on('request', (request) => {
          if (new URL(request.url()).pathname === path + '/content' && request.method() === 'POST') creates++;
        });
        await page.getByRole('button', { name: '+ Add content', exact: true }).click();
        await page.getByRole('dialog', { name: 'Add content', exact: true })
          .getByRole('button', { name: new RegExp('^' + type[0] + type.slice(1).toLowerCase() + ' ') }).click();
        const editor = page.getByRole('dialog', { name: 'Create ' + type.toLowerCase(), exact: true });
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(editor.getByText('Enter a ' + type.toLowerCase() + ' title.', { exact: true })).toBeVisible();
        if (type === 'POST') await expect(editor.getByText('Write the member-only post body.', { exact: true })).toBeVisible();
        else await expect(editor.getByText('Select a ' + (type === 'VIDEO' ? 'video' : 'resource') + ' file.', { exact: true })).toBeVisible();
        expect(creates).toBe(0);
        await editor.getByLabel('Title', { exact: true }).fill('   ');
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        expect(creates).toBe(0);
        const title = 'QA corrected ' + type;
        await editor.getByLabel('Title', { exact: true }).fill(title);
        if (type === 'POST') {
          await editor.getByLabel('Body', { exact: true }).fill('   ');
          await editor.getByRole('button', { name: 'Save', exact: true }).click();
          expect(creates).toBe(0);
          await editor.getByLabel('Body', { exact: true }).fill('Synthetic corrected member-only body.');
        } else {
          const input = editor.locator('input[type="file"]').first();
          await input.setInputFiles({ name: 'unsupported.exe', mimeType: 'application/x-msdownload', buffer: Buffer.from('Synthetic unsupported selection') });
          await expect(editor.getByText(/You can only upload/).first()).toBeVisible();
          await expect(editor.locator('[class$="__selected"]')).toHaveCount(0);
          expect(creates).toBe(0);
          const mimeType = type === 'VIDEO' ? 'video/mp4' : 'text/plain';
          const extension = type === 'VIDEO' ? '.mp4' : '.txt';
          await input.setInputFiles({ name: 'synthetic-empty' + extension, mimeType, buffer: Buffer.alloc(0) });
          await expect(editor.locator('[class$="__selected"]')).toBeVisible();
          const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/content' && response.request().method() === 'POST');
          await editor.getByRole('button', { name: 'Save', exact: true }).click();
          expect((await rejected).status()).toBe(400);
          await expect(editor.locator('.membership-content-editor__error')).toBeVisible();
          const empty = await owner.get(path);
          expect(empty.status()).toBe(200);
          expect((await empty.json()).content).toEqual([]);
          await editor.locator('.uppy-Dashboard-Item-action--remove').click();
          await expect(editor.locator('[class$="__selected"]')).toHaveCount(0);
          await input.setInputFiles({ name: 'synthetic-valid' + extension, mimeType, buffer: Buffer.from('Synthetic selection metadata') });
          await expect(editor.locator('[class$="__selected"]')).toContainText('synthetic-valid' + extension);
        }
        const saved = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/content' && response.request().method() === 'POST');
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        const response = await saved;
        expect(response.status()).toBe(201);
        expect(await response.json()).toMatchObject({ type, title, status: 'DRAFT' });
        await expect(editor).toHaveCount(0);
        await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
        const persisted = await owner.get(path);
        expect(persisted.status()).toBe(200);
        expect((await persisted.json()).content).toMatchObject([{ type, title, status: 'DRAFT' }]);
        expect(creates).toBe(type === 'POST' ? 1 : 2);
      });
    }
  }
}
