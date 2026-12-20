import { expect, test } from '../fixtures';
import { runJobWorkerOnce, uniqueText } from '../helpers';
import { newHelper, newVeteran } from '../people';
import { addDays, idFromUrl, neededByDay, pacificToday } from '../request/request';
import { openList } from '../serve/serve';
import { closePeople } from '../support/support';
import { ageNeededBy, ageRequest } from './time';

test.afterEach(closePeople);

/** The requests one job-worker pass expired, read from its `request_expired` log lines. */
function expiredBy(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.includes('"msg":"request_expired"'))
    .map((line) => (JSON.parse(line) as { service_request_id: string }).service_request_id);
}

// R22.2 (d), SUAS-specs 0.15.0: a request expires at the later of the 72-hour TTL and the end of
// its needed-by day in Pacific time. t2 covers the plain TTL.
test('T8: a request needed 5 days out stays on the board past 72 hours and leaves once its day has ended', async ({
  browser,
  request,
}) => {
  const requester = await newVeteran(browser, request, {
    name: 'Marcus T.',
    county: 'Santa Clara',
  });
  const page = requester.page;
  const day = addDays(pacificToday(), 5);
  const summary = uniqueText('Someone to talk to');
  await page.goto('/request?category=PEER_SUPPORT');
  const form = page.getByRole('form', { name: 'Request form' });
  await form.getByLabel('Needed by (optional)').fill(day);
  await form.getByLabel('Short summary').fill(summary);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(page).toHaveURL(/\/requests\/[0-9a-f-]{36}$/);
  const requestId = idFromUrl(page);

  const { page: board } = await newHelper(browser, request, {
    name: 'Dee R.',
    county: 'Santa Clara',
  });
  const card = openList(board).getByRole('listitem').filter({ hasText: summary });
  await expect(card).toContainText(`Needed by ${neededByDay(day)}`);

  // Past the 72-hour TTL, but its day is five days off: the sweep leaves it open.
  await ageRequest(requestId, 73 * 60);
  expect(expiredBy(runJobWorkerOnce())).not.toContain(requestId);
  await board.reload();
  await expect(card).toBeVisible();

  // Its day is today, which has not ended yet in Pacific time: still open.
  await ageNeededBy(requestId, 5);
  expect(expiredBy(runJobWorkerOnce())).not.toContain(requestId);
  await board.reload();
  await expect(card).toBeVisible();

  // Its day was yesterday: the next sweep expires it and it leaves the board.
  await ageNeededBy(requestId, 1);
  expect(expiredBy(runJobWorkerOnce())).toContain(requestId);
  await board.reload();
  await expect(openList(board)).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('We could not confirm support yet.')).toBeVisible();
});
