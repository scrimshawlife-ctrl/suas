import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { ReportDialog, REPORT_NOTICE } from './ReportDialog';

/** R22.13: the report screen, its body, the also-block default and the daily limit. */
const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const REQ = '33333333-3333-4333-8333-333333333333';
const MSG = '00000000-0000-4000-8000-000000000004';

function renderReport(message?: { chat_message_id: string; body: string }) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReportDialog serviceRequestId={REQ} message={message} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose, dialog: screen.getByRole('dialog') };
}

async function fillAndSend(reason = 'Harassment', note = '  Kept messaging after I said stop.  ') {
  await userEvent.selectOptions(screen.getByLabelText('Reason'), reason);
  await userEvent.type(screen.getByLabelText('What happened?'), note);
  await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
}

beforeEach(() => {
  client.POST.mockReset();
  client.POST.mockResolvedValue({ data: { report_id: 'r1' } });
});

describe('ReportDialog', () => {
  it('shows the crisis strip unchanged and the no-review-team notice above the form', () => {
    const { dialog } = renderReport();
    expect(within(dialog).getByRole('complementary', { name: 'Crisis support' })).toBeVisible();
    expect(dialog).toHaveTextContent(REPORT_NOTICE);
    expect(REPORT_NOTICE).toBe(
      'SUAS has no review team during early access. The people who run the service read reports and may suspend an account. If you are in danger, use the crisis options above.',
    );
    expect(screen.getByRole('checkbox', { name: 'Also block this person' })).toBeChecked();
  });

  it('sends the reason, the trimmed note and also_block true, with no message id, and a key', async () => {
    renderReport();
    await fillAndSend();
    expect(client.POST).toHaveBeenCalledTimes(1);
    const [path, init] = client.POST.mock.calls[0] as [string, { body: unknown; headers: object }];
    expect(path).toBe('/api/v0/reports');
    expect(init.body).toEqual({
      service_request_id: REQ,
      reason: 'HARASSMENT',
      note: 'Kept messaging after I said stop.',
      also_block: true,
    });
    expect(init.headers).toHaveProperty('Idempotency-Key');
    expect(await screen.findByText('Report sent.')).toBeVisible();
    expect(screen.getByText("You won't see each other's requests or messages.")).toBeVisible();
  });

  it('includes the message it was opened from, and says so', async () => {
    const { dialog } = renderReport({ chat_message_id: MSG, body: 'Send me money first.' });
    expect(dialog).toHaveTextContent('This message will be included.');
    expect(dialog).toHaveTextContent('Send me money first.');
    await fillAndSend('Scam or money', 'Asked for cash.');
    const [, init] = client.POST.mock.calls[0] as [string, { body: unknown }];
    expect(init.body).toEqual({
      service_request_id: REQ,
      reason: 'SCAM_OR_MONEY',
      note: 'Asked for cash.',
      chat_message_id: MSG,
      also_block: true,
    });
  });

  it('sends also_block false when unticked, and then says nothing about blocking', async () => {
    renderReport();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Also block this person' }));
    await fillAndSend('Something else');
    const [, init] = client.POST.mock.calls[0] as [string, { body: { also_block: boolean } }];
    expect(init.body.also_block).toBe(false);
    expect(await screen.findByText('Report sent.')).toBeVisible();
    expect(screen.queryByText("You won't see each other's requests or messages.")).toBeNull();
  });

  it('sends nothing without a reason or a note', async () => {
    renderReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(client.POST).not.toHaveBeenCalled();
    expect(screen.getByText('Choose a reason.')).toBeVisible();
    expect(screen.getByText('Say what happened.')).toBeVisible();
  });

  it('counts the note against its 500 character limit', async () => {
    renderReport();
    await userEvent.type(screen.getByLabelText('What happened?'), 'Hello');
    expect(screen.getByText('5 of 500 characters')).toBeVisible();
    expect(screen.getByLabelText('What happened?')).toHaveAttribute('maxLength', '500');
  });

  it('says the daily limit was reached on a 429', async () => {
    client.POST.mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'Too many.'));
    renderReport();
    await fillAndSend();
    expect(
      await screen.findByText(
        'You have sent the most reports allowed today. If you are in danger, use the crisis options.',
      ),
    ).toBeVisible();
    expect(screen.queryByText('Report sent.')).toBeNull();
  });
});
