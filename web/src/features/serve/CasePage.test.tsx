import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { infiniteServiceRequestsKey } from '../../api/service-requests';
import { tokenStore } from '../../api/token-store';
import { REQUEST_POLL_MS } from '../../app/poll-intervals';
import { AWAITING_APPROVAL_MESSAGE } from './case-logic';
import CasePage from './CasePage';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const SECRETS = ['1200 Example Ave, San Jose', 'Thursday, pick up at 9:30 AM', 'Marcus T.'];

const detail = (status = 'ACCEPTED') => ({
  service_request_id: 'r1',
  case_id: 'c1',
  category: 'FOOD',
  status,
  summary: 'Groceries for two days',
  timing: 'Thursday, pick up at 9:30 AM',
  meeting_place: '1200 Example Ave, San Jose',
  destination: null as string | null,
  created_at: '2026-11-04T12:00:00Z',
  accepted_at: null as string | null,
  widened: false,
  county: 'SANTA_CLARA',
  counterpart_display_name: 'Marcus T.',
  helper_approved: true,
});

type Reply = { data: unknown } | Error;
let replies: {
  detail: Reply;
  attempts: Reply;
  supportCase: Reply;
  caseRequests: Reply;
  mine: Reply;
};

function reply(value: Reply) {
  return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
}

function renderCase(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/serve/requests/r1']}>
        <Routes>
          <Route path="/serve/requests/:id" element={<CasePage />} />
          <Route path="/serve" element={<p>serve board</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const keyOf = (call: number) =>
  (client.POST.mock.calls[call]?.[1] as { headers: Record<string, string> }).headers[
    'Idempotency-Key'
  ];

beforeEach(() => {
  tokenStore.setToken('tok');
  client.GET.mockReset();
  client.POST.mockReset();
  replies = {
    detail: { data: detail() },
    attempts: { data: { contact_attempts: [] } },
    supportCase: { data: { case_id: 'c1', status: 'ASSIGNED', priority_signal_level: null } },
    caseRequests: { data: { service_requests: [] } },
    mine: { data: { service_requests: [], next_cursor: null } },
  };
  client.GET.mockImplementation((path: string) => {
    if (path === '/api/v0/service-requests/{id}') return reply(replies.detail);
    if (path === '/api/v0/cases/{caseId}/contact-attempts') return reply(replies.attempts);
    if (path === '/api/v0/cases/{id}') return reply(replies.supportCase);
    if (path === '/api/v0/service-requests') return reply(replies.mine);
    return reply(replies.caseRequests);
  });
});

describe('Case page access', () => {
  async function notFoundText(): Promise<string> {
    const view = renderCase();
    await screen.findByRole('heading', { name: "We couldn't find that request." });
    for (const secret of SECRETS) expect(view.container).not.toHaveTextContent(secret);
    return view.container.textContent ?? '';
  }

  it('shows the same not-found page, with no request details, to a non-accepter (404)', async () => {
    replies.detail = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    expect(await notFoundText()).toContain("We couldn't find that request.");
  });

  it('shows the same copy to the requester, whose contact log answers 403', async () => {
    replies.attempts = new ApiError(403, 'FORBIDDEN', 'Reserved for the accepter.');
    const forbidden = await notFoundText();
    document.body.innerHTML = '';
    replies.detail = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    replies.attempts = { data: { contact_attempts: [] } };
    expect(await notFoundText()).toBe(forbidden);
  });
});

describe('Case lists after server paging (A2-24)', () => {
  it('asks for 50 contact attempts and 50 case requests, as many as it showed before', async () => {
    renderCase();
    await screen.findByRole('heading', { name: 'Service requests' });
    for (const path of [
      '/api/v0/cases/{caseId}/contact-attempts',
      '/api/v0/cases/{caseId}/service-requests',
    ]) {
      await waitFor(() =>
        expect(client.GET).toHaveBeenCalledWith(path, {
          params: { path: { caseId: 'c1' }, query: { limit: 50 } },
        }),
      );
    }
  });
});

describe('Contact attempt saving', () => {
  it('posts "Waiting to hear" to log-contact-attempt and a settled outcome to complete-contact', async () => {
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    await screen.findByRole('button', { name: 'Save contact attempt' });
    await userEvent.click(screen.getByText('Waiting to hear'));
    await userEvent.click(screen.getByRole('button', { name: 'Save contact attempt' }));
    await screen.findByText('Saved.');
    expect(client.POST).toHaveBeenLastCalledWith(
      '/api/v0/cases/{caseId}/commands/log-contact-attempt',
      expect.objectContaining({ body: { channel: 'PHONE', outcome: 'PENDING' } }),
    );

    await userEvent.click(screen.getByText('Reached them'));
    await userEvent.click(screen.getByRole('button', { name: 'Save contact attempt' }));
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(2));
    expect(client.POST).toHaveBeenLastCalledWith(
      '/api/v0/cases/{caseId}/commands/complete-contact',
      expect.objectContaining({ body: { channel: 'PHONE', outcome: 'REACHED' } }),
    );
  });

  it('clears "Saved." when the helper picks a different channel or outcome', async () => {
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Save contact attempt' }));
    await screen.findByText('Saved.');
    await userEvent.click(screen.getByText('Waiting to hear'));
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
  });

  it('reuses the Idempotency-Key on retry and uses a new one after success', async () => {
    client.POST.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'x')).mockResolvedValue({
      data: {},
    });
    renderCase();
    const save = await screen.findByRole('button', { name: 'Save contact attempt' });
    await userEvent.click(save);
    await screen.findByText("That didn't save. Try again.");
    await userEvent.click(screen.getByRole('button', { name: 'Save contact attempt' }));
    await screen.findByText('Saved.');
    await userEvent.click(screen.getByRole('button', { name: 'Save contact attempt' }));
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(3));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(0));
  });
});

describe('History', () => {
  it('lists "You accepted" by time between the opened and contact rows, and not before accept', async () => {
    replies.detail = { data: { ...detail(), accepted_at: '2026-11-04T12:16:00Z' } };
    replies.attempts = {
      data: {
        contact_attempts: [
          {
            contact_attempt_id: 'a1',
            case_id: 'c1',
            logged_by_user_id: 'u1',
            channel: 'PHONE',
            outcome: 'REACHED',
            attempted_at: '2026-11-04T12:30:00Z',
          },
        ],
      },
    };
    const view = renderCase();
    const history = await screen.findByRole('region', { name: 'History' });
    await within(history).findByText('You accepted');
    const rows = within(history).getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('span.font-bold')?.textContent)).toEqual([
      'Request opened',
      'You accepted',
      'Phone call, reached Marcus',
    ]);
    view.unmount();

    replies.detail = { data: detail() };
    renderCase();
    const before = await screen.findByRole('region', { name: 'History' });
    await within(before).findByText('Request opened');
    expect(before).not.toHaveTextContent('You accepted');
  });
});

describe('Release', () => {
  it('is offered on an accepted request and opens the reason dialog', async () => {
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Release this request' }));
    expect(screen.getByRole('dialog', { name: 'Release this request?' })).toBeInTheDocument();
  });

  it('is offered on an in-progress request too (R22.10)', async () => {
    replies.detail = { data: detail('IN_PROGRESS') };
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Release this request' }));
    expect(screen.getByRole('dialog', { name: 'Release this request?' })).toBeInTheDocument();
  });

  it.each(['SUBMITTED', 'ASSIGNED', 'FULFILLED', 'EXPIRED'])(
    'is not offered while the status is %s',
    async (status) => {
      replies.detail = { data: detail(status) };
      renderCase();
      await screen.findByRole('region', { name: 'Progress' });
      expect(screen.queryByRole('button', { name: 'Release this request' })).toBeNull();
    },
  );

  it('goes to Serve after a release without re-reading the request it no longer holds', async () => {
    const detailReads = () =>
      client.GET.mock.calls.filter(([path]) => path === '/api/v0/service-requests/{id}').length;
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Release this request' }));
    const dialog = screen.getByRole('dialog', { name: 'Release this request?' });
    await userEvent.type(within(dialog).getByLabelText(/Why are you releasing it/), 'Car broke.');
    const before = detailReads();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm release' }));
    expect(await screen.findByText('serve board')).toBeInTheDocument();
    // The helper no longer holds it, so a re-read would be a 404 in the console.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(detailReads()).toBe(before);
  });

  // The flushSync navigation runs only on success: a failed release must leave the case as it was.
  it.each([
    ['a 5xx', new ApiError(503, 'UNAVAILABLE', 'x')],
    ['a dropped connection', new TypeError('Failed to fetch')],
  ])('stays on the case page with the error after %s, for a retry', async (_name, failure) => {
    client.POST.mockRejectedValue(failure);
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Release this request' }));
    const dialog = screen.getByRole('dialog', { name: 'Release this request?' });
    await userEvent.type(within(dialog).getByLabelText(/Why are you releasing it/), 'Car broke.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm release' }));
    expect(await within(dialog).findByText('That did not go through. Try again.')).toBeVisible();
    expect(screen.queryByText('serve board')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Confirm release' })).toBeEnabled();
  });

  it('is not offered to a non-accepter, who gets the not-found page', async () => {
    replies.detail = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    renderCase();
    await screen.findByRole('heading', { name: "We couldn't find that request." });
    expect(screen.queryByRole('button', { name: 'Release this request' })).toBeNull();
  });
});

describe('Outcome check (R22.10)', () => {
  const NO_WORDS =
    'They said they did not get the help yet. You can keep helping, mark it done again, or release it.';
  const answered = (status: string, answer: string, thanks: string | null) => ({
    data: {
      ...detail(status),
      outcome: { answer, thanks, answered_at: '2026-12-19T12:00:00Z' },
    },
  });

  it('shows the helper a Partly with the thank-you in a quiet card', async () => {
    replies.detail = answered('CONFIRMED', 'PARTLY', 'Thank you for the ride, Dee.');
    renderCase();
    const card = await screen.findByRole('region', { name: 'They said: Partly' });
    expect(card).toHaveTextContent('Thank you for the ride, Dee.');
  });

  it('shows a Yes without a thank-you as the answer alone', async () => {
    replies.detail = answered('CLOSED', 'YES', null);
    renderCase();
    const card = await screen.findByRole('region', { name: 'They said: Yes' });
    expect(card.querySelectorAll('p')).toHaveLength(0);
  });

  it('after a No, says so and offers Mark as done and Release', async () => {
    replies.detail = answered('IN_PROGRESS', 'NO', null);
    renderCase();
    const progress = await screen.findByRole('region', { name: 'Progress' });
    expect(within(progress).getByText(NO_WORDS)).toBeInTheDocument();
    expect(within(progress).getByRole('button', { name: 'Mark as done' })).toBeInTheDocument();
    expect(
      within(progress).getByRole('button', { name: 'Release this request' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^They said:/ })).toBeNull();
  });

  it('drops the No once the helper marks it done again', async () => {
    replies.detail = answered('FULFILLED', 'NO', null);
    renderCase();
    await screen.findByRole('region', { name: 'Progress' });
    expect(screen.queryByText(NO_WORDS)).toBeNull();
  });
});

describe('Progress step', () => {
  it.each([
    ['ACCEPTED', "I've started helping", 'START'],
    ['IN_PROGRESS', 'Mark as done', 'FULFILL'],
    ['CONFIRMED', 'Close this request', 'CLOSE'],
  ])('%s: "%s" is disabled while it is saving and runs once', async (status, label, command) => {
    replies.detail = { data: detail(status) };
    client.POST.mockReturnValue(new Promise(() => undefined));
    renderCase();
    await userEvent.dblClick(await screen.findByRole('button', { name: label }));
    expect(client.POST).toHaveBeenCalledTimes(1);
    expect(client.POST).toHaveBeenCalledWith(
      '/api/v0/service-requests/{id}/commands/{command}',
      expect.objectContaining({ params: { path: { id: 'r1', command } } }),
    );
    const saving = screen.getByRole('button', { name: 'Saving…' });
    expect(saving).toHaveAttribute('aria-disabled', 'true');
  });

  it('sends a step and a contact attempt once each on a same-tick double click', async () => {
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    const step = await screen.findByRole('button', { name: "I've started helping" });
    fireEvent.click(step);
    fireEvent.click(step);
    const save = screen.getByRole('button', { name: 'Save contact attempt' });
    fireEvent.click(save);
    fireEvent.click(save);
    await screen.findByText('Saved.');
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('That did not go through. Try again.')).toBeNull();
    expect(screen.queryByText("That didn't save. Try again.")).toBeNull();
  });

  it('waits for the requester to approve: no start, and says why', async () => {
    replies.detail = {
      data: {
        ...detail(),
        helper_approved: false,
        meeting_place: null,
        counterpart_display_name: null,
      },
    };
    renderCase();
    expect(
      await screen.findByText(
        "Waiting for the Veteran to approve you. You'll see where to meet once they do.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "I've started helping" })).toBeNull();
    expect(screen.getByRole('button', { name: 'Release this request' })).toBeInTheDocument();
    expect(screen.queryByText('Where to meet')).toBeNull();
    // No chat until approval (R19.3, answer 3b).
    expect(screen.queryByRole('link', { name: /Open chat/ })).toBeNull();
  });

  it('leaves the waiting state on the next poll once the Veteran approves', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      replies.detail = {
        data: {
          ...detail(),
          helper_approved: false,
          meeting_place: null,
          accepted_at: new Date().toISOString(),
        },
      };
      renderCase();
      await screen.findByText(AWAITING_APPROVAL_MESSAGE);

      // The app does not refetch on focus, so only the poll can bring the approval in.
      replies.detail = { data: detail() };
      await act(() => vi.advanceTimersByTimeAsync(REQUEST_POLL_MS));
      expect(await screen.findByRole('button', { name: "I've started helping" })).toBeVisible();
      expect(screen.getByRole('link', { name: /Open chat/ })).toBeInTheDocument();
      expect(screen.queryByText(AWAITING_APPROVAL_MESSAGE)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // A decline or the 24-hour release ends the helper's access; the last good answer still says
  // "waiting", so the poll must stop on the error rather than read that 404 every 15 seconds.
  it('stops polling once a decline turns the request into not found', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      replies.detail = {
        data: {
          ...detail(),
          helper_approved: false,
          meeting_place: null,
          accepted_at: new Date().toISOString(),
        },
      };
      renderCase();
      await screen.findByText(AWAITING_APPROVAL_MESSAGE);

      replies.detail = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
      await act(() => vi.advanceTimersByTimeAsync(REQUEST_POLL_MS));
      await screen.findByRole('heading', { name: "We couldn't find that request." });
      const detailReads = () =>
        client.GET.mock.calls.filter(([path]) => path === '/api/v0/service-requests/{id}').length;
      const afterDecline = detailReads();
      await act(() => vi.advanceTimersByTimeAsync(REQUEST_POLL_MS * 3));
      expect(detailReads()).toBe(afterDecline);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no step before the request is accepted', async () => {
    replies.detail = { data: detail('SUBMITTED') };
    renderCase();
    await screen.findByText('Taken, not started', { selector: 'span' });
    expect(screen.queryByRole('button', { name: /started helping|Mark as done/ })).toBeNull();
  });

  it('closes a confirmed request and then shows it as Closed, with no further step', async () => {
    replies.detail = { data: detail('CONFIRMED') };
    client.POST.mockImplementation(() => {
      replies.detail = { data: detail('CLOSED') };
      return Promise.resolve({ data: {} });
    });
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Close this request' }));
    const progress = screen.getByRole('region', { name: 'Progress' });
    await waitFor(() => expect(within(progress).getByRole('status')).toHaveTextContent('Closed'));
    expect(within(progress).queryByRole('button')).toBeNull();
  });

  it('says it is waiting for the requester once it is marked as done', async () => {
    replies.detail = { data: detail('FULFILLED') };
    renderCase();
    expect(
      await screen.findByText('Waiting for Marcus T. to say whether they got the help.'),
    ).toBeInTheDocument();
  });
});

describe('Going to row', () => {
  it('shows the destination after "Where to meet" when one is set', async () => {
    replies.detail = { data: { ...detail(), category: 'TRANSPORTATION', destination: 'Clinic' } };
    renderCase();
    const row = await screen.findByText('Going to');
    expect(row.nextElementSibling).toHaveTextContent('Clinic');
    const labels = screen.getAllByRole('term').map((term) => term.textContent);
    expect(labels.indexOf('Going to')).toBe(labels.indexOf('Where to meet') + 1);
  });

  it('has no row when there is no destination', async () => {
    renderCase();
    await screen.findByText('Where to meet');
    expect(screen.queryByText('Going to')).not.toBeInTheDocument();
  });
});

describe('Wrap up', () => {
  const caseRequests = (...statuses: string[]) => ({
    data: {
      service_requests: statuses.map((status, n) => ({
        service_request_id: `r${String(n + 1)}`,
        category: 'FOOD',
        status,
      })),
      next_cursor: null,
    },
  });
  const supportCase = (status: string) => ({
    data: { case_id: 'c1', status, priority_signal_level: null },
  });
  const wrapUp = () => screen.queryByRole('region', { name: 'Wrap up this case' });

  beforeEach(() => {
    replies.detail = { data: { ...detail('CLOSED'), viewer_role: 'ACCEPTER' } };
    replies.caseRequests = caseRequests('CLOSED', 'CANCELLED');
  });

  async function settledList(chip: string) {
    renderCase();
    const list = await screen.findByRole('region', { name: 'Service requests' });
    await within(list).findByText(chip);
  }

  it('stays hidden while any request of the case is not final', async () => {
    replies.caseRequests = caseRequests('CLOSED', 'IN_PROGRESS');
    await settledList('In progress');
    expect(wrapUp()).toBeNull();
  });

  it('shows once every request of the case is final, and says what the requester can read', async () => {
    renderCase();
    expect(await screen.findByRole('region', { name: 'Wrap up this case' })).toHaveTextContent(
      'The person you helped can read “What they asked for”, “What was done” and “Anything still open”.',
    );
  });

  it('offers no wrap up on a case in FOLLOWUP', async () => {
    replies.supportCase = supportCase('FOLLOWUP');
    await settledList('Cancelled');
    await waitFor(() =>
      expect(client.GET).toHaveBeenCalledWith('/api/v0/cases/{id}', expect.anything()),
    );
    expect(wrapUp()).toBeNull();
  });

  it('stays hidden while a second page of requests may hold one that is not final', async () => {
    replies.caseRequests = {
      data: { ...caseRequests('CLOSED', 'CANCELLED').data, next_cursor: 'page-2' },
    };
    await settledList('Cancelled');
    expect(wrapUp()).toBeNull();
  });

  it('stays hidden while a request is DECLINED, because it can still be rematched', async () => {
    replies.caseRequests = caseRequests('CLOSED', 'DECLINED');
    await settledList('Declined');
    expect(wrapUp()).toBeNull();
  });

  it('is not shown to someone who does not hold a request here', async () => {
    replies.detail = { data: { ...detail('CLOSED'), viewer_role: 'REQUESTER' } };
    await settledList('Cancelled');
    expect(wrapUp()).toBeNull();
    expect(client.GET).not.toHaveBeenCalledWith('/api/v0/cases/{id}', expect.anything());
  });

  async function fillAndSubmit() {
    const card = await screen.findByRole('region', { name: 'Wrap up this case' });
    const submit = within(card).getByRole('button', { name: 'Wrap up' });
    // Until all four parts are typed, the button says why it is off.
    expect(submit).toHaveAccessibleDescription('Fill in all four parts to wrap up.');
    const fields: [RegExp, string][] = [
      [/What they asked for/, 'A ride to the clinic'],
      [/What happened/, 'Drove Marcus there and back'],
      [/What was done/, 'The ride'],
      [/Anything still open/, 'Nothing'],
    ];
    for (const [label, text] of fields) {
      await userEvent.type(within(card).getByRole('textbox', { name: label }), text);
    }
    expect(submit).not.toHaveAccessibleDescription();
    await userEvent.click(submit);
  }

  const resolveBody = {
    requested: { text: 'A ride to the clinic' },
    occurred: { text: 'Drove Marcus there and back' },
    fulfilled: { text: 'The ride' },
    unresolved: { text: 'Nothing' },
  };

  it('activates an ASSIGNED case, then resolves it with only the typed text', async () => {
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    await fillAndSubmit();
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(2));
    const key = { 'Idempotency-Key': expect.stringMatching(/^[0-9a-f-]{36}$/) as string };
    expect(client.POST).toHaveBeenNthCalledWith(1, '/api/v0/cases/{id}/commands/activate', {
      params: { path: { id: 'c1' } },
      body: {},
      headers: key,
    });
    expect(client.POST).toHaveBeenNthCalledWith(2, '/api/v0/cases/{id}/commands/resolve', {
      params: { path: { id: 'c1' } },
      body: resolveBody,
      headers: key,
    });
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it('caps each settlement field at the 2000 characters the case commands allow', async () => {
    renderCase();
    const card = await screen.findByRole('region', { name: 'Wrap up this case' });
    for (const label of [
      /What they asked for/,
      /What happened/,
      /What was done/,
      /Anything still open/,
    ]) {
      expect(within(card).getByRole('textbox', { name: label })).toHaveAttribute(
        'maxlength',
        '2000',
      );
    }
  });

  it('refuses a wrap-up with words that do not name who may do it', async () => {
    client.POST.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No.'));
    renderCase();
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "You can't do that on this request.",
    );
  });

  it('resolves an ACTIVE case without activating it again', async () => {
    replies.supportCase = supportCase('ACTIVE');
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    await fillAndSubmit();
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(1));
    expect(client.POST).toHaveBeenCalledWith(
      '/api/v0/cases/{id}/commands/resolve',
      expect.objectContaining({ body: resolveBody }),
    );
  });

  it('closes a resolved case only after the helper confirms, then goes to Serve', async () => {
    replies.supportCase = supportCase('RESOLVED');
    client.POST.mockResolvedValue({ data: {} });
    renderCase();
    await userEvent.click(await screen.findByRole('button', { name: 'Close case' }));
    const dialog = screen.getByRole('dialog', { name: 'Close this case?' });
    expect(dialog).toHaveTextContent(
      'Closing ends the chat and access for every helper on this case.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(client.POST).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Close case' }));
    await userEvent.click(
      within(screen.getByRole('dialog', { name: 'Close this case?' })).getByRole('button', {
        name: 'Close case',
      }),
    );
    expect(await screen.findByText('serve board')).toBeInTheDocument();
    expect(client.POST).toHaveBeenCalledTimes(1);
    expect(client.POST).toHaveBeenCalledWith(
      '/api/v0/cases/{id}/commands/close',
      expect.objectContaining({ params: { path: { id: 'c1' } }, body: {} }),
    );
  });
});

describe('Cancelled request (R19.1)', () => {
  const mineItem = (status: string) => ({
    data: {
      service_requests: [
        { service_request_id: 'r1', case_id: 'c1', category: 'FOOD', status, summary: null },
      ],
      next_cursor: null,
    },
  });

  beforeEach(() => {
    replies.detail = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    replies.mine = mineItem('CANCELLED');
    replies.caseRequests = {
      data: {
        service_requests: [{ service_request_id: 'r1', category: 'FOOD', status: 'CANCELLED' }],
        next_cursor: null,
      },
    };
  });

  it('keeps the wrap-up, with no request details or chat, and activates then resolves', async () => {
    client.POST.mockResolvedValue({ data: {} });
    const view = renderCase();
    expect(
      await screen.findByRole('heading', { name: 'This request was cancelled' }),
    ).toBeInTheDocument();
    const card = await screen.findByRole('region', { name: 'Wrap up this case' });
    for (const secret of SECRETS) expect(view.container).not.toHaveTextContent(secret);
    expect(screen.queryByRole('link', { name: /chat/i })).toBeNull();

    for (const label of [
      /What they asked for/,
      /What happened/,
      /What was done/,
      /Anything still open/,
    ]) {
      await userEvent.type(within(card).getByRole('textbox', { name: label }), 'Synthetic');
    }
    await userEvent.click(within(card).getByRole('button', { name: 'Wrap up' }));
    await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(2));
    expect(client.POST.mock.calls.map((call): unknown => call[0])).toEqual([
      '/api/v0/cases/{id}/commands/activate',
      '/api/v0/cases/{id}/commands/resolve',
    ]);
  });

  it('shows not found when the case is no longer readable either', async () => {
    replies.supportCase = new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    renderCase();
    expect(
      await screen.findByRole('heading', { name: "We couldn't find that request." }),
    ).toBeInTheDocument();
  });

  it('refetches a still-fresh cached mine list that predates the cancel', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
    });
    queryClient.setQueryData(infiniteServiceRequestsKey('mine'), {
      pages: [mineItem('ACCEPTED').data],
      pageParams: [undefined],
    });
    renderCase(queryClient);
    expect(
      await screen.findByRole('heading', { name: 'This request was cancelled' }),
    ).toBeInTheDocument();
  });

  describe('across mine-list pages', () => {
    const other = { service_request_id: 'r9', case_id: 'c9', category: 'FOOD', status: 'ACCEPTED' };
    let pages: Record<string, Reply>;

    beforeEach(() => {
      const fallback = client.GET.getMockImplementation()!;
      client.GET.mockImplementation((path: string, init?: { params?: { query?: object } }) => {
        if (path !== '/api/v0/service-requests') return fallback(path) as Promise<unknown>;
        const { cursor } = (init?.params?.query ?? {}) as { cursor?: string };
        return reply(pages[cursor ?? 'first']!);
      });
    });

    const mineCalls = () =>
      client.GET.mock.calls.filter(([path]) => path === '/api/v0/service-requests');

    it('follows empty and later pages to the cancelled request', async () => {
      pages = {
        first: { data: { service_requests: [], next_cursor: 'p2' } },
        p2: { data: { service_requests: [other], next_cursor: 'p3' } },
        p3: mineItem('CANCELLED'),
      };
      renderCase();
      expect(
        await screen.findByRole('heading', { name: 'This request was cancelled' }),
      ).toBeInTheDocument();
      expect(mineCalls()).toHaveLength(3);
    });

    it('stops after ten pages when the request is not among them', async () => {
      // Every cursor leads to one more page, so only the bound ends the search.
      pages = new Proxy<Record<string, Reply>>(
        {},
        {
          get: (_target, cursor: string) => ({
            data: { service_requests: [other], next_cursor: `${cursor}+` },
          }),
        },
      );
      renderCase();
      expect(
        await screen.findByRole('heading', { name: "We couldn't find that request." }),
      ).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mineCalls()).toHaveLength(10);
    });

    it('shows not found, and stops paging, when a later page fails', async () => {
      pages = {
        first: { data: { service_requests: [other], next_cursor: 'p2' } },
        p2: new ApiError(500, 'INTERNAL', 'Server error.'),
      };
      renderCase();
      expect(
        await screen.findByRole('heading', { name: "We couldn't find that request." }),
      ).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mineCalls()).toHaveLength(2);
    });
  });

  it('shows not found for a 404 request that is not a cancelled one of the helper', async () => {
    replies.mine = mineItem('CLOSED');
    renderCase();
    expect(
      await screen.findByRole('heading', { name: "We couldn't find that request." }),
    ).toBeInTheDocument();
    expect(client.GET).not.toHaveBeenCalledWith('/api/v0/cases/{id}', expect.anything());
  });
});
