import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'react-dom';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { createApiClient } from '../../api/client';
import { ApiError } from '../../api/errors';
import { tokenStore } from '../../api/token-store';
import { RequireSignedIn } from '../../app/guards';
import { RouteFocus } from '../../app/RouteFocus';
import { installFakeBroadcastChannel, otherTab } from '../../test/fake-broadcast-channel';
import { openDraft } from '../request/open-draft';
import LandingPage from '../public/LandingPage';
import DeleteAccountPage from './DeleteAccountPage';

type CreateApiClient = typeof createApiClient;
type UntypedPost = (path: string, init: object) => Promise<unknown>;

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));
installFakeBroadcastChannel();

const DELETED = 'Your account is deleted. You are signed out.';
const SIGNED_OUT =
  'You are signed out. If you just deleted your account, it is gone. Otherwise, sign in again.';

/** Cached data and an open draft, so a test can see that the session teardown cleared them. */
let queryClient: QueryClient;

function renderPage() {
  tokenStore.setToken('tok');
  openDraft.set('draft-1');
  queryClient = new QueryClient();
  queryClient.setQueryData(['me'], { user_id: 'user-1', display_name: 'Marcus T.' });
  const router = createMemoryRouter(
    [
      {
        // The app's root focus handling, so the landing notice is checked as people meet it.
        element: (
          <>
            <RouteFocus />
            <main id="main">
              <Outlet />
            </main>
          </>
        ),
        children: [
          { path: '/', element: <LandingPage /> },
          { path: '/sign-in', element: <p>sign in</p> },
          { path: '/settings', element: <p>settings</p> },
          // Behind the sign-in guard, as in router.tsx: the guard reacts to the token dropping.
          {
            element: <RequireSignedIn />,
            children: [{ path: '/settings/delete-account', element: <DeleteAccountPage /> }],
          },
        ],
      },
    ],
    { initialEntries: ['/settings/delete-account'] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      {/* As react-router/dom wires it in main.tsx, so `flushSync` navigations render at once. */}
      <RouterProvider router={router} flushSync={(fn) => void flushSync(fn)} />
    </QueryClientProvider>,
  );
  return router;
}

async function confirmDelete() {
  await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
  const dialog = screen.getByRole('dialog', { name: 'Delete your account?' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
}

const sentKey = (call: number) =>
  (client.POST.mock.calls[call]?.[1] as { headers: Record<string, string> }).headers[
    'Idempotency-Key'
  ];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The full local teardown: token, open draft and query cache. */
function expectSessionGone() {
  expect(tokenStore.getToken()).toBeNull();
  expect(openDraft.get()).toBeNull();
  expect(queryClient.getQueryData(['me'])).toBeUndefined();
}

beforeEach(() => {
  client.POST.mockReset();
});

// R21.4 (SUAS-specs 0.14.0): deletion is confirmed, sent once with a kept key, then signs out.
describe('Delete account', () => {
  it('sends nothing until the person confirms', async () => {
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Keep my account' }));
    expect(client.POST).not.toHaveBeenCalled();
  });

  // A refusal deletes nothing: the person stays signed in, and only fixed copy is shown.
  it('keeps the session on a 403 and shows no server text', async () => {
    const serverText = 'Policy check failed for tenant t-9.';
    client.POST.mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', serverText));
    const router = renderPage();
    await confirmDelete();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^We could not delete your account\. You do not have access to that\.$/,
    );
    expect(screen.queryByText(serverText, { exact: false })).toBeNull();
    expect(screen.queryByText('FORBIDDEN', { exact: false })).toBeNull();
    expect(tokenStore.getToken()).toBe('tok');
    expect(openDraft.get()).toBe('draft-1');
    expect(router.state.location.pathname).toBe('/settings/delete-account');
  });

  it('deletes, forgets the session and lands on the landing page with a confirmation', async () => {
    client.POST.mockResolvedValue({ data: undefined });
    const router = renderPage();
    await confirmDelete();
    expect(client.POST).toHaveBeenCalledWith('/api/v0/me/commands/delete-account', {
      body: {},
      headers: { 'Idempotency-Key': expect.any(String) as string },
    });
    const notice = await screen.findByText(DELETED);
    expect(router.state.location.pathname).toBe('/');
    expectSessionGone();
    // Focus moves to the notice, so a screen reader reads it on arrival.
    await waitFor(() => expect(notice).toHaveFocus());
  });

  // A bare 401 never confirms a deletion: the lost first answer may or may not have been a 204.
  it('signs out with a neutral notice when the retry of a possibly sent attempt gets 401', async () => {
    client.POST.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'down'));
    client.POST.mockRejectedValueOnce(new ApiError(401, 'UNAUTHENTICATED', 'gone'));
    const router = renderPage();
    await confirmDelete();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    expect(await screen.findByText(SIGNED_OUT)).toBeVisible();
    expect(screen.queryByText(DELETED)).toBeNull();
    expect(router.state.location.pathname).toBe('/');
    expect(sentKey(1)).toBe(sentKey(0));
    expectSessionGone();
  });

  it('tells the other open tabs to sign out once the account is deleted', async () => {
    client.POST.mockResolvedValue({ data: undefined });
    const tab = otherTab();
    renderPage();
    await confirmDelete();
    await screen.findByText(DELETED);
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
    tab.channel.close();
  });

  // Through the real client: delete-account is an auth path, so the expiry redirect stays out
  // and the delete flow alone tears down this tab, whatever the 401 carries.
  it.each([
    [
      'the error envelope',
      () => json(401, { error: { code: 'UNAUTHENTICATED', message: 'Gone.' } }),
    ],
    ['no envelope', () => new Response('Unauthorized', { status: 401 })],
  ])('tears this tab down on a 401 with %s from the real client', async (_, answer) => {
    const actual = await vi.importActual<{ createApiClient: CreateApiClient }>('../../api/client');
    const onUnauthorized = vi.fn();
    const real = actual.createApiClient({
      baseUrl: 'http://localhost',
      onUnauthorized,
      fetch: () => Promise.resolve(answer()),
    });
    client.POST.mockImplementation((path: string, init: object) =>
      (real.POST as UntypedPost)(path, init),
    );
    const tab = otherTab();
    const router = renderPage();
    await confirmDelete();
    expect(await screen.findByText(SIGNED_OUT)).toBeVisible();
    expect(router.state.location.pathname).toBe('/');
    expect(onUnauthorized).not.toHaveBeenCalled();
    expectSessionGone();
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
    tab.channel.close();
  });

  // The server wants a recent sign-in: sign in again and come back here; the account is untouched.
  it('asks for a fresh sign-in on REAUTHENTICATION_REQUIRED and returns here after it', async () => {
    const serverText = 'Session issued 20 minutes ago; recent sign-in required.';
    client.POST.mockRejectedValueOnce(new ApiError(403, 'REAUTHENTICATION_REQUIRED', serverText));
    const tab = otherTab();
    const router = renderPage();
    await confirmDelete();
    // Fixed copy only: the server's text and code stay off the page.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^For your security, sign in again to delete your account\.$/,
    );
    expect(screen.queryByText(serverText, { exact: false })).toBeNull();
    expect(screen.queryByText('REAUTHENTICATION_REQUIRED', { exact: false })).toBeNull();
    expect(tokenStore.getToken()).toBe('tok');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(await screen.findByText('sign in')).toBeInTheDocument();
    expect(router.state.location.state).toEqual({ from: '/settings/delete-account' });
    expectSessionGone();
    expect(tokenStore.isSignedOut()).toBe(false);
    // The old session ends on the server too; the delete command is not sent again.
    expect(client.POST).toHaveBeenCalledTimes(2);
    expect(client.POST).toHaveBeenLastCalledWith('/api/v0/auth/sessions/commands/logout', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(screen.queryByText(DELETED)).toBeNull();
    expect(screen.queryByText(SIGNED_OUT)).toBeNull();
    expect(tab.received).toEqual([]);
    tab.channel.close();
  });

  // The teardown belongs to the mutation, so leaving the page mid-request cannot keep the token.
  it('still forgets the session when the page is left before the answer arrives', async () => {
    let answer: (value: unknown) => void = () => undefined;
    client.POST.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const tab = otherTab();
    const router = renderPage();
    await confirmDelete();
    await router.navigate('/settings');
    expect(await screen.findByText('settings')).toBeInTheDocument();
    answer({ data: undefined });
    await waitFor(() => expect(tokenStore.getToken()).toBeNull());
    expectSessionGone();
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
    tab.channel.close();
  });

  // A late answer must not end a session that replaced the one the delete was sent with.
  it('leaves a newer session alone when the token changed while the delete was pending', async () => {
    let answer: (value: unknown) => void = () => undefined;
    client.POST.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const tab = otherTab();
    const router = renderPage();
    await confirmDelete();
    tokenStore.setToken('tok-new');
    queryClient.setQueryData(['me'], { user_id: 'user-2' });
    answer({ data: undefined });
    await waitFor(() => expect(tab.received).toHaveLength(1));
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
    expect(tokenStore.getToken()).toBe('tok-new');
    expect(openDraft.get()).toBe('draft-1');
    expect(queryClient.getQueryData(['me'])).toEqual({ user_id: 'user-2' });
    expect(router.state.location.pathname).toBe('/settings/delete-account');
    expect(screen.queryByText(DELETED)).toBeNull();
    tab.channel.close();
  });

  it('tears the session down on a first-attempt 401 without saying it was deleted', async () => {
    client.POST.mockRejectedValueOnce(new ApiError(401, 'UNAUTHENTICATED', 'expired'));
    const router = renderPage();
    await confirmDelete();
    expect(await screen.findByText(SIGNED_OUT)).toBeVisible();
    expect(screen.queryByText(DELETED)).toBeNull();
    expect(router.state.location.pathname).toBe('/');
    expectSessionGone();
  });

  it('keeps the person signed in after a failure and retries with the same key', async () => {
    client.POST.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'down'));
    client.POST.mockResolvedValueOnce({ data: undefined });
    const router = renderPage();
    await confirmDelete();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong on our side. Try to delete your account again.',
    );
    expect(tokenStore.getToken()).toBe('tok');
    await userEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(sentKey(1)).toBe(sentKey(0));
  });
});
