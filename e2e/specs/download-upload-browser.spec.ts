import { utimes, writeFile } from 'node:fs/promises';
import type { TestInfo } from '@playwright/test';
import { accounts, browserLogin, expect, test } from '../fixtures';
import { interceptLocalUpload, issueDownload } from '../storage';

type UploadStage = 'presign' | 'storage' | 'confirmation';
const managers = [['owner', accounts.creator], ['admin', accounts.admin]] as const;

async function fixedFixtureFile(testInfo: TestInfo, fixture: Awaited<ReturnType<typeof issueDownload>>) {
  const localFile = testInfo.outputPath(fixture.metadata.fileName);
  const modified = new Date('2024-04-03T10:00:00Z');
  await writeFile(localFile, fixture.bytes, { mode: 0o600 });
  await utimes(localFile, modified, modified);
  return localFile;
}

for (const [role, email] of managers) {
  test(`FILE-001 ${role}-confirmed-upload-persists-after-reload-without-exposing-a-url`,
    { tag: ['@B3', '@controlled'] }, async ({ page, session, baseURL }, testInfo) => {
      const owner = await session(accounts.creator);
      const fixture = await issueDownload(owner, 'Canonical browser upload ' + role);
      const localFile = await fixedFixtureFile(testInfo, fixture);
      const { presign, confirmation } = await interceptLocalUpload(page, fixture.files, baseURL);
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + fixture.download.id);
      const files = page.getByRole('tab', { name: 'Files', exact: true });
      await files.click();
      const group = page.locator('#section-' + fixture.sectionId);
      const row = group.locator('.file-row');
      const stored = async () => {
        const response = await owner.get(fixture.productPath);
        expect(response.status()).toBe(200);
        return (await response.json()).details.sections.find((section: { id: string }) => section.id === fixture.sectionId).files;
      };
      await expect(row).toHaveCount(0);
      expect(await stored()).toEqual([]);
      const stages: string[] = [];
      page.on('response', response => {
        const path = new URL(response.url()).pathname;
        if (path === presign) stages.push('presign ' + response.status());
        if (path.startsWith('/storage/') && response.request().method() === 'PUT') stages.push('upload ' + response.status());
        if (path === confirmation) stages.push('confirm ' + response.status());
      });
      let releaseStorage!: () => void;
      const storageGate = new Promise<void>(resolve => { releaseStorage = resolve; });
      await page.route(url => url.pathname.startsWith('/storage/'), async route => {
        await storageGate;
        await route.continue();
      }, { times: 1 });
      const requested = page.waitForRequest(request =>
        request.method() === 'PUT' && new URL(request.url()).pathname.startsWith('/storage/'));
      const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === confirmation
        && response.request().method() === 'POST');
      try {
        await group.locator('input.uppy-Dashboard-input').first().setInputFiles(localFile);
        await requested;
        expect(stages).toEqual(['presign 200']);
        await expect(row).toHaveCount(0);
        expect(await stored()).toEqual([]);
      } finally {
        releaseStorage();
      }
      const response = await confirmed;
      expect(response.status()).toBe(201);
      const { fileId } = await response.json();
      expect(stages).toEqual(['presign 200', 'upload 200', 'confirm 201']);
      await page.reload();
      await files.click();
      await expect(row.getByText(fixture.metadata.fileName, { exact: true })).toBeVisible();
      const persisted = await stored();
      expect(persisted).toMatchObject([{
        id: fileId, fileName: fixture.metadata.fileName, size: fixture.bytes.length, fileType: fixture.metadata.fileType,
      }]);
      expect(persisted[0].url == null).toBe(true);
    });

  test(`FILE-002 ${role}-native-file-selection-deduplicates-until-editor-remount`,
    { tag: ['@B3', '@controlled'] }, async ({ page, session, baseURL }, testInfo) => {
      const owner = await session(accounts.creator);
      const fixture = await issueDownload(owner, 'File selection deduplication ' + role);
      const localFile = await fixedFixtureFile(testInfo, fixture);

      const { presign, confirmation } = await interceptLocalUpload(page, fixture.files, baseURL);
      const requests: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path === presign || path === confirmation) requests.push(request.method());
      });
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + fixture.download.id);
      const files = page.getByRole('tab', { name: 'Files', exact: true });
      await files.click();

      const group = page.locator('#section-' + fixture.sectionId);
      const input = group.locator('input.uppy-Dashboard-input').first();
      const queueRemove = group.locator('button.uppy-Dashboard-Item-action--remove');
      const savedRows = group.locator('.file-row').filter({ hasText: fixture.metadata.fileName });
      const savedFiles = async () => {
        const product = await owner.get(fixture.productPath);
        expect(product.status()).toBe(200);
        return (await product.json()).details.sections.find((section: { id: string }) => section.id === fixture.sectionId).files;
      };
      const upload = async () => {
        const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === confirmation
          && response.request().method() === 'POST');
        await input.setInputFiles(localFile);
        expect((await confirmed).status()).toBe(201);
      };

      await upload();
      await expect(savedRows).toHaveCount(1);
      await queueRemove.click();
      await expect(queueRemove).toHaveCount(0);
      await input.setInputFiles(localFile);
      await expect(queueRemove).toBeVisible();
      expect(requests).toEqual(['GET', 'POST']);
      expect(await savedFiles()).toHaveLength(1);

      await page.reload();
      await files.click();
      await upload();
      await expect(savedRows).toHaveCount(2);
      expect(requests).toEqual(['GET', 'POST', 'GET', 'POST']);
      const persisted = await savedFiles();
      expect(new Set(persisted.map(({ id }: { id: string }) => id)).size).toBe(2);
      expect(persisted.map(({ fileName, size }: { fileName: string; size: number }) => ({ fileName, size })))
        .toEqual(Array(2).fill({ fileName: fixture.metadata.fileName, size: fixture.bytes.length }));
    });
}

const failureStages = ['presign', 'storage', 'confirmation'] as const;
for (const { role, email, stage } of managers.flatMap(([role, email]) =>
  failureStages.map(stage => ({ role, email, stage })))) {
  test(`FILE-003 ${role}-browser-retry-recovers-from-${stage}-failure-and-saves-once`, { tag: ['@B3', '@controlled'] },
    async ({ page, session, baseURL }, testInfo) => {
      const owner = await session(accounts.creator);
      const fixture = await issueDownload(owner, `Download retry at ${stage} for ${role}`);
      const { presign, confirmation } = await interceptLocalUpload(page, fixture.files, baseURL, stage);
      const pathMatches = (path: string) =>
        stage === 'presign' ? path === presign
          : stage === 'confirmation' ? path === confirmation
            : path.startsWith('/storage/');
      const localFile = await fixedFixtureFile(testInfo, fixture);
      await browserLogin(page, email);
      await page.goto('/app/products/edit/' + fixture.download.id);
      const files = page.getByRole('tab', { name: 'Files', exact: true });
      await files.click();
      const group = page.locator('#section-' + fixture.sectionId);
      const input = group.locator('input.uppy-Dashboard-input').first();
      const errors = group.locator('.content-group__error[role="alert"]');
      const first = page.waitForResponse(response => response.status() === 503 && pathMatches(new URL(response.url()).pathname));
      await input.setInputFiles(localFile);
      expect((await first).status()).toBe(503);
      await expect(errors).toBeVisible();
      await expect(group.locator('.file-row')).toHaveCount(0);
      const persisted = async () => {
        const response = await owner.get(fixture.productPath);
        expect(response.status()).toBe(200);
        return (await response.json()).details.sections.find((section: { id: string }) => section.id === fixture.sectionId).files;
      };
      expect(await persisted()).toEqual([]);
      await group.locator('button.uppy-Dashboard-Item-action--remove').click();
      const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === confirmation);
      await input.setInputFiles(localFile);
      const response = await confirmed;
      expect(response.status()).toBe(201);
      const { fileId } = await response.json();
      await expect(errors).toHaveCount(0);
      await expect(group.locator('.file-row')).toHaveCount(1);
      expect(await persisted()).toEqual([expect.objectContaining({
        id: fileId, fileName: fixture.metadata.fileName, size: fixture.bytes.length,
      })]);
      await page.reload();
      await files.click();
      await expect(group.locator('.file-row')).toHaveCount(1);
      await expect(group.getByText(fixture.metadata.fileName, { exact: true })).toBeVisible();
    });
}
