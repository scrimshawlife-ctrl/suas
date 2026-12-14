import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useHelperApproval } from './api';
import { requestErrorMessage } from './errors';
import { ApproveHelper, CancelRequest, ConfirmDone } from './RequestActions';
import { renderScreen } from './test-utils';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { POST: post, GET: vi.fn() } }));

const ID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  post.mockReset();
});

describe('CancelRequest', () => {
  it('opens on "Keep request active" and sends the fixed reason on confirm', async () => {
    post.mockResolvedValue({
      data: { service_request_id: ID, status: 'CANCELLED', replayed: false },
    });
    renderScreen(<CancelRequest requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    expect(await screen.findByRole('dialog', { name: 'Cancel this request?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep request active' })).toHaveFocus();

    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    );
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [path, options] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/api/v0/service-requests/{id}/commands/{command}');
    expect(options.params).toEqual({ path: { id: ID, command: 'CANCEL' } });
    expect(options.body).toEqual({ reason: 'Cancelled by the requester' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('ignores Escape, Close and the backdrop while the cancel is pending', async () => {
    post.mockReturnValue(new Promise(() => undefined));
    renderScreen(<CancelRequest requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel request' }));
    await screen.findByRole('button', { name: 'Canceling…' });

    fireEvent.keyDown(document, { key: 'Escape' });
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Canceling…' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('sends one cancel on a same-tick double click and shows no error', async () => {
    post.mockResolvedValue({
      data: { service_request_id: ID, status: 'CANCELLED', replayed: false },
    });
    renderScreen(<CancelRequest requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    const dialog = await screen.findByRole('dialog');
    const send = within(dialog).getByRole('button', { name: 'Cancel request' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('closes on Keep request active without sending anything', async () => {
    renderScreen(<CancelRequest requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Keep request active' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('ConfirmDone', () => {
  it('sends one CONFIRM on a same-tick double click and shows no error', async () => {
    post.mockResolvedValue({
      data: { service_request_id: ID, status: 'CONFIRMED', replayed: false },
    });
    renderScreen(<ConfirmDone requestId={ID} />);
    const button = screen.getByRole('button', { name: "Confirm it's done" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await screen.findByRole('button', { name: "Confirm it's done" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('helper approval ownership guard (R19.3)', () => {
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
  }

  it.each(['ACCEPTER', undefined] as const)(
    'refuses a decision for viewer role %s without calling the API',
    async (role) => {
      const { result } = renderHook(() => useHelperApproval(ID, role), { wrapper });
      const refused: unknown = await result.current.mutateAsync('APPROVE').catch((e: unknown) => e);
      expect(requestErrorMessage(refused)).toBe(
        'Only the person who asked for help can approve or decline.',
      );
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('sends approve and decline with different Idempotency-Keys, and the same key on a retry', async () => {
    const keyOf = (call: number) =>
      (post.mock.calls[call]![1] as { headers: Record<string, string> }).headers['Idempotency-Key'];
    const { result } = renderHook(() => useHelperApproval(ID, 'REQUESTER'), { wrapper });

    // Rapid approve then decline: distinct bodies must not share a key.
    post.mockReturnValue(new Promise(() => undefined));
    void result.current.mutateAsync('APPROVE');
    void result.current.mutateAsync('DECLINE');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(0)).not.toBe(keyOf(1));

    // A failed approve retried: the server must see the same key, so it can replay.
    post.mockReset();
    post.mockRejectedValueOnce(new Error('network'));
    await result.current.mutateAsync('APPROVE').catch(() => undefined);
    post.mockReturnValue(new Promise(() => undefined));
    void result.current.mutateAsync('APPROVE');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(0)).toBe(keyOf(1));
  });

  it.each([false, true])(
    'shows no approve or decline to a non-requester (approved %s)',
    (approved) => {
      renderScreen(
        <ApproveHelper
          requestId={ID}
          helperName="Dee R."
          approved={approved}
          viewerRole="ACCEPTER"
        />,
      );
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Decline/ })).not.toBeInTheDocument();
    },
  );
});
