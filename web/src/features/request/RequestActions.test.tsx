import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { queryKeys } from '../../api/keys';
import { useHelperApproval } from './api';
import { requestErrorMessage } from './errors';
import { ApproveHelper, CancelRequest, OutcomeQuestion } from './RequestActions';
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

describe('OutcomeQuestion (R22.10)', () => {
  const ANSWER_PATH = '/api/v0/service-requests/{id}/commands/answer-outcome';
  const sentBody = (call = 0) => (post.mock.calls[call] as [string, { body: unknown }])[1].body;

  beforeEach(() => {
    post.mockResolvedValue({
      data: { service_request_id: ID, status: 'CONFIRMED', replayed: false },
    });
  });

  it('offers the thank-you box only after Yes or Partly, never before or for No', async () => {
    renderScreen(<OutcomeQuestion requestId={ID} />);
    expect(screen.getByText('Did you get the help?')).toBeInTheDocument();
    expect(screen.queryByLabelText('Say thank you (optional)')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Partly' }));
    expect(screen.getByLabelText('Say thank you (optional)')).toHaveAttribute('maxLength', '280');
    expect(screen.getByText('0 of 280 characters')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('sends Yes with no thanks when the box is left empty', async () => {
    renderScreen(<OutcomeQuestion requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await userEvent.type(screen.getByLabelText('Say thank you (optional)'), '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![0]).toBe(ANSWER_PATH);
    expect((post.mock.calls[0] as [string, { params: unknown }])[1].params).toEqual({
      path: { id: ID },
    });
    expect(sentBody()).toEqual({ answer: 'YES', expected_status: 'FULFILLED' });
  });

  it('sends Partly with the trimmed thank-you', async () => {
    renderScreen(<OutcomeQuestion requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Partly' }));
    await userEvent.type(screen.getByLabelText('Say thank you (optional)'), '  Thanks, Dee.  ');
    expect(screen.getByText('16 of 280 characters')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentBody()).toEqual({
      answer: 'PARTLY',
      thanks: 'Thanks, Dee.',
      expected_status: 'FULFILLED',
    });
  });

  it('sends No at once, without a thank-you', async () => {
    post.mockResolvedValue({
      data: { service_request_id: ID, status: 'IN_PROGRESS', replayed: false },
    });
    renderScreen(<OutcomeQuestion requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await userEvent.type(screen.getByLabelText('Say thank you (optional)'), 'Thanks');
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sentBody()).toEqual({ answer: 'NO', expected_status: 'FULFILLED' });
  });

  it('sends one answer with one Idempotency-Key on a same-tick double click of Send', async () => {
    renderScreen(<OutcomeQuestion requestId={ID} />);
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    const send = screen.getByRole('button', { name: 'Send' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const { headers } = (post.mock.calls[0] as [string, { headers: Record<string, string> }])[1];
    expect(headers['Idempotency-Key']).toEqual(expect.any(String));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('re-reads the request after a 409, since the status changed under the question', async () => {
    post.mockRejectedValue(new ApiError(409, 'STALE_STATE', 'x'));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    render(
      <QueryClientProvider client={queryClient}>
        <OutcomeQuestion requestId={ID} />
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.serviceRequests.all });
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

  it.each([
    ['Dee R.', 'You approved Dee R. If you change'],
    ['Dee', 'You approved Dee. If you change'],
    [null, 'You approved this helper. If you change'],
  ])('ends the approved sentence with one period for %s (N1)', (name, sentence) => {
    renderScreen(
      <ApproveHelper requestId={ID} helperName={name} approved viewerRole="REQUESTER" />,
    );
    const text = screen.getByText(/^You approved/).textContent?.replace(/\s+/g, ' ');
    expect(text).toContain(sentence);
    expect(text).not.toContain('..');
  });
});
