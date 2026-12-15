import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenStore } from '../../api/token-store';
import { useInviteTrustedContact, useTrustedContacts } from './api';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

function wrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  tokenStore.setToken('tok', { mfaElevated: false });
  client.GET.mockReset();
  client.POST.mockReset();
});

describe('trusted contact invite', () => {
  // CI run 49377673111: the first list read was still in flight when the invite succeeded, and
  // answered with the list from before the insert; the new contact never showed.
  it('lists a contact added while the first list read is still in flight', async () => {
    const friend = { trusted_contact_id: 't1', relationship_label: 'Friend', status: 'INVITED' };
    let answerFirstRead: (value: unknown) => void = () => undefined;
    client.GET.mockImplementationOnce(
      () => new Promise((resolve) => (answerFirstRead = resolve)),
    ).mockResolvedValue({ data: { trusted_contacts: [friend] } });
    client.POST.mockResolvedValue({ data: { trusted_contact_id: 't1', status: 'INVITED' } });

    const { result } = renderHook(
      () => ({ list: useTrustedContacts(), invite: useInviteTrustedContact() }),
      { wrapper: wrapper(new QueryClient()) },
    );
    await waitFor(() => expect(client.GET).toHaveBeenCalledTimes(1));

    let invited: Promise<unknown> = Promise.resolve();
    await act(async () => {
      invited = result.current.invite.mutateAsync({ relationshipLabel: 'Friend', email: 'f@x' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      answerFirstRead({ data: { trusted_contacts: [] } });
      await invited;
    });

    await waitFor(() => expect(result.current.list.data).toEqual([friend]));
  });
});
