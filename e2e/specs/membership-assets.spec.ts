import { accounts, browserLogin, createProduct, csrfHeaders, expect, test } from '../fixtures';
import { thumbnailBytes } from '../storage';

for (const [role, email] of [['owner', accounts.creator], ['admin', accounts.admin]] as const) {
  for (const status of ['DRAFT', 'HIDDEN']) {
  const roleVariation = role + (status === 'HIDDEN' ? '-hidden' : '');
  for (const [type, field, fileName, mimeType] of [
    ['VIDEO', 'video', 'synthetic-member-video.mp4', 'video/mp4'],
    ['RESOURCE', 'file', 'synthetic-member-resource.txt', 'text/plain'],
    ['RESOURCE', 'file', 'synthetic-member-resource.pdf', 'application/pdf'],
    ['RESOURCE', 'file', 'synthetic-member-resource.zip', 'application/zip'],
    ['RESOURCE', 'file', 'synthetic-member-resource-xzip.zip', 'application/x-zip-compressed'],
    ['RESOURCE', 'file', 'synthetic-member-resource.doc', 'application/msword'],
    ['RESOURCE', 'file', 'synthetic-member-resource.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['RESOURCE', 'file', 'synthetic-member-resource.xls', 'application/vnd.ms-excel'],
    ['RESOURCE', 'file', 'synthetic-member-resource.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['RESOURCE', 'file', 'synthetic-member-resource.ppt', 'application/vnd.ms-powerpoint'],
    ['RESOURCE', 'file', 'synthetic-member-resource.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['RESOURCE', 'file', 'synthetic-member-resource.png', 'image/png'],
    ['RESOURCE', 'file', 'synthetic-member-resource.mp3', 'audio/mpeg'],
  ] as const) {
    const catalogId = type === 'VIDEO' || mimeType === 'text/plain' ? 'MEM-020' : 'MEM-004';
    const formatVariation = catalogId === 'MEM-004' ? '-' + fileName.replace('synthetic-member-resource', '').replaceAll('.', '') : '';
    test(catalogId + ' ' + roleVariation + '-' + type.toLowerCase() + formatVariation + '-local-selection-saves-metadata-without-upload-or-importers', { tag: '@B4' }, async ({ page, session }) => {
      const owner = await session(accounts.creator);
      const product = await createProduct(owner, 'MEMBERSHIP', 'QA selection-only Membership ' + role + ' ' + type);
      if (status === 'HIDDEN') expect((await owner.patch('/api/products/' + product.id, {
        headers: await csrfHeaders(owner), data: { status },
      })).status()).toBe(200);
      const path = '/api/products/' + product.id + '/membership';
      await browserLogin(page, email);
      const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === path);
      await page.goto('/app/products/edit/' + product.id);
      expect((await loaded).status()).toBe(200);
      await page.getByRole('tab', { name: 'Content', exact: true }).click();
      let binaryWrites = 0;
      let productWrites = 0;
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (request.method() !== 'GET' && (url.pathname === '/upload' || /\/media\/|\/files\/presign|\/files\/confirm/.test(url.pathname))) binaryWrites++;
        if (request.method() === 'PATCH' && url.pathname === '/api/products/' + product.id) productWrites++;
      });
      await page.getByRole('button', { name: '+ Add content', exact: true }).click();
      await page.getByRole('dialog', { name: 'Add content', exact: true })
        .getByRole('button', { name: type === 'VIDEO' ? /^Video / : /^Resource / }).click();
      const editor = page.getByRole('dialog', { name: 'Create ' + type.toLowerCase(), exact: true });
      await editor.getByLabel('Title', { exact: true }).fill('QA selected ' + type);
      await editor.getByLabel('Description', { exact: true }).fill('Synthetic metadata-only selection.');
      for (const provider of ['Google Drive', 'Dropbox', 'OneDrive', 'Unsplash', 'Link']) {
        await expect(editor.getByRole('button', { name: provider, exact: true })).toHaveCount(0);
      }
      const bytes = mimeType === 'image/png' ? thumbnailBytes
        : Buffer.from('Synthetic selection fixture; no playable media or byte-delivery claim.');
      await editor.locator('input[type="file"]').first().setInputFiles({ name: fileName, mimeType, buffer: bytes });
      await expect(editor.getByText(new RegExp('Selected file: ' + fileName.replaceAll('.', '\\.')))).toBeVisible();
      await expect(editor.getByRole('button', { name: /^Upload/ })).toHaveCount(0);
      const saved = page.waitForResponse((response) => new URL(response.url()).pathname === path + '/content' && response.request().method() === 'POST');
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      const response = await saved;
      expect(response.status()).toBe(201);
      expect(response.request().headers()['content-type']).toContain('application/json');
      const metadata = await response.json();
      expect(metadata).toMatchObject({ type, status: 'DRAFT', title: 'QA selected ' + type,
        [field]: { fileName, fileType: mimeType, size: bytes.length, fileId: expect.any(String) } });
      expect(metadata[field]).not.toHaveProperty('url');
      await expect(editor).toHaveCount(0);
      const read = await owner.get(path);
      expect(read.status()).toBe(200);
      expect((await read.json()).content).toEqual([metadata]);
      const reloaded = page.waitForResponse((result) => new URL(result.url()).pathname === path);
      await page.reload();
      expect((await reloaded).status()).toBe(200);
      await page.getByRole('tab', { name: 'Content', exact: true }).click();
      await expect(page.getByRole('heading', { name: metadata.title, exact: true })).toBeVisible();
      await expect(page.locator('.membership-content-list-item')).toContainText(fileName);
      expect(binaryWrites).toBe(0);
      expect(productWrites).toBe(0);
    });
  }
  }
}
