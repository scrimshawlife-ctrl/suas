import { useId, useMemo, useState } from 'react';
import { Button } from '../../components/Button';
import type { Schemas } from '../../api/types';
import { Dialog } from '../../components/Dialog';
import { TextArea } from '../../components/TextArea';
import { useSingleFlight } from '../../lib/single-flight';
import { useAnswerOutcome, useHelperApproval, useRequestCommand, type ViewerRole } from './api';
import { requestErrorMessage } from './errors';

/**
 * "Cancel request" and its confirmation. "Keep request active" is the default focus, so a
 * stray Enter never drops a request (QrfStates board).
 */
export function CancelRequest({ requestId }: { requestId: string }) {
  const [open, setOpen] = useState(false);
  const keepId = useId();
  // Button does not forward a ref, so the dialog is handed a ref-shaped lookup by id.
  const keepRef = useMemo(
    () => ({
      get current() {
        return document.getElementById(keepId);
      },
    }),
    [keepId],
  );
  const cancel = useRequestCommand(requestId, 'CANCEL');
  const flight = useSingleFlight();

  const close = () => {
    if (!cancel.isPending) setOpen(false);
  };
  const confirm = () => {
    flight(() => cancel.mutateAsync(undefined, { onSuccess: () => setOpen(false) }));
  };

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Cancel request
      </Button>
      <Dialog open={open} onClose={close} title="Cancel this request?" initialFocusRef={keepRef}>
        <p>Canceling stops SUAS from seeking additional support for this request.</p>
        <p>
          It does not cancel services that you have already arranged directly with another provider.
        </p>
        {cancel.isError ? <p role="alert">{requestErrorMessage(cancel.error)}</p> : null}
        <div className="mt-1.5 flex flex-wrap gap-2.5">
          <Button id={keepId} onClick={close}>
            Keep request active
          </Button>
          <Button variant="secondary" onClick={confirm} disabled={cancel.isPending}>
            {cancel.isPending ? 'Canceling…' : 'Cancel request'}
          </Button>
        </div>
      </Dialog>
    </>
  );
}

/** Matches `thanks` max(280) on the answer-outcome route. */
const THANKS_MAX = 280;

/**
 * R22.10, the outcome check, in place of "Confirm it's done" on a FULFILLED request. No is sent at
 * once; Yes and Partly first offer an optional thank-you, sent trimmed and left out when empty.
 */
export function OutcomeQuestion({ requestId }: { requestId: string }) {
  const answer = useAnswerOutcome(requestId);
  const flight = useSingleFlight();
  const [choice, setChoice] = useState<'YES' | 'PARTLY' | null>(null);
  const [thanks, setThanks] = useState('');
  const send = (body: Schemas['AnswerOutcomeRequest']) =>
    flight(() => answer.mutateAsync({ ...body, expected_status: 'FULFILLED' }));
  const sendChoice = () => {
    if (choice === null) return;
    const trimmed = thanks.trim();
    send(trimmed === '' ? { answer: choice } : { answer: choice, thanks: trimmed });
  };
  const pick = (value: 'YES' | 'PARTLY') => (
    <Button
      variant={choice === value ? 'primary' : 'secondary'}
      aria-pressed={choice === value}
      disabled={answer.isPending}
      onClick={() => setChoice(value)}
    >
      {value === 'YES' ? 'Yes' : 'Partly'}
    </Button>
  );

  return (
    <div className="flex flex-col gap-3 rounded-8 bg-mist px-4.5 py-4">
      <p className="font-bold">Did you get the help?</p>
      <div className="flex flex-wrap gap-2.5">
        {pick('YES')}
        {pick('PARTLY')}
        <Button
          variant="secondary"
          disabled={answer.isPending}
          onClick={() => send({ answer: 'NO' })}
        >
          No
        </Button>
      </div>
      {choice !== null ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            sendChoice();
          }}
        >
          <TextArea
            label="Say thank you (optional)"
            rows={3}
            maxLength={THANKS_MAX}
            value={thanks}
            onChange={(event) => setThanks(event.target.value)}
            helper={`${String(thanks.length)} of ${String(THANKS_MAX)} characters`}
          />
          <div>
            <Button type="submit" disabled={answer.isPending}>
              {answer.isPending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </form>
      ) : null}
      {answer.isError ? <p role="alert">{requestErrorMessage(answer.error)}</p> : null}
    </div>
  );
}

/** Ends a sentence on a name without doubling its own final period ("Helper H."). */
function endSentence(name: string): string {
  return name.endsWith('.') ? name : `${name}.`;
}

/**
 * R19.3: the requester approves or declines the person who accepted. Until they approve, that
 * helper sees no meeting place, destination or name and cannot start. Decline reopens the request.
 * Shown to the requester only; anyone else (or an unknown role) sees nothing.
 */
export function ApproveHelper({
  requestId,
  helperName,
  approved,
  viewerRole,
}: {
  requestId: string;
  helperName: string | null | undefined;
  approved: boolean;
  viewerRole: ViewerRole | undefined;
}) {
  const decide = useHelperApproval(requestId, viewerRole);
  const flight = useSingleFlight();
  const who = helperName ?? 'This helper';
  if (viewerRole !== 'REQUESTER') return null;
  if (approved) {
    // R19.3 (D-069, released in SUAS-specs 0.12.0): an approved helper can still be declined until
    // they start; the owner has not confirmed this (0.12.0 manifest "Before the tag" item 5).
    return (
      <div className="flex flex-col gap-2.5 rounded-8 bg-mist px-4.5 py-4">
        <p>
          You approved {endSentence(helperName ?? 'this helper')} If you change your mind before
          they start, you can still decline them. Declining puts your request back on the open list.
        </p>
        <div className="flex flex-wrap gap-2.5">
          <Button
            variant="secondary"
            disabled={decide.isPending}
            onClick={() => flight(() => decide.mutateAsync('DECLINE'))}
          >
            {decide.isPending
              ? 'Declining…'
              : helperName
                ? `Decline ${helperName}'s help`
                : 'Decline this helper'}
          </Button>
        </div>
        {decide.isError ? <p role="alert">{requestErrorMessage(decide.error)}</p> : null}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2.5 rounded-8 bg-mist px-4.5 py-4">
      <p className="font-bold">{who} offered to help. Do you want them to?</p>
      <p className="text-16 text-slate">
        Approving shares where to meet with them. Declining puts your request back on the open list.
      </p>
      <div className="flex flex-wrap gap-2.5">
        <Button
          disabled={decide.isPending}
          onClick={() => flight(() => decide.mutateAsync('APPROVE'))}
        >
          {decide.isPending && decide.variables === 'APPROVE' ? 'Approving…' : 'Approve'}
        </Button>
        <Button
          variant="secondary"
          disabled={decide.isPending}
          onClick={() => flight(() => decide.mutateAsync('DECLINE'))}
        >
          {decide.isPending && decide.variables === 'DECLINE' ? 'Declining…' : 'Decline'}
        </Button>
      </div>
      {decide.isError ? <p role="alert">{requestErrorMessage(decide.error)}</p> : null}
    </div>
  );
}
