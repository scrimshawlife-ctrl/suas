/**
 * The Intake Assistant's two model tools and their input validation
 * (V1_PROJECT_PLAN.md §2.1: "Exactly two model tools").
 *
 * The tool list handed to the model and the names the executor accepts both come
 * from `INTAKE_TOOL_NAMES`, so a third tool cannot be added in one place only.
 */

import { z } from 'zod';
import {
  DESTINATION_MAX,
  MEETING_PLACE_MAX,
  NEEDED_BY_PARTS,
  neededByDateSchema,
  neededByPartSchema,
  type ServiceCategory,
} from '../coordination/index.js';
import type { ModelToolDefinition } from '../inference/index.js';

/** Categories the Intake Assistant may draft. Anything else is "not available yet". */
export const INTAKE_CATEGORIES = [
  'FOOD',
  'TRANSPORTATION',
  'SHELTER',
  'PEER_SUPPORT',
] as const satisfies readonly ServiceCategory[];
export type IntakeCategory = (typeof INTAKE_CATEGORIES)[number];

export const INTAKE_TOOL_NAMES = ['search_resources', 'draft_service_request'] as const;
export type IntakeToolName = (typeof INTAKE_TOOL_NAMES)[number];

export const SUMMARY_MAX = 280;
export const TIMING_MAX = 120;
export const KEYWORDS_MAX = 100;

export const searchResourcesInput = z
  .object({
    category: z.enum(INTAKE_CATEGORIES).optional(),
    keywords: z.string().trim().min(1).max(KEYWORDS_MAX).optional(),
    // True when the Veteran's need is not one of the four categories. The server then
    // shows its own "not available yet" notice instead of relying on model wording.
    outside_categories: z.boolean().optional(),
  })
  .strict();
export type SearchResourcesInput = z.infer<typeof searchResourcesInput>;

/** The fields the Veteran may edit on a draft. Shared with the edit route. */
export const draftDetailsInput = z
  .object({
    summary: z.string().trim().min(1).max(SUMMARY_MAX),
    timing: z.string().trim().min(1).max(TIMING_MAX).optional(),
    meeting_place: z.string().trim().min(1).max(MEETING_PLACE_MAX).optional(),
    destination: z.string().trim().min(1).max(DESTINATION_MAX).optional(),
    // R22.2: a Pacific date and part of day, set together (checked where the request is made).
    needed_by_date: neededByDateSchema.optional(),
    needed_by_part: neededByPartSchema.optional(),
  })
  .strict();

export const draftServiceRequestInput = draftDetailsInput
  .extend({ category: z.enum(INTAKE_CATEGORIES) })
  .strict();

export function isIntakeCategory(value: unknown): value is IntakeCategory {
  return typeof value === 'string' && (INTAKE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * R22.3 (SUAS-specs 0.15.0, D-092): two optional arguments on the draft tool, offered only when
 * `SUAS_INTAKE_NEEDED_BY_EXTRACTION` is enabled. The assistant drops a missing or bad proposal.
 */
const NEEDED_BY_PROPERTIES = {
  needed_by_date: {
    type: 'string',
    description:
      'The day the Veteran needs it, as YYYY-MM-DD, counted from the date given before their ' +
      "message. Only when they name a day or a relative day ('Thursday', 'tomorrow'). Leave it " +
      "out for 'soon', 'this week' or 'whenever'.",
  },
  needed_by_part: {
    type: 'string',
    enum: [...NEEDED_BY_PARTS],
    description: 'Part of that day; ANY_TIME if they named none. Only with needed_by_date.',
  },
} as const;

const SEARCH_RESOURCES_TOOL = {
  name: 'search_resources' satisfies IntakeToolName,
  description:
    'Read-only search of published Resources. Optionally filter by category and by words that ' +
    'appear in the service name or eligibility text. Returns at most five Resources.',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: [...INTAKE_CATEGORIES] },
      keywords: {
        type: 'string',
        maxLength: KEYWORDS_MAX,
        description:
          "Two or three plain words for the need, for example 'job resume' or 'dentist'.",
      },
      outside_categories: {
        type: 'boolean',
        description:
          'Set true when the Veteran needs something that is not one of the four categories.',
      },
    },
    additionalProperties: false,
  },
} satisfies ModelToolDefinition;

const DRAFT_SERVICE_REQUEST_TOOL = {
  name: 'draft_service_request' satisfies IntakeToolName,
  description:
    "Create or replace the Veteran's draft request. The Veteran reviews and submits it; " +
    'this does not submit anything.',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: [...INTAKE_CATEGORIES] },
      summary: { type: 'string', maxLength: SUMMARY_MAX },
      timing: {
        type: 'string',
        maxLength: TIMING_MAX,
        description:
          "When the Veteran needs it, in their own words (for example 'tomorrow morning' or " +
          "'by Friday'). Leave it out only if they gave no time.",
      },
      meeting_place: {
        type: 'string',
        maxLength: MEETING_PLACE_MAX,
        description:
          'Where to meet, such as a public place or a pickup spot, if the Veteran said. ' +
          'Needed for FOOD, TRANSPORTATION and SHELTER. Do not guess one.',
      },
      destination: {
        type: 'string',
        maxLength: DESTINATION_MAX,
        description:
          'Where a ride is going, for TRANSPORTATION only, if the Veteran said. Do not guess one.',
      },
    },
    required: ['category', 'summary'],
    additionalProperties: false,
  },
} satisfies ModelToolDefinition;

/** The two tools; `neededBy` adds the needed-by arguments to `draft_service_request` (R22.3). */
export function intakeTools(options: { neededBy: boolean }): readonly ModelToolDefinition[] {
  return [
    SEARCH_RESOURCES_TOOL,
    {
      ...DRAFT_SERVICE_REQUEST_TOOL,
      inputSchema: {
        ...DRAFT_SERVICE_REQUEST_TOOL.inputSchema,
        properties: {
          ...DRAFT_SERVICE_REQUEST_TOOL.inputSchema.properties,
          ...(options.neededBy ? NEEDED_BY_PROPERTIES : {}),
        },
      },
    },
  ];
}

/** The tool list with needed-by off, for callers that do not offer it. */
export const INTAKE_TOOLS: readonly ModelToolDefinition[] = intakeTools({ neededBy: false });
