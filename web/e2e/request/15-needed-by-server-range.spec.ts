import { expect, test } from '../fixtures';
import { uniqueText } from '../helpers';
import { newVeteran } from '../people';
import { pacificToday, requestRows } from './request';

const RANGE = 'Choose a day from today to 14 days from now.';

// R22.2: the server checks the range on its own Pacific clock, whatever the form allowed. The
// browser's clock runs a day behind the server's, as for a form opened before Pacific midnight
// and sent after it, so the form offers and passes a day the server has already left behind.
test('a needed-by day the server has passed is refused with 422 and marked on the date field', async ({
  browser,
  request,
  allow,
}) => {
  allow.push(/status of 422/);
  const { page } = await newVeteran(browser, request, { name: 'Rory Q.' });
  // 30 hours is more than any Pacific day, daylight-saving ones included, so the browser's
  // today is always a day the server has left behind.
  const behind = new Date(Date.now() - 30 * 3_600_000);
  const browserToday = pacificToday(behind);
  expect(browserToday < pacificToday()).toBe(true);
  await page.clock.setSystemTime(behind);

  await page.goto('/request?category=PEER_SUPPORT');
  const form = page.getByRole('form', { name: 'Request form' });
  const date = form.getByLabel('Needed by (optional)');
  await expect(date).toHaveAttribute('min', browserToday);
  await date.fill(browserToday);
  await form.getByLabel('Short summary').fill(uniqueText('Someone to talk to'));
  const answer = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/api\/v0\/service-requests$/.test(r.url()),
  );
  await form.getByRole('button', { name: 'Send request' }).click();

  const refused = await answer;
  expect(refused.status()).toBe(422);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
    'NEEDED_BY_OUT_OF_RANGE',
  );
  await expect(form.getByText(RANGE)).toBeVisible();
  await expect(date).toHaveAttribute('aria-invalid', 'true');
  await expect(date).toBeFocused();
  await expect(page).toHaveURL(/\/request\?category=PEER_SUPPORT$/);
  await expect(await requestRows(page)).toHaveCount(0);
});
