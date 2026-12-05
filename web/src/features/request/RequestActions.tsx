import { useId, useMemo, useState } from 'react';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { useSingleFlight } from '../../lib/single-flight';
import { useHelperApproval, useRequestCommand } from './api';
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

/** "Confirm it's done": the requester says the need was met (CONFIRM, FULFILLED only). */
export function ConfirmDone({ requestId }: { requestId: string }) {
  const confirm = useRequestCommand(requestId, 'CONFIRM');
  const flight = useSingleFlight();
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        <Button disabled={confirm.isPending} onClick={() => flight(() => confirm.mutateAsync())}>
          {confirm.isPending ? 'Confirming…' : "Confirm it's done"}
        </Button>
      </div>
      {confirm.isError ? <p role="alert">{requestErrorMessage(confirm.error)}</p> : null}
    </div>
  );
}

/**
 * R19.3: the requester approves or declines the person who accepted. Until they approve, that
 * helper sees no meeting place, destination or name and cannot start. Decline reopens the request.
 */
export function ApproveHelper({
  requestId,
  helperName,
}: {
  requestId: string;
  helperName: string | null | undefined;
}) {
  const decide = useHelperApproval(requestId);
  const flight = useSingleFlight();
  const who = helperName ?? 'This helper';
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
