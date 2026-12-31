import { StrictMode } from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { renderScreen } from '../request/test-utils';
import CheckInPage from './CheckInPage';
import { EXPIRED_TEXT, INCOMPLETE_TEXT, NOT_A_DIAGNOSIS } from './check-in-result';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn() }));
vi.mock('../../api/client', () => ({ api: client }));

const checkIn = {
  check_in_id: 'c1',
  questionnaire_version: 'qv-001',
  status: 'STARTED',
  completed_at: null,
  questions: [
    {
      question_id: 'q1',
      question_key: 'one',
      prompt: 'First question?',
      dimension: null,
      required: true,
      options: [
        { answer_option_id: 'o1a', option_key: 'A', label: 'Option one A' },
        { answer_option_id: 'o1b', option_key: 'B', label: 'Option one B' },
      ],
    },
    {
      question_id: 'q2',
      question_key: 'two',
      prompt: 'Second question?',
      dimension: null,
      required: false,
      options: [{ answer_option_id: 'o2a', option_key: 'A', label: 'Option two A' }],
    },
  ],
};

function completed(over: Record<string, unknown> = {}) {
  return {
    check_in_id: 'c1',
    questionnaire_version: 'qv-001',
    status: 'COMPLETED',
    completed_at: '2026-11-05T00:00:00Z',
    incomplete: false,
    already_completed: false,
    support_signal: null,
    support_case: null,
    ...over,
  };
}

/** `resumable` is the unfinished Check-In the list returns, or null for none. */
function route(complete: unknown, resumable: unknown = null, answered: string[] = []) {
  let starts = 0;
  client.GET.mockImplementation((path: string) => {
    if (path === '/api/v0/check-ins') {
      return Promise.resolve({ data: { check_ins: resumable ? [resumable] : [] } });
    }
    if (path === '/api/v0/check-ins/{id}') {
      return Promise.resolve({ data: { ...checkIn, answered_question_ids: answered } });
    }
    return Promise.reject(new Error(`unexpected ${path}`));
  });
  client.POST.mockImplementation((path: string) => {
    if (path === '/api/v0/check-ins') {
      starts += 1;
      return Promise.resolve({ data: { ...checkIn, check_in_id: `c${starts}` } });
    }
    if (path === '/api/v0/check-ins/{id}/responses') return Promise.resolve({ data: {} });
    if (path === '/api/v0/check-ins/{id}/commands/complete')
      return Promise.resolve({ data: complete });
    return Promise.reject(new Error(`unexpected ${path}`));
  });
}

function renderPage(strict = false) {
  const user = userEvent.setup();
  const page = <CheckInPage />;
  renderScreen(strict ? <StrictMode>{page}</StrictMode> : page, '/check-in');
  return user;
}

function startCalls() {
  return client.POST.mock.calls.filter(([p]) => p === '/api/v0/check-ins');
}

async function answerBoth(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByLabelText('Option one B'));
  await user.click(screen.getByRole('button', { name: 'Save answer' }));
  await user.click(await screen.findByLabelText('Option two A'));
  await user.click(screen.getByRole('button', { name: 'Save answer' }));
}

beforeEach(() => {
  client.GET.mockReset();
  client.POST.mockReset();
  window.scrollTo = vi.fn();
});

describe('CheckInPage', () => {
  it('starts, saves each answer, completes, and shows the neutral result', async () => {
    route(completed({ support_signal: { support_signal_id: 's1', level: 'YELLOW' } }));
    const user = renderPage();

    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Save and finish later' })).toHaveAttribute(
      'href',
      '/home',
    );
    expect(screen.queryByText(/start a new Check-In next time/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Leave Check-In' })).toBeNull();
    expect(screen.getByText(NOT_A_DIAGNOSIS)).toBeVisible();

    await user.click(screen.getByLabelText('Option one B'));
    await user.click(screen.getByRole('button', { name: 'Save answer' }));
    expect(await screen.findByText('Question 2 of 2')).toBeInTheDocument();
    expect(client.POST).toHaveBeenCalledWith('/api/v0/check-ins/{id}/responses', {
      params: { path: { id: 'c1' } },
      body: { question_id: 'q1', answer_option_id: 'o1b' },
    });
    // Focus lands on the labelled question heading, not on a bare container.
    expect(screen.getByRole('heading', { name: 'Second question?' })).toHaveFocus();

    await user.click(screen.getByLabelText('Option two A'));
    await user.click(screen.getByRole('button', { name: 'Save answer' }));

    const heading = await screen.findByRole('heading', { name: 'Thank you for checking in.' });
    expect(heading).toHaveFocus();
    expect(screen.getByText('Your answers are saved.')).toBeVisible();
    expect(screen.queryByText('Need help right now?')).toBeNull();
    expect(client.POST).toHaveBeenCalledWith('/api/v0/check-ins/{id}/commands/complete', {
      params: { path: { id: 'c1' } },
    });
  });

  it('saves an answer once on a same-tick double click on Save answer', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    const save = screen.getByRole('button', { name: 'Save answer' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(await screen.findByText('Question 2 of 2')).toBeInTheDocument();
    const saves = client.POST.mock.calls.filter(([p]) => p === '/api/v0/check-ins/{id}/responses');
    expect(saves).toHaveLength(1);
  });

  it('goes back with Previous question and keeps the earlier answer selected', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    await user.click(screen.getByRole('button', { name: 'Save answer' }));
    await user.click(await screen.findByRole('button', { name: 'Previous question' }));
    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
    expect(screen.getByLabelText('Option one B')).toBeChecked();
  });

  it('adds the crisis panel for RED and says nothing about alerts or the answers', async () => {
    route(completed({ support_signal: { support_signal_id: 's1', level: 'RED' } }));
    const user = renderPage();
    await answerBoth(user);

    expect(await screen.findByText('Thank you for checking in.')).toBeInTheDocument();
    expect(screen.getByText('Need help right now?')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
    expect(screen.getByRole('link', { name: 'Call or text 988' })).toHaveAttribute(
      'href',
      'tel:988',
    );
    expect(screen.queryByText(/trusted contact|alert/i)).toBeNull();
    expect(screen.queryByText(/suggest|need support/i)).toBeNull();
  });

  it('offers a fresh Check-In when the server ended this one as incomplete', async () => {
    route(completed({ status: 'INCOMPLETE', incomplete: true }));
    const user = renderPage();
    await answerBoth(user);

    expect(await screen.findByText(INCOMPLETE_TEXT)).toBeInTheDocument();
    expect(startCalls()).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(startCalls()).toHaveLength(2));
    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
    expect(screen.queryByText(INCOMPLETE_TEXT)).toBeNull();
  });

  it('says a Check-In past its window expired and offers a fresh one (SUPPORT-4)', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    client.POST.mockRejectedValueOnce(
      new ApiError(409, 'ILLEGAL_TRANSITION', 'started more than 24 hours ago'),
    );
    await user.click(screen.getByRole('button', { name: 'Save answer' }));

    const heading = await screen.findByRole('heading', { name: EXPIRED_TEXT });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent(EXPIRED_TEXT);
    expect(screen.queryByText(/Check your connection/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(startCalls()).toHaveLength(2));
    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
  });

  it('starts once when "Try again" after a failed start is double-clicked', async () => {
    route(completed());
    // The first start fails; later calls fall through to the routed implementation.
    client.POST.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'down'));
    renderPage();
    const retry = await screen.findByRole('button', { name: /try again/i });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
    expect(startCalls()).toHaveLength(2);
  });

  it.each([
    [422, 'UNPROCESSABLE'],
    [400, 'VALIDATION_FAILED'],
  ])(
    'says Check-Ins are unavailable, not that the input is wrong, when the start gets %i',
    async (status, code) => {
      // STAGING answered 422 "No published questionnaire version exists" (CHECKINS.md §5).
      // Starting sends no input, so the person must not be told to fix what they entered.
      route(completed());
      client.POST.mockRejectedValueOnce(new ApiError(status, code, 'refused'));
      renderPage();
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Check-Ins are not available right now. Try again later.');
      expect(alert).not.toHaveTextContent('needs another look');
    },
  );

  it('starts a new Check-In exactly once when none is unfinished', async () => {
    route(completed());
    renderPage(true);
    expect(await screen.findByText('Question 1 of 2')).toBeInTheDocument();
    expect(startCalls()).toHaveLength(1);
    expect(client.GET).toHaveBeenCalledWith('/api/v0/check-ins', {
      params: { query: { status: 'IN_PROGRESS' } },
    });
    expect(client.GET).not.toHaveBeenCalledWith('/api/v0/check-ins/{id}', expect.anything());
  });

  it('resumes at the first unanswered question without starting another', async () => {
    route(completed(), checkIn, ['q1']);
    const user = renderPage();

    expect(await screen.findByText('Question 2 of 2')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Second question?' })).toBeVisible();
    expect(client.GET).toHaveBeenCalledWith('/api/v0/check-ins/{id}', {
      params: { path: { id: 'c1' } },
    });
    expect(startCalls()).toHaveLength(0);

    await user.click(screen.getByLabelText('Option two A'));
    await user.click(screen.getByRole('button', { name: 'Save answer' }));
    expect(await screen.findByText('Thank you for checking in.')).toBeInTheDocument();
    expect(startCalls()).toHaveLength(0);
  });

  it('Save and finish later leaves for Home with the saved answers kept', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    await user.click(screen.getByRole('button', { name: 'Save answer' }));
    await user.click(await screen.findByRole('link', { name: 'Save and finish later' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/home');
    expect(client.POST).not.toHaveBeenCalledWith(
      '/api/v0/check-ins/{id}/commands/complete',
      expect.anything(),
    );
  });

  it('Save and finish later saves an answer picked but not yet saved, then leaves', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    await user.click(screen.getByRole('link', { name: 'Save and finish later' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/home'));
    expect(client.POST).toHaveBeenCalledWith('/api/v0/check-ins/{id}/responses', {
      params: { path: { id: 'c1' } },
      body: { question_id: 'q1', answer_option_id: 'o1b' },
    });
  });

  it('lets a modified click on Save and finish later follow the link without saving', async () => {
    route(completed());
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    const link = screen.getByRole('link', { name: 'Save and finish later' });
    // fireEvent returns false only when a handler called preventDefault.
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(client.POST).not.toHaveBeenCalledWith(
      '/api/v0/check-ins/{id}/responses',
      expect.anything(),
    );
  });

  it('stays on the question when that save fails', async () => {
    route(completed());
    client.POST.mockImplementation((path: string) =>
      path === '/api/v0/check-ins'
        ? Promise.resolve({ data: checkIn })
        : Promise.reject(new ApiError(500, 'INTERNAL', 'x')),
    );
    const user = renderPage();
    await user.click(await screen.findByLabelText('Option one B'));
    await user.click(screen.getByRole('link', { name: 'Save and finish later' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/check-in');
  });
});
