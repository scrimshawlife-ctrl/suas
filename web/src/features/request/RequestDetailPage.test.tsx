import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import RequestDetailPage from './RequestDetailPage';
import { renderScreen } from './test-utils';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { GET: get, POST: post } }));

const ID = '11111111-1111-4111-8111-111111111111';

function detail(viewer_role: 'REQUESTER' | 'ACCEPTER', overrides: Record<string, unknown> = {}) {
  return {
    service_request_id: ID,
    case_id: ID,
    category: 'FOOD',
    status: 'ACCEPTED',
    summary: 'Groceries',
    timing: null,
    meeting_place: 'Library steps',
    created_at: '2026-11-04T19:42:00.000Z',
    widened: false,
    county: 'SANTA_CLARA',
    counterpart_display_name: 'Marcus T.',
    destination: null,
    viewer_role,
    helper_approved: true,
    ...overrides,
  };
}

function backend(role: 'REQUESTER' | 'ACCEPTER', overrides: Record<string, unknown> = {}) {
  get.mockImplementation((path: string) => {
    if (path === '/api/v0/veterans/me') {
      return Promise.resolve({ data: { active_qrf: null, categories: [] } });
    }
    return Promise.resolve({ data: detail(role, overrides) });
  });
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('RequestDetailPage helper approval (R19.3)', () => {
  it('posts APPROVE with an idempotency key when the requester approves a waiting helper', async () => {
    backend('REQUESTER', { helper_approved: false });
    post.mockResolvedValue({ data: { service_request_id: ID, helper_approved: true } });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(post).toHaveBeenCalledTimes(1);
    const [path, options] = post.mock.calls[0] as [
      string,
      { params: unknown; body: unknown; headers: Record<string, string> },
    ];
    expect(path).toBe('/api/v0/service-requests/{id}/helper-approval');
    expect(options.params).toEqual({ path: { id: ID } });
    expect(options.body).toEqual({ decision: 'APPROVE' });
    expect(options.headers['Idempotency-Key']).toMatch(/\S/);
  });

  it('posts DECLINE with an idempotency key when the requester declines a waiting helper', async () => {
    backend('REQUESTER', { helper_approved: false });
    post.mockResolvedValue({ data: { service_request_id: ID, helper_approved: false } });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(post).toHaveBeenCalledTimes(1);
    const [path, options] = post.mock.calls[0] as [
      string,
      { body: unknown; headers: Record<string, string> },
    ];
    expect(path).toBe('/api/v0/service-requests/{id}/helper-approval');
    expect(options.body).toEqual({ decision: 'DECLINE' });
    expect(options.headers['Idempotency-Key']).toMatch(/\S/);
  });

  it('lets the requester decline an approved helper while the request is ACCEPTED', async () => {
    backend('REQUESTER', { helper_approved: true });
    post.mockResolvedValue({ data: { service_request_id: ID, helper_approved: false } });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await userEvent.click(await screen.findByRole('button', { name: "Decline Marcus T.'s help" }));
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    const [path, options] = post.mock.calls[0] as [
      string,
      { params: unknown; body: unknown; headers: Record<string, string> },
    ];
    expect(path).toBe('/api/v0/service-requests/{id}/helper-approval');
    expect(options.params).toEqual({ path: { id: ID } });
    expect(options.body).toEqual({ decision: 'DECLINE' });
    expect(options.headers['Idempotency-Key']).toMatch(/\S/);
  });

  it('sends a new idempotency key for a decline after an approve on the same page', async () => {
    // The request read answers unapproved until the first POST, approved after it.
    let approved = false;
    get.mockImplementation((path: string) =>
      path === '/api/v0/veterans/me'
        ? Promise.resolve({ data: { active_qrf: null, categories: [] } })
        : Promise.resolve({ data: detail('REQUESTER', { helper_approved: approved }) }),
    );
    post.mockImplementation((_path: string, options: { body: { decision: string } }) => {
      approved = options.body.decision === 'APPROVE';
      return Promise.resolve({ data: { service_request_id: ID, helper_approved: approved } });
    });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await userEvent.click(await screen.findByRole('button', { name: "Decline Marcus T.'s help" }));
    expect(post).toHaveBeenCalledTimes(2);
    const [first, second] = post.mock.calls.map(
      (call) => call[1] as { body: unknown; headers: Record<string, string> },
    ) as [
      { body: unknown; headers: Record<string, string> },
      { body: unknown; headers: Record<string, string> },
    ];
    expect(first.body).toEqual({ decision: 'APPROVE' });
    expect(second.body).toEqual({ decision: 'DECLINE' });
    expect(first.headers['Idempotency-Key']).toMatch(/\S/);
    expect(second.headers['Idempotency-Key']).toMatch(/\S/);
    expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key']);
  });

  it('renews the key after a decline, so the same decision for the next helper is a new request', async () => {
    // Same body twice: only the renewal after a success can tell the two DECLINEs apart.
    let declines = 0;
    get.mockImplementation((path: string) =>
      path === '/api/v0/veterans/me'
        ? Promise.resolve({ data: { active_qrf: null, categories: [] } })
        : Promise.resolve({
            data: detail('REQUESTER', {
              helper_approved: false,
              counterpart_display_name: declines === 0 ? 'Marcus T.' : 'Dee R.',
            }),
          }),
    );
    post.mockImplementation(() => {
      declines += 1;
      return Promise.resolve({ data: { service_request_id: ID, helper_approved: false } });
    });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await screen.findByText('Marcus T. offered to help. Do you want them to?');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await screen.findByText('Dee R. offered to help. Do you want them to?');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(post).toHaveBeenCalledTimes(2);
    const [first, second] = post.mock.calls.map(
      (call) => call[1] as { body: unknown; headers: Record<string, string> },
    ) as [
      { body: unknown; headers: Record<string, string> },
      { body: unknown; headers: Record<string, string> },
    ];
    expect(first.body).toEqual({ decision: 'DECLINE' });
    expect(second.body).toEqual({ decision: 'DECLINE' });
    expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key']);
  });

  it('offers no decline once the approved helper has started (IN_PROGRESS)', async () => {
    backend('REQUESTER', { status: 'IN_PROGRESS', helper_approved: true });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await screen.findByRole('heading', { name: 'What you sent' });
    expect(screen.queryByRole('button', { name: /^Decline/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });
});

describe('RequestDetailPage viewer role', () => {
  it('sends the person who accepted to the Serve case page', async () => {
    backend('ACCEPTER');
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await vi.waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent(`/serve/requests/${ID}`),
    );
  });

  it('keeps the requester on the status page', async () => {
    backend('REQUESTER');
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    expect(await screen.findByRole('heading', { name: 'Your request' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(`/requests/${ID}`);
  });
});

describe('RequestDetailPage missing request', () => {
  it('reads a malformed id (400) as not found, with no Try again', async () => {
    get.mockImplementation((path: string) =>
      path === '/api/v0/veterans/me'
        ? Promise.resolve({ data: { active_qrf: null, categories: [] } })
        : Promise.reject(new ApiError(400, 'VALIDATION_FAILED', 'Invalid id.')),
    );
    renderScreen(<RequestDetailPage />, '/requests/not-a-real-id', '/requests/:id');
    expect(
      await screen.findByRole('heading', { name: 'We could not find that request.' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});

describe('RequestDetailPage edit action and destination', () => {
  const open = (overrides: Record<string, unknown> = {}) => {
    backend('REQUESTER', overrides);
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
  };

  it.each(['SUBMITTED', 'TRIAGED', 'MATCHING'])('offers Edit request while %s', async (status) => {
    open({ status });
    expect(await screen.findByRole('button', { name: 'Edit request' })).toBeInTheDocument();
  });

  it.each(['ACCEPTED', 'FULFILLED', 'CANCELLED', 'EXPIRED', 'UNFULFILLABLE'])(
    'does not offer Edit request once %s',
    async (status) => {
      open({ status });
      await screen.findByRole('heading', { name: 'What you sent' });
      expect(screen.queryByRole('button', { name: 'Edit request' })).not.toBeInTheDocument();
    },
  );

  it('opens the edit form with the category fixed, and closes it on Cancel', async () => {
    open({ status: 'MATCHING' });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit request' }));
    expect(screen.getByLabelText('Short summary')).toHaveValue('Groceries');
    expect(screen.getByLabelText('What kind of help do you need?')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Short summary')).not.toBeInTheDocument();
  });

  it('shows "Going to" for a ride with a destination', async () => {
    open({ status: 'MATCHING', category: 'TRANSPORTATION', destination: 'Clinic on Main St' });
    expect(await screen.findByText('Going to')).toBeInTheDocument();
    expect(screen.getByText('Clinic on Main St')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Only you and the person who accepts this request see the meeting place and where you are going.',
      ),
    ).toBeInTheDocument();
  });

  it('has no "Going to" row without a destination', async () => {
    open({ status: 'MATCHING', category: 'TRANSPORTATION' });
    await screen.findByRole('heading', { name: 'What you sent' });
    expect(screen.queryByText('Going to')).not.toBeInTheDocument();
    expect(
      screen.getByText('Only you and the person who accepts this request see the meeting place.'),
    ).toBeInTheDocument();
  });
});

describe('RequestDetailPage report or block (R22.13)', () => {
  it('offers Report or block once someone has accepted', async () => {
    backend('REQUESTER');
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await userEvent.click(await screen.findByRole('button', { name: 'Report or block' }));
    expect(await screen.findByRole('dialog', { name: 'Report or block' })).toBeVisible();
  });

  it('offers nothing on a request nobody has accepted', async () => {
    backend('REQUESTER', {
      status: 'SUBMITTED',
      counterpart_display_name: null,
      accepted_at: null,
    });
    renderScreen(<RequestDetailPage />, `/requests/${ID}`, '/requests/:id');
    await screen.findByRole('heading', { name: 'Your request' });
    expect(screen.queryByRole('button', { name: 'Report or block' })).toBeNull();
  });
});
