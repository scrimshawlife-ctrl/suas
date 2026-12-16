import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { tokenStore } from '../../api/token-store';
import { RouteFocus } from '../../app/RouteFocus';
import { openDraft } from '../request/open-draft';
import LandingPage from '../public/LandingPage';
import DeleteAccountPage from './DeleteAccountPage';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const DELETED = 'Your account is deleted. You are signed out.';
const SIGNED_OUT =
  'You are signed out. If you just deleted your account, it is gone. Otherwise, sign in again.';

/** Cached data and an open draft, so a test can see that the session teardown cleared them. */
let queryClient: QueryClient;

function renderPage() {
  tokenStore.setToken('tok');
  openDraft.set('draft-1');
  queryClient = new QueryClient();
  queryClient.setQueryData(['me'], { display_name: 'Marcus T.' });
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
          { path: '/settings/delete-account', element: <DeleteAccountPage /> },
        ],
      },
    ],
    { initialEntries: ['/settings/delete-account'] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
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
