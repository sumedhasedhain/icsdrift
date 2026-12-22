import { defineConfig } from '@playwright/test';

const channel = process.env.CI ? undefined : 'chrome';

export default defineConfig({
  testDir: 'e2e',
  testIgnore: 'screenshots.spec.ts',
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4204',
    timezoneId: 'Asia/Tokyo',
    ...(channel && { channel }),
  },
  webServer: {
    command: 'node src/cli.ts serve --port 4204 --as-of 2026-01-01',
    url: 'http://127.0.0.1:4204/',
    reuseExistingServer: false,
  },
});
