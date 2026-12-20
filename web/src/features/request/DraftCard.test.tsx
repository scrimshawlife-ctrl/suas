import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/errors';
import { pacificDate } from '../../lib/pacific-date';
import type { IntakeDraft } from './api';
import { DraftCard } from './DraftCard';
import { fieldsFromDraft, type DraftEditor } from './draft-editor';
import { renderScreen } from './test-utils';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { POST: mocks.post } }));

/** A draft the assistant dated today, read before midnight Pacific. */
const draft: IntakeDraft = {
  draft_id: '33333333-3333-4333-8333-333333333333',
  status: 'DRAFT',
  category: 'PEER_SUPPORT',
  summary: 'Someone to talk to',
  timing: null,
  meeting_place: null,
  destination: null,
  needed_by_date: pacificDate(new Date()),
  needed_by_part: 'MORNING',
  service_request_id: null,
  created_at: '2026-12-19T00:00:00.000Z',
  updated_at: '2026-12-19T00:00:00.000Z',
  submitted_at: null,
};

function editorFor(saved: IntakeDraft): DraftEditor {
  return {
    fields: fieldsFromDraft(saved),
    change: () => undefined,
    save: () => Promise.resolve(saved),
    saveError: null,
  };
}

beforeEach(() => {
  mocks.post.mockReset();
});

describe('DraftCard needed-by (R22.2)', () => {
  it('shows the needed-by the draft already has', () => {
    renderScreen(<DraftCard draft={draft} editor={editorFor(draft)} />);
    expect(screen.getByLabelText('Needed by (optional)')).toHaveValue(draft.needed_by_date);
    expect(screen.getByLabelText('Time of day')).toHaveValue('MORNING');
  });

  it('marks the date field when submit answers 422 NEEDED_BY_OUT_OF_RANGE', async () => {
    // The day ended between the check in the browser and the submit.
    mocks.post.mockRejectedValue(
      new ApiError(422, 'NEEDED_BY_OUT_OF_RANGE', 'Choose a day from today to 14 days from now.'),
    );
    renderScreen(<DraftCard draft={draft} editor={editorFor(draft)} />);

    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));

    const date = screen.getByLabelText('Needed by (optional)');
    await waitFor(() => expect(date).toHaveAttribute('aria-invalid', 'true'));
    expect(date).toHaveAccessibleDescription(
      expect.stringContaining('Choose a day from today to 14 days from now.'),
    );
    expect(screen.getByTestId('where')).toHaveTextContent('/request');
  });
});
