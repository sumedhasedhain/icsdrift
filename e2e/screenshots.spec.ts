import { test } from '@playwright/test';

const shot = (name: string) => ({ path: `docs/screenshots/${name}.png` });

test('screenshots', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto('/');
  await page.getByText('IANA 09:00').first().waitFor();
  await page.screenshot(shot('main'));

  await page.getByRole('button', { name: /Release call/ }).click();
  await page.getByRole('heading', { name: 'Release call' }).waitFor();
  await page.locator('.finding summary').first().click();
  await page.screenshot(shot('utc-series'));

  await page.getByRole('button', { name: /Backup window/ }).click();
  await page.getByRole('heading', { name: 'Backup window' }).waitFor();
  await page.screenshot(shot('skipped-hour'));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /Transatlantic planning/ }).click();
  await page.getByRole('heading', { name: 'Transatlantic planning' }).waitFor();
  await page.locator('#controls').scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.screenshot({ ...shot('mobile'), fullPage: true });
});
