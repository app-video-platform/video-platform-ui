import { accounts, browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
    test('MEM-007 ' + role + '-' + status.toLowerCase() + '-generic-api-mime-and-video-picker-boundary', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const caller = await session(email);
      const product = await createProduct(owner, 'MEMBERSHIP', 'QA Membership MIME boundary ' + role + ' ' + status);
      const productPath = '/api/products/' + product.id;
      if (status === 'HIDDEN') expect((await owner.patch(productPath, { headers: await csrfHeaders(owner), data: { status } })).status()).toBe(200);
      const path = productPath + '/membership';
      const created = await caller.post(path + '/content', { headers: await csrfHeaders(caller), data: {
        type: 'VIDEO', title: 'QA generic MIME Video metadata', status: 'DRAFT',
        video: { fileName: 'synthetic-existing.pdf', fileType: 'application/pdf', size: 25 },
      } });
      expect(created.status()).toBe(201);
      const metadata = await created.json();
      expect(metadata).toMatchObject({ type: 'VIDEO', video: { fileName: 'synthetic-existing.pdf', fileType: 'application/pdf', size: 25, fileId: expect.any(String) } });
      expect(metadata.video).not.toHaveProperty('url');
      await browserLogin(page, email);
      const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
      await page.goto('/app/products/edit/' + product.id);
      expect((await loaded).status()).toBe(200);
      await page.getByRole('tab', { name: 'Content', exact: true }).click();
      await page.getByRole('button', { name: 'Edit ' + metadata.title, exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'Edit video', exact: true });
      await expect(editor.getByLabel('Title', { exact: true })).toHaveValue(metadata.title);
      await expect(editor.locator('.membership-video-editor__selected')).toContainText('synthetic-existing.pdf');
      const input = editor.locator('input[type="file"]').first();
      await expect(input).toHaveAttribute('accept', 'video/*');
      let metadataWrites = 0;
      page.on('request', (request) => {
        if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith(path + '/content')) metadataWrites++;
      });
      await input.setInputFiles({ name: 'synthetic-new.pdf', mimeType: 'application/pdf', buffer: Buffer.from('Synthetic PDF selection') });
      await expect(editor.getByText(/You can only upload/).first()).toBeVisible();
      await expect(editor.locator('.membership-video-editor__selected')).toContainText('synthetic-existing.pdf');
      expect(metadataWrites).toBe(0);
      const read = await owner.get(path);
      expect(read.status()).toBe(200);
      expect((await read.json()).content).toEqual([metadata]);
      await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(editor).toHaveCount(0);
    });
  }
}
