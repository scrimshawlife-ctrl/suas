/**
 * R22.4 (SUAS-specs 0.15.0): which fields the model proposed and whether the submitted draft kept
 * them. Booleans only, so the Audit Event never carries text or a date.
 */

import { describe, expect, it } from 'vitest';
import { EMPTY_DRAFT_FIELDS, type IntakeDraftFields } from '../../src/intake/assistant.js';
import { keptFields } from '../../src/intake/kept.js';

const proposal: IntakeDraftFields = {
  category: 'TRANSPORTATION',
  summary: 'Ride to the VA clinic',
  timing: 'Thursday morning',
  meetingPlace: 'Front of the library',
  destination: 'VA clinic',
  neededByDate: '2026-12-24',
  neededByPart: 'MORNING',
};

describe('keptFields', () => {
  it('marks every proposed field kept when nothing changed', () => {
    expect(keptFields(proposal, proposal)).toEqual({
      category: true,
      summary: true,
      timing: true,
      meeting_place: true,
      destination: true,
      needed_by: true,
    });
  });

  it('marks each changed field false', () => {
    const submitted: IntakeDraftFields = {
      category: 'FOOD',
      summary: 'Groceries',
      timing: null,
      meetingPlace: 'Corner of Elm and 3rd',
      destination: null,
      neededByDate: '2026-12-25',
      neededByPart: 'MORNING',
    };
    expect(keptFields(proposal, submitted)).toEqual({
      category: false,
      summary: false,
      timing: false,
      meeting_place: false,
      destination: false,
      needed_by: false,
    });
  });

  it('counts the same date with a different part as changed', () => {
    expect(keptFields(proposal, { ...proposal, neededByPart: 'EVENING' })?.needed_by).toBe(false);
  });

  it('leaves out each field the model proposed as null', () => {
    const partial: IntakeDraftFields = {
      ...EMPTY_DRAFT_FIELDS,
      category: 'FOOD',
      summary: 'Groceries',
    };
    expect(keptFields(partial, { ...partial, timing: 'Friday' })).toEqual({
      category: true,
      summary: true,
    });
  });

  it('is null when no proposal is stored', () => {
    expect(keptFields(null, proposal)).toBeNull();
  });
});
