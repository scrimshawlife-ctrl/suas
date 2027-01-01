import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { queryKeys } from '../../api/keys';
import { tokenStore } from '../../api/token-store';
import type { Me } from '../../api/types';
import SettingsPage, { countyChangeText } from './SettingsPage';

/** R12.2: Settings changes the display name and county with the Welcome validation. */
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const me: Me = {
  user_id: '11111111-1111-4111-8111-111111111111',
  status: 'ACTIVE',
  enrolled_channels: { email: true, phone: false },
  county: 'SANTA_CLARA',
  display_name: 'Marcus T.',
  is_admin: false,
  va_available: true,
  licence_available: true,
  id_verification: {
    method: 'VA_VETERAN_STATUS',
    status: 'VERIFIED',
    not_confirmed_reason: null,
    failure_class: null,
    verified_at: null,
  },
  open_case: null,
  active_qrf: null,
  categories: [],
};

function renderSettings() {
  tokenStore.setToken('tok');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(queryKeys.me, me);
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const nameField = () => screen.getByLabelText('Name other veterans will see');
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

beforeEach(() => {
  client.GET.mockReset();
  client.GET.mockImplementation((path: string) =>
    Promise.resolve({
      data:
        path === '/api/v0/me/helper-preferences'
          ? { categories: [], slots: [], updated_at: null }
          : me,
    }),
  );
  client.PUT.mockReset();
  client.PUT.mockResolvedValue({ data: {} });
});

describe('Settings', () => {
  // #293 (r250 F1), recommended option: say what a county change moves before sending it.
  it('says that unaccepted requests move before it sends a new county, and Cancel sends nothing', async () => {
    renderSettings();
    await userEvent.selectOptions(screen.getByLabelText('County'), 'MERCED');
    await save();
    const dialog = await screen.findByRole('dialog', { name: 'Change your county to Merced?' });
    expect(dialog).toHaveTextContent(countyChangeText('MERCED'));
    expect(dialog).toHaveTextContent('nobody has accepted yet will move to the Merced County list');
    expect(client.PUT).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(client.PUT).not.toHaveBeenCalled();
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it('asks nothing when the county did not change', async () => {
    renderSettings();
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), 'Mark T.');
    await save();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows "How you can help" under the profile', async () => {
    renderSettings();
    expect(await screen.findByRole('heading', { name: 'How you can help' })).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Food' })).not.toBeChecked();
  });

  it('starts from the current name and county', () => {
    renderSettings();
    expect(nameField()).toHaveValue('Marcus T.');
    expect(screen.getByLabelText('County')).toHaveValue('SANTA_CLARA');
  });

  it('sends only the county when only the county changed', async () => {
    renderSettings();
    await userEvent.selectOptions(screen.getByLabelText('County'), 'MERCED');
    await save();
    await userEvent.click(await screen.findByRole('button', { name: 'Change county' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(client.PUT).toHaveBeenCalledTimes(1);
    expect(client.PUT).toHaveBeenCalledWith('/api/v0/veterans/me/county', {
      body: { county: 'MERCED' },
    });
  });

  it('sends the trimmed name when only the name changed', async () => {
    renderSettings();
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), '  Mark T. ');
    await save();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(client.PUT).toHaveBeenCalledTimes(1);
    expect(client.PUT).toHaveBeenCalledWith('/api/v0/veterans/me/profile', {
      body: { display_name: 'Mark T.' },
    });
  });

  it('uses the Welcome validation and sends nothing for an empty name', async () => {
    renderSettings();
    await userEvent.clear(nameField());
    await save();
    expect(screen.getByText('Enter the name other veterans will see.')).toBeInTheDocument();
    expect(nameField()).toHaveFocus();
    expect(client.PUT).not.toHaveBeenCalled();
  });

  it('says so when the save fails', async () => {
    client.PUT.mockRejectedValue(new ApiError(503, 'SERVICE_UNAVAILABLE', 'x'));
    renderSettings();
    await userEvent.selectOptions(screen.getByLabelText('County'), 'MERCED');
    await save();
    await userEvent.click(await screen.findByRole('button', { name: 'Change county' }));
    expect(
      await screen.findByText('We could not save that. Check your connection and try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Saved.')).toBeNull();
  });
});
