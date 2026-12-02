import { chromium, expect, type Page, type TestInfo, type Worker } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface ChromeZoomApi {
  tabs: {
    query(options: { active: boolean }): Promise<{ id?: number }[]>;
    setZoom(id: number, factor: number): Promise<void>;
    getZoom(id: number): Promise<number>;
  };
}

export async function withNativeBrowser(baseURL: string, testInfo: TestInfo, verify: (page: Page, worker: Worker) => Promise<void>, options: { sitePopups?: boolean } = {}) {
  if (!/^https:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw new Error('Native browser controls require the disposable local stack');
  const extension = testInfo.outputPath('browser-extension');
  await mkdir(extension, { recursive: true });
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Regression browser controls',
    permissions: options.sitePopups ? ['contentSettings'] : [],
    version: '1.0.0',
    background: { service_worker: 'zoom.js' },
  }));
  await writeFile(join(extension, 'zoom.js'), 'chrome.runtime.onInstalled.addListener(() => {});\n');

  const context = await chromium.launchPersistentContext(testInfo.outputPath('browser-profile'), {
    channel: 'chromium',
    headless: true,
    baseURL,
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-GB',
    timezoneId: 'UTC',
    ignoreDefaultArgs: options.sitePopups ? ['--disable-popup-blocking'] : undefined,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = context.pages()[0] ?? await context.newPage();
    await verify(page, worker);
  } finally {
    await context.close();
  }
}

export async function withNativeZoom(baseURL: string, testInfo: TestInfo, verify: (page: Page) => Promise<void>) {
  await withNativeBrowser(baseURL, testInfo, async (page, worker) => {
    await page.goto('/');
    const before = await page.evaluate(() => ({ width: innerWidth, pixelRatio: devicePixelRatio }));
    expect(before).toEqual({ width: 1440, pixelRatio: 1 });

    const zoom = await worker.evaluate(async () => {
      const { tabs } = (globalThis as unknown as { chrome: ChromeZoomApi }).chrome;
      const [active] = await tabs.query({ active: true });
      if (active?.id === undefined) throw new Error('The isolated browser has no active tab');
      await tabs.setZoom(active.id, 2);
      return tabs.getZoom(active.id);
    });
    expect(zoom).toBe(2);
    const geometry = () => page.evaluate(() => ({
      width: innerWidth, pixelRatio: devicePixelRatio, pinch: visualViewport?.scale,
    }));
    await expect.poll(geometry).toEqual({ width: 720, pixelRatio: 2, pinch: 1 });
    await verify(page);
    await expect.poll(geometry).toEqual({ width: 720, pixelRatio: 2, pinch: 1 });
  });
}
