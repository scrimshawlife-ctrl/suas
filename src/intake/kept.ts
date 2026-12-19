/**
 * R22.4 (SUAS-specs 0.15.0, D-093): whether the submitted draft kept what the Intake Assistant
 * proposed, for the `SERVICE_REQUEST_DRAFT_SUBMITTED` Audit Event. Field names and booleans
 * only, so the payload never carries the request's text or a date.
 */

import type { IntakeDraftFields } from './assistant.js';

export type KeptField =
  'category' | 'summary' | 'timing' | 'meeting_place' | 'destination' | 'needed_by';

export type KeptFields = { [K in KeptField]?: boolean };

/** Each comparable field as one value; `needed_by` joins the date and part so both must match. */
function comparable(fields: IntakeDraftFields): Record<KeptField, string | null> {
  return {
    category: fields.category,
    summary: fields.summary,
    timing: fields.timing,
    meeting_place: fields.meetingPlace,
    destination: fields.destination,
    needed_by:
      fields.neededByDate === null ? null : `${fields.neededByDate} ${fields.neededByPart ?? ''}`,
  };
}

/** One entry per field the model proposed (non-null); `null` when no proposal is stored. */
export function keptFields(
  proposal: IntakeDraftFields | null,
  submitted: IntakeDraftFields,
): KeptFields | null {
  if (proposal === null) return null;
  const proposed = comparable(proposal);
  const final = comparable(submitted);
  const kept: KeptFields = {};
  for (const field of Object.keys(proposed) as KeptField[]) {
    if (proposed[field] !== null) kept[field] = proposed[field] === final[field];
  }
  return kept;
}
