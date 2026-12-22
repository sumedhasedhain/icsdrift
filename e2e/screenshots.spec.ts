import { test } from '@playwright/test';

const shot = (name: string) => ({ path: `docs/screenshots/${name}.png` });

test('screenshots', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto('/');
  await page.getByText('IANA 09:00').first().waitFor();
  await page.screenshot(shot('main'));

  await page.getByRole('button', { name: /Release call/ }).click();
  await page.locator('.finding summary').first().click();
  await page.screenshot(shot('utc-series'));

  await page.getByRole('button', { name: /Backup window/ }).click();
  await page.screenshot(shot('skipped-hour'));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /Transatlantic planning/ }).click();
  await page.locator('#controls').scrollIntoViewIfNeeded();
  await page.screenshot({ ...shot('mobile'), fullPage: true });
});
