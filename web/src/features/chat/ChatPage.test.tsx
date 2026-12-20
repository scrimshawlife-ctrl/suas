import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { createQueryClient } from '../../app/query-client';
import { tokenStore } from '../../api/token-store';
import ChatPage from './ChatPage';
import { outbox } from './outbox';
import { seenStore } from './unread';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const ME = '11111111-1111-4111-8111-111111111111';
const THEM = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
const CLOSED = '44444444-4444-4444-8444-444444444444';

const threads = {
  threads: [
    {
      service_request_id: REQ,
      category: 'TRANSPORTATION',
      summary: 'Ride to a clinic appointment',
      counterpart_display_name: 'Marcus T.',
      last_message_body: 'Perfect, see you then.',
      last_message_at: '2026-11-04T20:02:00.000Z',
      closed: false,
      role: 'REQUESTER',
      last_message_from_me: false,
    },
    {
      service_request_id: CLOSED,
      category: 'FOOD',
      summary: 'Groceries for the week',
      counterpart_display_name: 'Ray K.',
      last_message_body: 'Thanks again.',
      last_message_at: '2026-11-03T20:14:00.000Z',
      closed: true,
      role: 'ACCEPTER',
      last_message_from_me: false,
    },
  ],
};

const message = (n: number, sender: string, body: string) => ({
  chat_message_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  service_request_id: REQ,
  sender_user_id: sender,
  body,
  created_at: `2026-11-04T20:0${String(n)}:00.000000Z`,
});

interface Routes_ {
  messages?: (query: { cursor?: string }) => unknown;
  /** The person's side of the open conversation; the closed one is always the other side. */
  role?: 'REQUESTER' | 'ACCEPTER';
  /** Issue connect tickets (the test supplies a WebSocket) instead of answering 503. */
  realtime?: boolean;
  /** Sent as the open thread's accepted_at; the real API always sends it. */
  acceptedAt?: string;
}

function mockApi({ messages, role = 'REQUESTER', realtime = false, acceptedAt }: Routes_ = {}) {
  client.GET.mockImplementation(
    (path: string, init?: { params?: { query?: { cursor?: string } } }) => {
      switch (path) {
        case '/api/v0/veterans/me':
          return Promise.resolve({ data: { user_id: ME } });
        case '/api/v0/chat/threads':
          return Promise.resolve({
            data: {
              threads: threads.threads.map((t) =>
                t.service_request_id === REQ
                  ? { ...t, role, ...(acceptedAt ? { accepted_at: acceptedAt } : {}) }
                  : t,
              ),
            },
          });
        case '/api/v0/service-requests/{id}/chat/messages': {
          const result = messages?.(init?.params?.query ?? {});
          if (result instanceof Error) return Promise.reject(result);
          return Promise.resolve({ data: result });
        }
        default:
          return Promise.reject(new Error(`unexpected GET ${path}`));
      }
    },
  );
  // Live updates unavailable: the page falls back to polling and opens no socket.
  client.POST.mockImplementation((path: string) => {
    if (path !== '/api/v0/chat/connect-tickets') {
      return Promise.reject(new Error(`unexpected POST ${path}`));
    }
    return realtime
      ? Promise.resolve({ data: { ticket: 't', websocket_url: 'ws://127.0.0.1:3171' } })
      : Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'));
  });
}

function renderChat(at: string, queryClient = createQueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:serviceRequestId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const page1 = {
  messages: [message(4, THEM, 'Perfect, see you then.'), message(3, ME, 'Got it.')],
  next_cursor: 'older',
};
const page2 = {
  messages: [message(2, THEM, 'Yes, 9:30 works.'), message(1, ME, 'Hi Marcus.')],
  next_cursor: null,
};

beforeEach(() => {
  outbox.clear();
  tokenStore.setToken('tok');
  client.GET.mockReset();
  client.POST.mockReset();
});

describe('thread list', () => {
  it('lists threads with the current one marked and a closed one labelled', async () => {
    mockApi({ messages: () => page2 });
    renderChat(`/chat/${REQ}`);
    const nav = await screen.findByRole('navigation', { name: 'Conversations' });
    const current = await within(nav).findByRole('link', { name: /Marcus T\./ });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current).toHaveTextContent('Ride to a clinic appointment');
    expect(current).toHaveTextContent('Perfect, see you then.');
    const closed = within(nav).getByRole('link', { name: /Ray K\./ });
    expect(closed).not.toHaveAttribute('aria-current');
    expect(closed).toHaveTextContent('Groceries for the week, closed');
  });

  it('says so when there are no conversations', async () => {
    mockApi();
    client.GET.mockImplementation((path: string) =>
      Promise.resolve({
        data: path === '/api/v0/chat/threads' ? { threads: [] } : { user_id: ME },
      }),
    );
    renderChat('/chat');
    expect(await screen.findByText('You have no conversations yet.')).toBeInTheDocument();
  });
});

describe('conversation', () => {
  it('shows messages oldest to newest, marks outgoing, and has no call or attach control', async () => {
    mockApi({ messages: (q) => (q.cursor === undefined ? page1 : page2) });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);

    await screen.findByRole('list', { name: 'Messages' });
    expect(screen.getByRole('button', { name: 'Load earlier messages' })).toBeInTheDocument();
    expect(screen.queryByText('Chat is open for this request.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Load earlier messages' }));
    await screen.findByText('Hi Marcus.');
    const bodies = within(screen.getByRole('list', { name: 'Messages' }))
      .getAllByRole('paragraph')
      .map((p) => p.textContent)
      .filter((t) => /Hi Marcus|9:30|Got it|Perfect/.test(t));
    expect(bodies).toEqual(['Hi Marcus.', 'Yes, 9:30 works.', 'Got it.', 'Perfect, see you then.']);
    expect(screen.getByText('Chat is open for this request.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).not.toBeInTheDocument();

    // Outgoing bubbles are the signed-in person's; the meta line names the sender.
    expect(screen.getByText('Got it.').className).toMatch(/bg-service-blue/);
    expect(screen.getByText('Yes, 9:30 works.').className).not.toMatch(/bg-service-blue/);
    expect(screen.getAllByText(/^You,/)).toHaveLength(2);
    expect(screen.getAllByText(/^Marcus T\.,/)).toHaveLength(2);
    expect(screen.queryByLabelText(/call/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/attach/i)).not.toBeInTheDocument();
  });

  it('links to the request as its requester and to the case as its accepter', async () => {
    mockApi({ messages: () => page2 });
    const first = renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByRole('link', { name: 'Ride to a clinic appointment' }),
    ).toHaveAttribute('href', `/requests/${REQ}`);
    first.unmount();

    mockApi({ messages: () => page2, role: 'ACCEPTER' });
    renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByRole('link', { name: 'Ride to a clinic appointment' }),
    ).toHaveAttribute('href', `/serve/requests/${REQ}`);
  });

  it('opens with when the request was accepted, from either side', async () => {
    const acceptedAt = new Date(Date.now() - 3_600_000).toISOString();
    mockApi({ messages: () => page2, role: 'ACCEPTER', acceptedAt });
    const first = renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByText(
        /^You accepted this request on .+ at .+\. Chat is open for this request\.$/,
      ),
    ).toBeInTheDocument();
    first.unmount();

    mockApi({ messages: () => page2, acceptedAt });
    renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByText(/^Marcus T\. accepted your request on .+ at .+\.$/),
    ).toBeInTheDocument();
  });

  it('explains a request that has not been accepted', async () => {
    mockApi({
      messages: () => new ApiError(409, 'CHAT_UNAVAILABLE', 'Chat opens once someone accepts.'),
    });
    renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByText('Chat opens once someone accepts your request.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('explains a chat that waits for the requester to approve the helper (R19.3)', async () => {
    mockApi({
      messages: () => new ApiError(409, 'HELPER_NOT_APPROVED', 'Chat opens once approved.'),
    });
    renderChat(`/chat/${REQ}`);
    expect(await screen.findByText('Chat opens once the helper is approved.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('explains a conversation that does not exist', async () => {
    mockApi({ messages: () => new ApiError(404, 'NOT_FOUND', 'Not found.') });
    renderChat(`/chat/${REQ}`);
    expect(await screen.findByText("We couldn't find that conversation.")).toBeInTheDocument();
  });
});

describe('sending', () => {
  it('appends optimistically, keeps the failed message, and retries with the same key', async () => {
    mockApi({ messages: () => page2 });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    const box = await screen.findByLabelText('Message Marcus T.');
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('aria-disabled', 'true');

    const sendKeys: string[] = [];
    let attempt = 0;
    client.POST.mockImplementation(
      (
        path: string,
        init?: { params?: { header?: Record<string, string> }; body?: { body: string } },
      ) => {
        if (path === '/api/v0/chat/connect-tickets') {
          return Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'));
        }
        sendKeys.push(init?.params?.header?.['Idempotency-Key'] ?? '');
        attempt += 1;
        if (attempt === 1) return Promise.reject(new ApiError(500, 'INTERNAL', 'Server error.'));
        return Promise.resolve({
          data: { ...message(5, ME, init?.body?.body ?? ''), replayed: false },
        });
      },
    );

    await user.type(box, '  See you at 9:30  ');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Not sent.')).toBeInTheDocument();
    expect(screen.getByText('See you at 9:30')).toBeInTheDocument();
    expect(client.POST).toHaveBeenCalledWith(
      '/api/v0/service-requests/{id}/chat/messages',
      expect.objectContaining({ body: { body: 'See you at 9:30' } }),
    );

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.queryByText('Not sent.')).not.toBeInTheDocument();
    });
    expect(sendKeys).toHaveLength(2);
    expect(sendKeys[0]).not.toBe('');
    expect(sendKeys[1]).toBe(sendKeys[0]);
    expect(
      within(screen.getByRole('list', { name: 'Messages' })).getAllByText('See you at 9:30'),
    ).toHaveLength(1);
  });
});

// R19.7 (released in SUAS-specs 0.12.0): a send answered with the crisis notice brings
// up the crisis panel.
describe('crisis notice on send', () => {
  it('shows the crisis panel above the composer only after a send that returns a notice', async () => {
    mockApi({ messages: () => page2 });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    const box = await screen.findByLabelText('Message Marcus T.');
    client.POST.mockImplementation((path: string, init?: { body?: { body: string } }) => {
      if (path === '/api/v0/chat/connect-tickets') {
        return Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'));
      }
      const body = init?.body?.body ?? '';
      return Promise.resolve({
        data: {
          ...message(5, ME, body),
          replayed: false,
          ...(body === 'I want to die' ? { notice: 'Placeholder notice' } : {}),
        },
      });
    });

    await user.type(box, 'Running late');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    // The thread preview updates only once the server has answered the send.
    const nav = screen.getByRole('navigation', { name: 'Conversations' });
    await within(nav).findByText('Running late');
    expect(screen.queryByRole('heading', { name: 'Need help right now?' })).toBeNull();

    await user.type(box, 'I want to die');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('heading', { name: 'Need help right now?' })).toBeVisible();
    expect(screen.getByLabelText('Message Marcus T.')).toBeInTheDocument();
  });
});

describe('failures', () => {
  it('asks once for a conversation that is not found or not open yet, with the real client defaults', async () => {
    for (const error of [
      new ApiError(404, 'NOT_FOUND', 'Not found.'),
      new ApiError(409, 'CHAT_UNAVAILABLE', 'Not accepted.'),
    ]) {
      client.GET.mockReset();
      mockApi({ messages: () => error });
      const view = renderChat(`/chat/${REQ}`, createQueryClient());
      await screen.findByRole('alert');
      const asked = client.GET.mock.calls.filter(
        ([path]) => path === '/api/v0/service-requests/{id}/chat/messages',
      );
      expect(asked).toHaveLength(1);
      view.unmount();
    }
  });

  it('keeps what is on screen when loading earlier messages fails, and loads them on the next try', async () => {
    let failOnce = true;
    mockApi({
      messages: (q) => {
        if (q.cursor === undefined) return page1;
        if (failOnce) {
          failOnce = false;
          return new ApiError(400, 'VALIDATION_FAILED', 'Bad cursor.');
        }
        return page2;
      },
    });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    await user.click(await screen.findByRole('button', { name: 'Load earlier messages' }));
    expect(await screen.findByText("We couldn't load earlier messages.")).toBeInTheDocument();
    expect(screen.getByText('Got it.')).toBeInTheDocument();
    expect(screen.queryByText('Chat is open for this request.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Load earlier messages' }));
    expect(await screen.findByText('Hi Marcus.')).toBeInTheDocument();
    expect(screen.queryByText("We couldn't load earlier messages.")).not.toBeInTheDocument();
  });

  it('shows a send the server refused for good (4xx) as could not send, with no retry', async () => {
    mockApi({ messages: () => page2 });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    const box = await screen.findByLabelText('Message Marcus T.');
    client.POST.mockImplementation((path: string) =>
      path === '/api/v0/chat/connect-tickets'
        ? Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'))
        : Promise.reject(new ApiError(409, 'CHAT_CLOSED', 'This chat is closed.')),
    );
    await user.type(box, 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Could not send.')).toBeInTheDocument();
    expect(screen.getByText('This chat is closed.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    const sends = client.POST.mock.calls.filter(
      ([path]) => path !== '/api/v0/chat/connect-tickets',
    );
    expect(sends).toHaveLength(1);
  });

  it('still shows "Not sent." for a send that failed after leaving the conversation and coming back', async () => {
    mockApi({ messages: () => page2 });
    const user = userEvent.setup();
    const first = renderChat(`/chat/${REQ}`);
    const box = await screen.findByLabelText('Message Marcus T.');
    let fail: (error: Error) => void = () => undefined;
    client.POST.mockImplementation((path: string) =>
      path === '/api/v0/chat/connect-tickets'
        ? Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'))
        : new Promise((_resolve, reject) => {
            fail = reject;
          }),
    );
    await user.type(box, 'on my way');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Sending')).toBeInTheDocument();
    first.unmount();

    fail(new ApiError(500, 'INTERNAL', 'Server error.'));
    await waitFor(() => {
      expect(outbox.get(REQ)[0]?.status).toBe('failed');
    });
    renderChat(`/chat/${REQ}`);
    expect(await screen.findByText('on my way')).toBeInTheDocument();
    expect(screen.getByText('Not sent.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('forgets unsent messages when the person signs out', async () => {
    mockApi({ messages: () => page2 });
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    const box = await screen.findByLabelText('Message Marcus T.');
    client.POST.mockImplementation((path: string) =>
      path === '/api/v0/chat/connect-tickets'
        ? Promise.reject(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'))
        : Promise.reject(new ApiError(500, 'INTERNAL', 'Server error.')),
    );
    await user.type(box, 'draft');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Not sent.');
    act(() => {
      tokenStore.signOut();
    });
    expect(outbox.get(REQ)).toHaveLength(0);
  });
});

describe('live frame', () => {
  it('reaches the open conversation, the thread preview and the live region, and marks it read', async () => {
    const sockets: { onmessage: ((e: { data: string }) => void) | null }[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        onmessage: ((e: { data: string }) => void) | null = null;
        close = vi.fn();
        constructor() {
          sockets.push(this);
        }
      },
    );
    mockApi({ messages: () => page2, realtime: true });
    const markSeen = vi.spyOn(seenStore, 'markSeen');
    renderChat(`/chat/${REQ}`);
    await screen.findByText('Hi Marcus.');
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const created = '2026-11-04T20:09:00.000000Z';
    act(() => {
      sockets[0]?.onmessage?.({
        data: JSON.stringify({
          type: 'chat.message',
          message: {
            chat_message_id: '00000000-0000-4000-8000-0000000000f9',
            service_request_id: REQ,
            sender_user_id: THEM,
            body: 'Running five minutes late',
            created_at: created,
          },
        }),
      });
    });

    const list = screen.getByRole('list', { name: 'Messages' });
    expect(await within(list).findByText('Running five minutes late')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Conversations' });
    expect(await within(nav).findByText('Running five minutes late')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('New message from Marcus T.');
    });
    expect(markSeen).toHaveBeenCalledWith(REQ, Date.parse(created));
    vi.unstubAllGlobals();
  });
});

describe('threads closed by a release', () => {
  const LIVE_ID = '55555555-5555-4555-8555-555555555555';
  const OLD_ID = '66666666-6666-4666-8666-666666666666';
  const base = {
    service_request_id: REQ,
    category: 'TRANSPORTATION',
    summary: 'Ride to a clinic appointment',
    last_message_at: '2026-11-04T20:02:00.000Z',
    closed: false,
    role: 'REQUESTER',
    last_message_from_me: false,
  };
  const liveThread = {
    ...base,
    chat_thread_id: LIVE_ID,
    counterpart_display_name: 'Dee R.',
    last_message_body: 'Hello from Dee',
    released_at: null,
  };
  const oldThread = {
    ...base,
    chat_thread_id: OLD_ID,
    counterpart_display_name: 'Marcus T.',
    last_message_body: 'Sorry, I have to step back',
    last_message_at: '2026-11-04T19:00:00.000Z',
    released_at: '2026-11-04T19:30:00.000Z',
  };

  function mockThreads(threadList: unknown[]) {
    client.GET.mockImplementation(
      (path: string, init?: { params?: { query?: { thread?: string } } }) => {
        if (path === '/api/v0/veterans/me') return Promise.resolve({ data: { user_id: ME } });
        if (path === '/api/v0/chat/threads') {
          return Promise.resolve({ data: { threads: threadList } });
        }
        if (path === '/api/v0/service-requests/{id}/chat/messages') {
          const named = init?.params?.query?.thread === OLD_ID;
          const body = named ? 'Sorry, I have to step back' : 'Hello from Dee';
          return Promise.resolve({
            data: { messages: [message(1, THEM, body)], next_cursor: null },
          });
        }
        return Promise.reject(new Error(`unexpected GET ${path}`));
      },
    );
    client.POST.mockRejectedValue(new ApiError(503, 'CHAT_REALTIME_UNAVAILABLE', 'No push.'));
  }

  const messageQueries = () =>
    client.GET.mock.calls
      .filter(([path]) => path === '/api/v0/service-requests/{id}/chat/messages')
      .map(([, init]) => (init as { params: { query: { thread?: string } } }).params.query);

  it('opens the live thread by default, with the composer and no thread in the request', async () => {
    mockThreads([liveThread, oldThread]);
    renderChat(`/chat/${REQ}`);
    expect(await screen.findByText('Hello from Dee', { selector: 'p' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Message Dee R.')).toBeInTheDocument();
    expect(screen.queryByText(/This chat is closed/)).not.toBeInTheDocument();
    expect(messageQueries()[0]).toEqual({ limit: 50 });
  });

  it('lets the requester open a closed thread read-only, fetching it by thread id', async () => {
    mockThreads([liveThread, oldThread]);
    const user = userEvent.setup();
    renderChat(`/chat/${REQ}`);
    const nav = await screen.findByRole('navigation', { name: 'Conversations' });
    const closed = await within(nav).findByRole('link', { name: /Marcus T\./ });
    expect(closed).toHaveTextContent('closed');
    expect(closed).toHaveAttribute('href', `/chat/${REQ}?thread=${OLD_ID}`);

    await user.click(closed);
    expect(
      await screen.findByText('Sorry, I have to step back', { selector: 'p' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('This helper released the request. This chat is closed.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(closed).toHaveAttribute('aria-current', 'page');
    expect(messageQueries().some((query) => query.thread === OLD_ID)).toBe(true);
  });

  it('shows no composer on a named thread while the thread list is still loading', async () => {
    mockThreads([liveThread, oldThread]);
    const original = client.GET.getMockImplementation();
    client.GET.mockImplementation((path: string, init?: unknown) =>
      path === '/api/v0/chat/threads'
        ? new Promise(() => undefined)
        : (original as (path: string, init?: unknown) => unknown)(path, init),
    );
    renderChat(`/chat/${REQ}?thread=${OLD_ID}`);
    expect(await screen.findByText('Sorry, I have to step back', { selector: 'p' })).toBeVisible();
    expect(screen.getByText('Checking this chat…')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('shows a request whose only thread is closed read-only without a thread in the address', async () => {
    mockThreads([oldThread]);
    renderChat(`/chat/${REQ}`);
    expect(
      await screen.findByText('This helper released the request. This chat is closed.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});

describe('report and block (R22.13)', () => {
  const both = {
    messages: [message(4, THEM, 'Perfect, see you then.'), message(3, ME, 'Got it.')],
    next_cursor: null,
  };

  it("offers Report this message only on the other person's messages, and includes it", async () => {
    mockApi({ messages: () => both });
    renderChat(`/chat/${REQ}`);
    const list = await screen.findByRole('list', { name: 'Messages' });
    await within(list).findByText('Got it.');
    const reports = within(list).getAllByRole('button', { name: 'Report this message' });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.closest('li')).toHaveTextContent('Perfect, see you then.');
    expect(within(list).getByText('Got it.').closest('li')).not.toHaveTextContent('Report');
    await userEvent.click(reports[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Report this message' });
    expect(dialog).toHaveTextContent('This message will be included.');
  });

  it('shows the existing closed state once a report also blocked, with no new copy', async () => {
    let blocked = false;
    mockApi({
      messages: () =>
        blocked ? new ApiError(409, 'CHAT_UNAVAILABLE', 'Chat opens once someone accepts.') : both,
    });
    client.POST.mockImplementation((path: string) => {
      if (path !== '/api/v0/reports') return Promise.reject(new ApiError(503, 'X', 'x'));
      blocked = true;
      return Promise.resolve({ data: { report_id: 'r1' } });
    });
    renderChat(`/chat/${REQ}`);
    const list = await screen.findByRole('list', { name: 'Messages' });
    await userEvent.click(await within(list).findByRole('button', { name: 'Report this message' }));
    await userEvent.selectOptions(screen.getByLabelText('Reason'), 'Harassment');
    await userEvent.type(screen.getByLabelText('What happened?'), 'Kept pushing.');
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(
      await screen.findByText('Chat opens once someone accepts your request.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('has Report or block in the thread menu, leading to report or block', async () => {
    mockApi({ messages: () => both });
    renderChat(`/chat/${REQ}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Conversation options' }));
    await userEvent.click(screen.getByRole('button', { name: 'Report or block' }));
    const chooser = await screen.findByRole('dialog', { name: 'Report or block' });
    await userEvent.click(within(chooser).getByRole('button', { name: 'Block' }));
    expect(await screen.findByRole('dialog', { name: 'Block this person?' })).toBeVisible();
  });
});
