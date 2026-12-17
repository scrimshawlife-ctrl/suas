import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'react-dom';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../api/keys';
import { tokenStore } from '../api/token-store';
import { routes } from './router';

const client = vi.hoisted(() => ({
  // Screens fetch on mount; keep those pending so only the delete answers.
  GET: vi.fn(() => new Promise(() => {})),
  POST: vi.fn((path: string) =>
    path === '/api/v0/me/commands/delete-account'
      ? Promise.resolve({ data: undefined })
      : new Promise(() => {}),
  ),
}));
vi.mock('../api/client', () => ({ api: client }));

// R21.4 through the real route table: the delete page sits behind RequireSignedIn and the
// landing page loads lazily, and neither may drop the "account deleted" notice (M1, 2026-12-17).
describe('account deletion through the real routes', () => {
  it('lands on the landing page with the deletion notice', async () => {
    tokenStore.setToken('tok');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.me, { user_id: 'user-1', display_name: 'Marcus T.' });
    const router = createMemoryRouter(routes, { initialEntries: ['/settings/delete-account'] });
    render(
      <QueryClientProvider client={queryClient}>
        {/* As react-router/dom wires it in main.tsx, so `flushSync` navigations render at once. */}
        <RouterProvider router={router} flushSync={(fn) => void flushSync(fn)} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Delete my account' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete your account?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
    expect(await screen.findByText('Your account is deleted. You are signed out.')).toBeVisible();
    expect(client.POST).toHaveBeenCalledWith(
      '/api/v0/me/commands/delete-account',
      expect.anything(),
    );
    expect(router.state.location.pathname).toBe('/');
    expect(tokenStore.getToken()).toBeNull();
  });
});
