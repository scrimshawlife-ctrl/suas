/**
 * Operations evidence read by the people who run the service (released in SUAS-specs 0.20.0,
 * R22.16): counts only, never a person's data.
 */

export {
  countNeededByEvidence,
  EVIDENCE_ACTIONS,
  EvidenceRefusedError,
  isEvidenceAction,
  type EvidenceAction,
  type EvidenceArguments,
  type KeptCount,
  type NeededByEvidenceCounts,
} from './needed-by-counts.js';
