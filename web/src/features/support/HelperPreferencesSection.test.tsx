import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { tokenStore } from '../../api/token-store';
import { HelperPreferencesSection } from './HelperPreferencesSection';

/** R22.7: "How you can help" loads, saves the whole set in a fixed order, and keeps it on error. */
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const PATH = '/api/v0/me/helper-preferences';

function renderSection() {
  tokenStore.setToken('tok');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <HelperPreferencesSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const box = (name: string) => screen.getByRole('checkbox', { name });
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  client.GET.mockReset();
  client.PUT.mockReset();
  client.GET.mockResolvedValue({
    data: { categories: ['FOOD'], slots: ['WEEKDAY_EVENING'], updated_at: '2026-12-19T10:00:00Z' },
  });
  client.PUT.mockImplementation((_path: string, { body }: { body: object }) =>
    Promise.resolve({ data: { ...body, updated_at: '2026-12-19T11:00:00Z' } }),
  );
});

describe('How you can help', () => {
  it('loads the saved choices and says what they do', async () => {
    renderSection();
    expect(await screen.findByRole('checkbox', { name: 'Food' })).toBeChecked();
    expect(box('Transportation')).not.toBeChecked();
    expect(box('Weekday evenings')).toBeChecked();
    expect(box('Weekend mornings')).not.toBeChecked();
    expect(client.GET).toHaveBeenCalledWith(PATH);
    expect(
      screen.getByText(
        'This only sorts your Serve board. You still see every open request and can take any of them. No one else sees these choices.',
      ),
    ).toBeInTheDocument();
  });

  it('sends both lists in a fixed order, whatever order they were ticked in', async () => {
    renderSection();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Peer support' }));
    await userEvent.click(box('Transportation'));
    await userEvent.click(box('Weekend afternoons'));
    await userEvent.click(box('Weekday mornings'));
    await save();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(client.PUT).toHaveBeenCalledTimes(1);
    expect(client.PUT).toHaveBeenCalledWith(PATH, {
      body: {
        categories: ['FOOD', 'TRANSPORTATION', 'PEER_SUPPORT'],
        slots: ['WEEKDAY_MORNING', 'WEEKDAY_EVENING', 'WEEKEND_AFTERNOON'],
      },
    });
  });

  it('keeps the choices and says so when the save fails', async () => {
    client.PUT.mockRejectedValue(new ApiError(500, 'INTERNAL', 'boom'));
    renderSection();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Housing' }));
    await save();
    expect(
      await screen.findByText(
        'Something went wrong on our side. Try to save how you can help again.',
      ),
    ).toBeInTheDocument();
    expect(box('Housing')).toBeChecked();
    expect(box('Food')).toBeChecked();
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it('saves empty lists when everything is unticked', async () => {
    renderSection();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Food' }));
    await userEvent.click(box('Weekday evenings'));
    await save();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(client.PUT).toHaveBeenCalledWith(PATH, { body: { categories: [], slots: [] } });
  });

  it('offers Try again when the choices cannot be loaded', async () => {
    client.GET.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'boom'));
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('checkbox', { name: 'Food' })).toBeChecked();
  });
});
