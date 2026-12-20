import { isApiError } from '../../api/errors';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useSingleFlight } from '../../lib/single-flight';
import { useBlock } from './api';

function blockErrorText(error: unknown): string {
  if (isApiError(error) && error.status === 404) return "We couldn't find that request.";
  return 'The block did not go through. Try again.';
}

export interface BlockDialogProps {
  serviceRequestId: string;
  onClose: () => void;
}

/** Confirms a block of the other party of a shared request (R22.12); it is silent to them. */
export function BlockDialog({ serviceRequestId, onClose }: BlockDialogProps) {
  const block = useBlock();
  const flight = useSingleFlight();
  return (
    <ConfirmDialog
      open
      title="Block this person?"
      confirmLabel="Block"
      cancelLabel="Cancel"
      pending={block.isPending}
      error={block.isError ? blockErrorText(block.error) : undefined}
      onConfirm={() =>
        flight(() =>
          block.mutateAsync({ service_request_id: serviceRequestId }, { onSuccess: onClose }),
        )
      }
      onClose={onClose}
    >
      <p>{"You won't see each other's requests or messages. They won't be told."}</p>
    </ConfirmDialog>
  );
}
