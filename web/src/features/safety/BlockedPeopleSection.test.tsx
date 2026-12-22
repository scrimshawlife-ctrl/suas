import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenStore } from '../../api/token-store';
import { BlockedPeopleSection } from './BlockedPeopleSection';

/** R22.12 (f): Settings lists "People you blocked" by display name only, each with Unblock. */
const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const B1 = '55555555-5555-4555-8555-555555555551';
const B2 = '55555555-5555-4555-8555-555555555552';
let blocks: { block_id: string; display_name: string | null; created_at: string }[];

function renderSection() {
  tokenStore.setToken('tok');
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <BlockedPeopleSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  blocks = [
    { block_id: B1, display_name: 'Marcus T.', created_at: '2026-12-18T20:00:00.000Z' },
    { block_id: B2, display_name: null, created_at: '2026-12-10T20:00:00.000Z' },
  ];
  client.GET.mockReset();
  client.GET.mockImplementation((path: string) =>
    path === '/api/v0/me/blocks'
      ? Promise.resolve({ data: { blocks } })
      : Promise.reject(new Error(`unexpected GET ${path}`)),
  );
  client.POST.mockReset();
  client.POST.mockImplementation(() => {
    blocks = blocks.slice(1);
    return Promise.resolve({ data: undefined });
  });
});

describe('BlockedPeopleSection', () => {
  it('lists names, "Name not shown" for no name, and when each was blocked', async () => {
    renderSection();
    const section = screen.getByRole('region', { name: 'People you blocked' });
    const rows = await within(section).findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Marcus T.');
    expect(rows[0]).toHaveTextContent('Blocked Dec 18, 2026');
    expect(rows[1]).toHaveTextContent('Name not shown');
    expect(within(rows[1]!).getByRole('button', { name: 'Unblock Name not shown' })).toBeVisible();
  });

  it('unblocks with the remove command and drops the row', async () => {
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Unblock Marcus T.' }));
    const [path, init] = client.POST.mock.calls[0] as [
      string,
      { params: { path: { block_id: string } }; headers: object },
    ];
    expect(path).toBe('/api/v0/me/blocks/{block_id}/commands/remove');
    expect(init.params.path.block_id).toBe(B1);
    expect(init.headers).toHaveProperty('Idempotency-Key');
    await vi.waitFor(() => expect(screen.queryByText('Marcus T.')).toBeNull());
    expect(screen.getByText('Name not shown')).toBeVisible();
  });

  it('says so when nobody is blocked', async () => {
    blocks = [];
    renderSection();
    expect(await screen.findByText("You haven't blocked anyone.")).toBeVisible();
  });
});
