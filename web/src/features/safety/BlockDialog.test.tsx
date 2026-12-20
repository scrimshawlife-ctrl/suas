import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { BlockDialog } from './BlockDialog';

/** R22.12: blocking is confirmed first and names the request, never the other person's id. */
const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const REQ = '33333333-3333-4333-8333-333333333333';

function renderBlock() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BlockDialog serviceRequestId={REQ} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

beforeEach(() => {
  client.POST.mockReset();
  client.POST.mockResolvedValue({ data: { block_id: 'b1', display_name: null, created_at: '' } });
});

describe('BlockDialog', () => {
  it('says what a block does, and Cancel sends nothing', async () => {
    const onClose = renderBlock();
    expect(screen.getByRole('dialog')).toHaveTextContent(
      "You won't see each other's requests or messages. They won't be told.",
    );
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(client.POST).not.toHaveBeenCalled();
  });

  it('blocks by the shared request and closes', async () => {
    const onClose = renderBlock();
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    const [path, init] = client.POST.mock.calls[0] as [string, { body: unknown }];
    expect(path).toBe('/api/v0/me/blocks');
    expect(init.body).toEqual({ service_request_id: REQ });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('stays open with a plain reason when the block fails', async () => {
    client.POST.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'No.'));
    const onClose = renderBlock();
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't find that request.");
    expect(onClose).not.toHaveBeenCalled();
  });
});
