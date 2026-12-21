/**
 * Report and block (released in SUAS-specs 0.18.0, R22.12 to R22.14): blocks, reports and the
 * operator's actions on them, behind one small interface. The rest of the system meets a block
 * only through `blockSql`.
 */

export { blockSql, isBlockedEitherWay } from './block-sql.js';
export {
  blockUser,
  listBlocks,
  unblockUser,
  type BlockSummary,
  type BlockUserInput,
  type BlockUserResult,
} from './blocks.js';
export { notifyReleasedRequesters, type ReleasedHold } from './holds.js';
export { resolveOtherParty } from './parties.js';
export {
  isModerationAction,
  MODERATION_ACTIONS,
  ModerationRefusedError,
  operatorActorId,
  operatorName,
  runModerationAction,
  type ModerationAction,
  type ModerationArguments,
} from './operator.js';
export {
  fileReport,
  REPORT_NOTE_MAX,
  REPORT_RATE_LIMIT,
  REPORT_REASONS,
  type FileReportInput,
  type FileReportResult,
  type ReportReason,
} from './reports.js';
