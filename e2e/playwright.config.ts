import { defineConfig } from '@playwright/test';

const origin = process.env.QA_ORIGIN;
const output = process.env.QA_TEST_OUTPUT_DIRECTORY;
if (!origin || !/^https:\/\/127\.0\.0\.1:\d+$/.test(origin) || !output) {
  throw new Error('Start Playwright through npm run qa:local');
}

export default defineConfig({
  testDir: './specs',
  outputDir: output,
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 45_000,
  reporter: [['./reporter.ts']],
  projects: [
    { name: 'local', grepInvert: /@known-defect|@controlled|@provider/ },
    { name: 'provider-fixture', grep: /@provider/, grepInvert: /@known-defect|@controlled/ },
    { name: 'known-defects', grep: /@known-defect/ },
    { name: 'controlled', grep: /@controlled/, grepInvert: /@known-defect/ },
  ],
  use: {
    baseURL: origin,
    browserName: 'chromium',
    ignoreHTTPSErrors: true,
    actionTimeout: 8_000,
    navigationTimeout: 15_000,
    locale: 'en-GB',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
