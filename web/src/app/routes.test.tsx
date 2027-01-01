import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../api/keys';
import type { Me as MeResponse } from '../api/types';
import { tokenStore } from '../api/token-store';
import { ContactOr } from '../features/legal/LegalDocument';
import { routes } from './router';

const admin = {
  user_id: '11111111-1111-4111-8111-111111111111',
  status: 'ACTIVE',
  enrolled_channels: { email: true, phone: false },
  county: 'SANTA_CLARA',
  id_verification: {
    method: 'VA_VETERAN_STATUS',
    status: 'VERIFIED',
    not_confirmed_reason: null,
    verified_at: null,
    failure_class: null,
  },
  open_case: null,
  active_qrf: null,
  categories: [],
  display_name: 'Marcus T.',
  is_admin: true,
  va_available: true,
  licence_available: true,
} as MeResponse;

/**
 * Every registered route: it must stay on that path, take that screen's document title,
 * and never the not-found or route-error screens. The title is the screen identity while
 * data fetches are still pending. Shared chrome (the crisis strip, Home/Chat/Serve) is
 * not used as the check. `/sign-in` and `/sign-in/code` are left out: they send a
 * signed-in visitor onwards by design (covered in features/public).
 */
const screens: { path: string; title: string }[] = [
  { path: '/', title: 'SUAS · Veterans helping veterans' },
  { path: '/welcome', title: 'Welcome · SUAS' },
  { path: '/verify', title: 'Confirm you served · SUAS' },
  { path: '/verify/licence', title: 'Confirm with your licence · SUAS' },
  { path: '/crisis', title: 'Immediate resources · SUAS' },
  { path: '/home', title: 'Home · SUAS' },
  { path: '/request', title: 'Request help · SUAS' },
  { path: '/requests', title: 'Your requests · SUAS' },
  { path: '/requests/abc', title: 'Your request · SUAS' },
  { path: '/resources/food', title: 'Food · SUAS' },
  { path: '/check-in', title: 'Check-In · SUAS' },
  { path: '/consents', title: 'What you share · SUAS' },
  { path: '/trusted-contacts', title: 'Trusted contacts · SUAS' },
  { path: '/notifications', title: 'Notifications · SUAS' },
  { path: '/invitations', title: 'Invitations · SUAS' },
  { path: '/serve', title: 'Serve · SUAS' },
  { path: '/serve/requests/abc', title: 'Case · SUAS' },
  { path: '/chat', title: 'Chat · SUAS' },
  { path: '/chat/abc', title: 'Chat · SUAS' },
  { path: '/settings', title: 'Settings · SUAS' },
  { path: '/settings/delete-account', title: 'Delete account · SUAS' },
  { path: '/privacy', title: 'Privacy Notice · SUAS' },
  { path: '/terms', title: 'Terms of Use · SUAS' },
  { path: '/admin', title: 'Overview · SUAS Admin' },
  { path: '/admin/drafts', title: 'Resource drafts · SUAS Admin' },
  { path: '/admin/drafts/abc', title: 'Resource draft · SUAS Admin' },
  { path: '/admin/consent-templates', title: 'Consent templates · SUAS Admin' },
  { path: '/admin/licence-reviews', title: 'Licence reviews · SUAS Admin' },
  { path: '/admin/licence-reviews/abc', title: 'Licence review · SUAS Admin' },
  { path: '/admin/mfa', title: 'Confirm it is you · SUAS' },
];

function renderAt(
  path: string | { pathname: string; state: unknown },
  { signedIn = true }: { signedIn?: boolean } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (signedIn) {
    tokenStore.setToken('tok', { mfaElevated: true });
    queryClient.setQueryData(queryKeys.me, admin);
  } else {
    tokenStore.clear();
  }
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

beforeEach(() => {
  // Pages fetch on mount; keep them pending so the tests check routing, not data.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('route table', () => {
  it.each(screens)('resolves $path to $title', async ({ path, title }) => {
    const router = renderAt(path);
    await waitFor(() => expect(router.state.navigation.state).toBe('idle'));
    await waitFor(() => expect(document.querySelector('main')).not.toBeNull());
    expect(router.state.location.pathname).toBe(path);
    await waitFor(() => expect(document.title).toBe(title));
    expect(screen.queryByText('We could not find that page.')).toBeNull();
    expect(screen.queryByText('Something went wrong.')).toBeNull();
  });

  it('keeps the crisis strip on the licence page, whatever its state (R10.1 L10)', async () => {
    renderAt('/verify/licence');
    await waitFor(() => expect(document.title).toBe('Confirm with your licence · SUAS'));
    expect(screen.getByRole('complementary', { name: 'Crisis support' })).toBeInTheDocument();
  });

  it('sets a page title for a screen that is still loading', async () => {
    renderAt('/consents');
    await waitFor(() => expect(document.title).toBe('What you share · SUAS'));
  });

  it('uses the admin suffix for the fallback title of an admin screen', async () => {
    renderAt('/admin');
    await waitFor(() => expect(document.title).toBe('Overview · SUAS Admin'));
  });

  it("lets a screen's own title replace the route's fallback title", async () => {
    renderAt('/');
    // The route fallback is "Veterans helping veterans · SUAS"; the landing page names itself.
    await waitFor(() => expect(document.title).toBe('SUAS · Veterans helping veterans'));
  });

  it('shows the not-found page for an unknown path', async () => {
    renderAt('/nowhere');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We could not find that page.' }),
    ).toBeInTheDocument();
  });
});

// R21.2 and R21.3 (SUAS-specs 0.14.0): no environment chip and no sign-in acknowledgement.
// Rendered signed out through the real PublicLayout.
describe('early access public pages', () => {
  it('shows no checkbox and no test wording on sign-in', async () => {
    renderAt('/sign-in', { signedIn: false });
    expect(await screen.findByRole('heading', { name: 'Join the mission' })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Crisis support' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(document.body.textContent).not.toMatch(/demo|synthetic|fixture/i);
  });

  it.each([
    ['/privacy', 'Privacy Notice'],
    ['/terms', 'Terms of Use'],
  ])('serves %s signed out with the draft marker and footer links', async (path, heading) => {
    renderAt(path, { signedIn: false });
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Crisis support' })).toBeInTheDocument();
    // R21.8: each page is marked with exactly this line.
    expect(
      screen.getByText('Draft pending counsel review (D-013). Not legal advice.'),
    ).toBeInTheDocument();
    const legal = screen.getByRole('navigation', { name: 'Legal' });
    expect(within(legal).getByRole('link', { name: 'Privacy Notice' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    expect(within(legal).getByRole('link', { name: 'Terms of Use' })).toHaveAttribute(
      'href',
      '/terms',
    );
  });

  // No contact address is set yet, so the pages promise no channel that does not exist.
  it.each([
    ['/privacy', 'A contact address for privacy questions will be published on this page.'],
    ['/terms', 'A contact address for questions about these terms will be published on this page.'],
  ])('points %s to self-serve deletion while no contact address is set', async (path, line) => {
    renderAt(path, { signedIn: false });
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/through the app/);
    expect(document.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Delete account' })[0]).toHaveAttribute(
      'href',
      '/settings/delete-account',
    );
  });

  it('tells a person who suspects misuse to delete the account, which signs out every session', async () => {
    renderAt('/terms', { signedIn: false });
    await screen.findByRole('heading', { level: 1, name: 'Terms of Use' });
    expect(document.body.textContent).toMatch(
      /delete the account from Settings → Delete account; that signs out every session/,
    );
  });

  it('links the contact address once the operator sets one', () => {
    render(
      <ContactOr email="help@example.invalid" fallback="no address">
        {(link) => <>Write to {link}.</>}
      </ContactOr>,
    );
    expect(screen.getByRole('link', { name: 'help@example.invalid' })).toHaveAttribute(
      'href',
      'mailto:help@example.invalid',
    );
    expect(screen.queryByText('no address')).toBeNull();
  });
});

// R21.4: Settings is the way to account deletion.
describe('settings', () => {
  it('links to the delete account page', async () => {
    renderAt('/settings');
    expect(await screen.findByRole('link', { name: 'Delete account' })).toHaveAttribute(
      'href',
      '/settings/delete-account',
    );
  });
});
