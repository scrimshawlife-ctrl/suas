import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../../api/errors';
import { Button } from '../../components/Button';
import { CrisisStrip } from '../../components/CrisisStrip';
import { Dialog } from '../../components/Dialog';
import { Select } from '../../components/Select';
import { TextArea } from '../../components/TextArea';
import { useSingleFlight } from '../../lib/single-flight';
import { refreshAfterBlockChange, useFileReport, type ReportReason } from './api';

/** R22.13 (f), the contributor's call: the screen promises no reply and points at crisis help. */
export const REPORT_NOTICE =
  'SUAS has no review team during early access. The people who run the service read reports and may suspend an account. If you are in danger, use the crisis options above.';
export const BLOCKED_LINE = "You won't see each other's requests or messages.";
const NOTE_MAX = 500;

const REASONS: readonly { value: ReportReason; label: string }[] = [
  { value: 'HARASSMENT', label: 'Harassment' },
  { value: 'THREAT', label: 'Threat' },
  { value: 'SCAM_OR_MONEY', label: 'Scam or money' },
  { value: 'UNSAFE_MEETING', label: 'Unsafe meeting' },
  { value: 'INAPPROPRIATE', label: 'Inappropriate' },
  { value: 'OTHER', label: 'Something else' },
];

/** The chat message a report was opened from; the server copies its text into the report. */
export interface ReportedMessage {
  chat_message_id: string;
  body: string;
}

function reportErrorText(error: unknown): string {
  if (isApiError(error)) {
    if (error.status === 429) {
      return 'You have sent the most reports allowed today. If you are in danger, use the crisis options.';
    }
    if (error.status === 404) return "We couldn't find that request or message.";
  }
  return 'Your report was not sent. Try again.';
}

export interface ReportDialogProps {
  serviceRequestId: string;
  message?: ReportedMessage | undefined;
  onClose: () => void;
}

/** Reports the other party of a shared request, and blocks them too unless "Also block" is unticked. */
export function ReportDialog({ serviceRequestId, message, onClose }: ReportDialogProps) {
  const report = useFileReport();
  const queryClient = useQueryClient();
  const flight = useSingleFlight();
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [note, setNote] = useState('');
  const [alsoBlock, setAlsoBlock] = useState(true);
  const [errors, setErrors] = useState<{ reason?: string; note?: string }>({});
  const [sent, setSent] = useState<{ blocked: boolean } | null>(null);

  const close = () => {
    if (report.isPending) return;
    if (sent?.blocked) void refreshAfterBlockChange(queryClient);
    onClose();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = note.trim();
    const found = {
      ...(reason === '' ? { reason: 'Choose a reason.' } : {}),
      ...(trimmed === '' ? { note: 'Say what happened.' } : {}),
    };
    setErrors(found);
    if (reason === '' || trimmed === '') return;
    const body = {
      service_request_id: serviceRequestId,
      reason,
      note: trimmed,
      ...(message ? { chat_message_id: message.chat_message_id } : {}),
      also_block: alsoBlock,
    };
    flight(() =>
      report.mutateAsync(body, { onSuccess: () => setSent({ blocked: body.also_block }) }),
    );
  };

  return (
    <Dialog
      open
      onClose={close}
      title={message ? 'Report this message' : 'Report this person'}
      phoneFullScreen
    >
      {/* shrink-0: the dialog panel is a scrolling flex column, which would clip the strip. */}
      <div className="shrink-0 overflow-hidden rounded-8">
        <CrisisStrip />
      </div>
      {sent ? (
        <>
          <div role="status" className="flex flex-col gap-2">
            <p className="font-bold">Report sent.</p>
            {sent.blocked ? <p>{BLOCKED_LINE}</p> : null}
          </div>
          <div className="flex">
            <Button onClick={close}>Done</Button>
          </div>
        </>
      ) : (
        <form noValidate onSubmit={submit} className="flex flex-col gap-4">
          <p>{REPORT_NOTICE}</p>
          {message ? (
            <div className="flex flex-col gap-2">
              <p className="font-bold">This message will be included.</p>
              <blockquote className="rounded-8 border-l-4 border-line bg-mist px-4 py-3 break-words whitespace-pre-wrap">
                {message.body}
              </blockquote>
            </div>
          ) : null}
          <Select
            label="Reason"
            placeholder="Choose a reason"
            options={REASONS}
            value={reason}
            error={errors.reason}
            onValueChange={(value) => {
              setReason(value);
              setErrors((current) => ({ ...current, reason: undefined }));
            }}
          />
          <TextArea
            label="What happened?"
            maxLength={NOTE_MAX}
            value={note}
            error={errors.note}
            helper={`${String(note.length)} of ${String(NOTE_MAX)} characters`}
            onChange={(event) => {
              setNote(event.target.value);
              setErrors((current) => ({ ...current, note: undefined }));
            }}
          />
          <label className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              className="size-6 shrink-0 accent-service-blue"
              checked={alsoBlock}
              onChange={(event) => setAlsoBlock(event.target.checked)}
            />
            Also block this person
          </label>
          {report.isError ? (
            <p role="alert" className="font-bold">
              {reportErrorText(report.error)}
            </p>
          ) : null}
          {/* Phones: the actions stick to the screen's bottom edge (over the panel's 20 px
              padding) while the form scrolls under them. */}
          <div className="flex flex-wrap gap-3 max-sm:sticky max-sm:-bottom-5 max-sm:border-t max-sm:border-line max-sm:bg-card max-sm:py-4">
            <Button type="submit" disabled={report.isPending}>
              {report.isPending ? 'Sending…' : 'Send report'}
            </Button>
            <Button type="button" variant="secondary" onClick={close} disabled={report.isPending}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
