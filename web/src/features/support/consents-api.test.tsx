import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenStore } from '../../api/token-store';
import { useConsents, useGrantConsent, type GrantConsentBody } from './api';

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

describe('consent grant', () => {
  // Same race as the trusted contact invite: a first list read that predates the grant must not
  // be the answer the screen keeps.
  it('lists a grant made while the first consents read is still in flight', async () => {
    const grant = { consent_grant_id: 'g1', status: 'ACTIVE' };
    let answerFirstRead: (value: unknown) => void = () => undefined;
    client.GET.mockImplementationOnce(
      () => new Promise((resolve) => (answerFirstRead = resolve)),
    ).mockResolvedValue({ data: { consents: [grant] } });
    client.POST.mockResolvedValue({ data: grant });

    const { result } = renderHook(() => ({ list: useConsents(), grant: useGrantConsent() }), {
      wrapper: wrapper(new QueryClient()),
    });
    await waitFor(() => expect(client.GET).toHaveBeenCalledTimes(1));

    let granted: Promise<unknown> = Promise.resolve();
    await act(async () => {
      granted = result.current.grant.mutateAsync({} as GrantConsentBody);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      answerFirstRead({ data: { consents: [] } });
      await granted;
    });

    await waitFor(() => expect(result.current.list.data).toEqual([grant]));
  });
});
