import { BOARD_REFRESH_MS } from '../../src/app/poll-intervals';
import { expect, test } from '../fixtures';
import { uniqueText } from '../helpers';
import { newHelper, newVeteran } from '../people';
import { openList } from '../serve/serve';
import { closePeople } from '../support/support';
import { addDays, neededByDay, pacificToday, sentFact } from './request';

test.afterEach(closePeople);

// R22.2 and R22.5 (SUAS-specs 0.15.0): a Pacific day from today to 14 days on, plus a time of
// day; the requester and the helpers in the county see it, and an edit can take it away.
test('a needed-by day set on the plain form reaches the board, and clearing it in an edit removes it from both', async ({
  browser,
  request,
}) => {
  const { page } = await newVeteran(browser, request, { name: 'Marcus T.' });
  await page.goto('/request?category=PEER_SUPPORT');
  const form = page.getByRole('form', { name: 'Request form' });
  const date = form.getByLabel('Needed by (optional)');
  const part = form.getByLabel('Time of day');

  // The browser offers only today to 14 days on, and asks for a time of day once a date is set.
  const today = pacificToday();
  await expect(date).toHaveAttribute('min', today);
  await expect(date).toHaveAttribute('max', addDays(today, 14));
  await expect(part).toHaveCount(0);
  const day = addDays(today, 3);
  await date.fill(day);
  await expect(part).toHaveValue('ANY_TIME');
  await part.selectOption({ label: 'Morning' });

  const summary = uniqueText('Someone to talk to');
  await form.getByLabel('Short summary').fill(summary);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(page).toHaveURL(/\/requests\/[0-9a-f-]{36}$/);
  const shown = `${neededByDay(day)}, morning`;
  await expect(sentFact(page, 'Needed by')).toHaveText(shown);

  // A helper in the same county reads it on the open card.
  const { page: board } = await newHelper(browser, request, { name: 'Dee R.' });
  const card = openList(board).getByRole('listitem').filter({ hasText: summary });
  await expect(card).toContainText(`Needed by ${shown}`);

  // The requester clears the date: the time of day goes with it, and the saved request has none.
  const sent = page.getByRole('region', { name: 'What you sent' });
  await sent.getByRole('button', { name: 'Edit request' }).click();
  const edit = sent.getByRole('form', { name: 'Edit request' });
  await expect(edit.getByLabel('Needed by (optional)')).toHaveValue(day);
  await expect(edit.getByLabel('Time of day')).toHaveValue('MORNING');
  await edit.getByLabel('Needed by (optional)').fill('');
  await expect(edit.getByLabel('Time of day')).toHaveCount(0);
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toHaveCount(0);
  await expect(sent).toContainText(summary);
  await expect(sent.getByText('Needed by', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(sent).toContainText(summary);
  await expect(sent.getByText('Needed by', { exact: true })).toHaveCount(0);

  // The open board, never reloaded, drops the line at its next refresh. A real wait, not the
  // paused clock of t2: the step-by-step fake clock timed out on a heavily loaded machine.
  await expect(card).not.toContainText('Needed by', { timeout: BOARD_REFRESH_MS + 15_000 });
  await expect(card).toContainText(summary);
});
