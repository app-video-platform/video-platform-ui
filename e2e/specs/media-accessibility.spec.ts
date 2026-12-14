import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { accounts, browserLogin, csrfHeaders, expect, openProductFromSearch, publish, readyCourse, test } from '../fixtures';
import { thumbnailBytes, uploadThumbnail } from '../storage';
import { withNativeZoom } from '../native-zoom';

for (const [role, email] of [
  ['guest', undefined], ['user', accounts.buyer], ['creator', accounts.creatorTwo], ['admin', accounts.admin],
] as const) {
  for (const nativeZoom of [false, true]) {
    const checkpoint = nativeZoom ? 'public-media-keyboard-at-native-200-percent-zoom' : 'public-media-has-image-alternatives-and-named-native-controls';
    test(`UX-018 ${role}-${checkpoint}`, { tag: '@B8' }, async ({ page, session, baseURL }, testInfo) => {
      const owner = await session(accounts.creator);
      const title = 'Media alternatives ' + role + (nativeZoom ? ' at native zoom' : '');
      const { id } = await readyCourse(owner, title, '25.50');
      await uploadThumbnail(owner, id);
      const media = '/api/products/' + id + '/media/';
      const headers = await csrfHeaders(owner);
      for (const [path, mime, data] of [
        ['gallery', 'image/png', thumbnailBytes],
        ['promo-video', 'video/webm', await readFile('e2e/assets/synthetic-promo-video.webm')],
      ] as const) {
        expect((await owner.post(media + path, { headers: { ...headers, 'Content-Type': mime }, data })).status()).toBe(200);
      }
      await publish(owner, id);
      const verify = (target: Page) => verifyMedia(target, title, email, nativeZoom);
      if (nativeZoom) await withNativeZoom(baseURL!, testInfo, verify);
      else await verify(page);
    });
  }
}

async function verifyMedia(page: Page, title: string, email: string | undefined, nativeZoom: boolean) {
  if (email) await browserLogin(page, email);

  await openProductFromSearch(page, title, !email, nativeZoom);
  const hero = page.locator('.product-landing__hero').getByRole('img', { name: title + ' thumbnail', exact: true });
  const preview = page.getByRole('region', { name: 'Product preview' });
  const gallery = preview.getByRole('img', { name: title + ' gallery image 1', exact: true });
  for (const image of [hero, gallery]) {
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }

  const video = preview.locator('video[controls]');
  await expect(video).toBeVisible();
  await expect(video).toHaveAccessibleName(title + ' promo video');
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await video.focus();
  await expect(video).toBeFocused();
  // Chromium retargets focus from its internal media controls to the video.
  for (let tabs = 0; tabs < 12 && await video.evaluate(element => document.activeElement === element); tabs++) {
    await page.keyboard.press('Tab');
  }
  await expect(video).not.toBeFocused();
  for (let tabs = 0; tabs < 12 && !await video.evaluate(element => document.activeElement === element); tabs++) {
    await page.keyboard.press('Shift+Tab');
  }
  await expect(video).toBeFocused();
}
