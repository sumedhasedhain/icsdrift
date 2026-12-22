import { readFileSync } from 'node:fs';
import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const row = (page: Page, date: string) => page.getByRole('row').filter({ hasText: date });

const ics = (...event: string[]) =>
  Buffer.from(
    ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//t//EN', ...event, 'END:VCALENDAR', ''].join(
      '\r\n',
    ),
  );

const upload = (page: Page, name: string, buffer: Buffer) =>
  page.getByLabel('Open a file').setInputFiles({ name, mimeType: 'text/calendar', buffer });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Transatlantic planning' })).toBeVisible();
});

test('shows where the file and IANA disagree, in several zones', async ({ page }) => {
  await expect(page.getByRole('columnheader')).toHaveText([/Date/, /New York/, /Berlin/, /Tokyo/]);
  await expect(row(page, '2026-03-10')).toContainText('IANA 09:00');
  await expect(row(page, '2026-03-10')).toContainText('IANA 14:00');
  await expect(row(page, '2026-04-07')).not.toContainText('IANA');
  await expect(page.getByText('5 of 46 occurrences')).toBeVisible();
  await expect(page.getByText('IANA tzdata')).toBeVisible();
});

test('folds unchanged rows and unfolds them', async ({ page }) => {
  await expect(page.getByText('3 unchanged, 2026-02-10 to 2026-02-24')).toBeVisible();
  const before = await page.getByRole('row').count();
  await page.getByLabel('Fold unchanged rows').uncheck();
  await expect(page.getByText(/unchanged,/)).toHaveCount(0);
  await expect(page.getByRole('row')).toHaveCount(47);
  expect(before).toBeLessThan(47);
});

test('zones can be added, removed and refused; the start date applies', async ({ page }) => {
  await page.getByLabel('Add a zone').fill('Asia/Kathmandu');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('columnheader', { name: /Kathmandu/ })).toBeVisible();
  await expect(row(page, '2026-04-07')).toContainText('18:45');
  await page.getByRole('button', { name: 'Remove Europe/Berlin' }).click();
  await expect(page.getByRole('columnheader', { name: /Berlin/ })).toHaveCount(0);
  await page.getByLabel('Add a zone').fill('Nowhere/City');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('"Nowhere/City" is not an IANA time zone.');
  await page.getByLabel('From').fill('2026-12-01');
  await expect(page.getByRole('row')).toHaveCount(4);
  await page.getByLabel('From').fill('2030-01-01');
  await expect(page.getByText('No occurrences from this date on')).toBeVisible();
});

test('events are reachable by keyboard and explain their findings', async ({ page }) => {
  await page.getByRole('button', { name: /Backup window/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Backup window' })).toBeFocused();
  await expect(row(page, '2026-03-29')).toContainText('Skipped hour, written 02:30');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Move the event out of the hour')).toBeVisible();
});

test('opens a file, and shows calendar text as text', async ({ page }) => {
  const alerts: string[] = [];
  page.on('dialog', (d) => {
    alerts.push(d.message());
    void d.dismiss();
  });
  const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  await upload(
    page,
    'hostile.ics',
    ics(
      'BEGIN:VEVENT',
      'UID:1',
      'DTSTAMP:20260101T000000Z',
      `SUMMARY:${hostile}`,
      'DTSTART;VALUE=DATE:20260110',
      'END:VEVENT',
    ),
  );
  await expect(page.getByRole('heading', { level: 2, name: hostile })).toBeVisible();
  await expect(page.locator('main img, main script')).toHaveCount(0);
  await expect(page.getByLabel('File', { exact: true })).toHaveValue('1');
  expect(alerts).toEqual([]);
});

/** New York with the rules from before 2007: on 8 March 2026 the file has no DST yet. */
const nightShift = () => {
  const block = (name: string, start: string, rule: string, from: string, to: string) => [
    `BEGIN:${name}`,
    `DTSTART:${start}`,
    `RRULE:FREQ=YEARLY;${rule}`,
    `TZOFFSETFROM:${from}`,
    `TZOFFSETTO:${to}`,
    `END:${name}`,
  ];
  return ics(
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    ...block('STANDARD', '19671029T020000', 'BYMONTH=10;BYDAY=-1SU', '-0400', '-0500'),
    ...block('DAYLIGHT', '19870405T020000', 'BYMONTH=4;BYDAY=1SU', '-0500', '-0400'),
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:1',
    'DTSTAMP:20260101T000000Z',
    'SUMMARY:Night shift',
    'DTSTART;TZID=America/New_York:20260307T220000',
    'DTEND;TZID=America/New_York:20260308T060000',
    'END:VEVENT',
  );
};

test('shows an end that IANA puts at another time', async ({ page }) => {
  await upload(page, 'night.ics', nightShift());
  await expect(page.getByText('disagrees with IANA about the end of the event')).toBeVisible();
  await expect(row(page, '2026-03-07')).toContainText('IANA ends 06:00 on 03-08');
});

for (const font of ['', 'Verdana, "DejaVu Sans", sans-serif'])
  for (const width of [1280, 390])
    test(`labels stay in their column at ${width} px${font && ' in a wide font'}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const check = async () => {
        if (font) await page.evaluate((f) => (document.documentElement.style.fontFamily = f), font);
        const outside = await page.evaluate(() =>
          [...document.querySelectorAll('.reading')].flatMap((label) => {
            const [a, b] = [label, label.closest('td')!].map((e) => e.getBoundingClientRect());
            const fits =
              a!.left >= b!.left - 1 &&
              a!.right <= b!.right + 1 &&
              a!.top >= b!.top - 1 &&
              a!.bottom <= b!.bottom + 1;
            return fits ? [] : [label.textContent];
          }),
        );
        expect(outside).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      };
      await check();
      for (const name of ['Release call', 'Backup window']) {
        await page.getByRole('button', { name }).click();
        await expect(page.getByRole('heading', { name })).toBeVisible();
        await check();
      }
      await upload(page, 'night.ics', nightShift());
      await expect(page.getByRole('heading', { name: 'Night shift' })).toBeVisible();
      await check();
    });

test('a file that cannot be opened leaves the event on screen as it was', async ({ page }) => {
  await page.getByRole('button', { name: /Release call/ }).click();
  await expect(page.getByRole('heading', { name: 'Release call' })).toBeVisible();
  await upload(page, 'large.ics', Buffer.alloc(5 * 1024 * 1024 + 1, 65));
  await expect(page.getByRole('alert')).toContainText('larger than 5 MB');
  await page.getByLabel('Fold unchanged rows').uncheck();
  await expect(page.getByRole('heading', { name: 'Release call' })).toBeVisible();
});

test('empty and broken files are explained', async ({ page }) => {
  await upload(page, 'empty.ics', ics());
  await expect(page.getByText('This file has no events to show')).toBeVisible();
  await upload(page, 'broken.ics', Buffer.from('hello'));
  await expect(page.getByText('does not begin with a property name')).toBeVisible();
  await upload(page, 'large.ics', Buffer.alloc(5 * 1024 * 1024 + 1, 65));
  await expect(page.getByRole('alert')).toContainText('larger than 5 MB');
});

test('says so when the server is gone', async ({ page }) => {
  await page.route('**/api/analysis**', (route) => route.abort());
  await page.getByLabel('From').fill('2026-05-01');
  await expect(page.getByRole('alert')).toContainText('server does not answer');
});

test('a long series can be paged', async ({ page }) => {
  await upload(
    page,
    'daily.ics',
    ics(
      'BEGIN:VEVENT',
      'UID:1',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260110T090000Z',
      'RRULE:FREQ=DAILY',
      'END:VEVENT',
    ),
  );
  await page.getByLabel('Fold unchanged rows').uncheck();
  await expect(page.getByRole('row')).toHaveCount(101);
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByRole('row')).toHaveCount(401);
  await expect(page.getByText('The series goes on after')).toBeVisible();
});

for (const width of [1280, 390])
  test(`accessible and without sideways scrolling at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    for (const name of [/Transatlantic/, /Backup/, /Team breakfast/]) {
      await page.getByRole('button', { name }).click();
      await expect(page.getByRole('heading', { name })).toBeVisible();
      await page.locator('.finding summary').first().click();
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual(
        [],
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
  });

test('makes no request to another host', async ({ page }) => {
  const hosts = new Set<string>();
  page.on('request', (r) => hosts.add(new URL(r.url()).host));
  await page.reload();
  await expect(page.getByText('5 of 46 occurrences')).toBeVisible();
  hosts.delete('');
  expect([...hosts]).toEqual(['127.0.0.1:4204']);
  expect(readFileSync('public/index.html', 'utf8')).not.toContain('https://');
});
