/**
 * M4: the requester cancels while the helper has the case open. R19.1 (amends D-061, released in
 * SUAS-specs 0.12.0): the cancel ends the helper's request access, so the next command gets a 404
 * and the page shows the cancellation with the case wrap-up, and no request details or chat.
 */

import { expect, test } from '../fixtures';
import { cancelOwnRequest, progress, sendRequest, summaryValue, take } from '../serve/serve';
import { newHelper, newVeteran } from '../people';

test.describe.configure({ timeout: 180_000 });

test('a command on the case page after the Veteran cancelled gets 404 and shows the cancelled wrap-up', async ({
  browser,
  request,
  allow,
}) => {
  const { page: requester } = await newVeteran(browser, request, { name: 'Marcus T.' });
  const { id, summary } = await sendRequest(requester, request);
  // Expected: the helper's command and request read answer 404 on this case page only.
  allow.push(new RegExp(`/serve/requests/${id} :: Failed to load resource: .*status of 404`));
  const { page } = await newHelper(browser, request, { name: 'Dee R.' });
  await take(page, summary, id);
  await expect(page.getByRole('button', { name: "I've started helping" })).toBeVisible();

  // Allowed from ACCEPTED; the helper's open page does not poll.
  await cancelOwnRequest(requester, id);

  const answer = page.waitForResponse((r) => r.url().endsWith(`/${id}/commands/START`));
  await page.getByRole('button', { name: "I've started helping" }).click();
  expect((await answer).status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'This request was cancelled' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Wrap up this case' })).toBeVisible();
  await expect(progress(page)).toHaveCount(0);
  await expect(page.getByText(summary)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Open chat/ })).toHaveCount(0);

  // The board drops it from "You're helping" and does not count it as closed.
  await page.getByRole('link', { name: 'Back to Serve' }).click();
  await expect(page.getByRole('region', { name: "You're helping" })).not.toContainText(summary);
  await expect(summaryValue(page, "You're helping now")).toHaveText('0');
  await expect(summaryValue(page, 'Closed in the last 30 days')).toHaveText('0');
});
