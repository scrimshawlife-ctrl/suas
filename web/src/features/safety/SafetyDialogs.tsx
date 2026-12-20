import { useState } from 'react';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { cn } from '../../lib/cn';
import { BlockDialog } from './BlockDialog';
import { ReportDialog, type ReportedMessage } from './ReportDialog';

/** Which report-or-block dialog is open: the chooser, the report form or the block confirm. */
export type SafetyStep =
  { kind: 'choose' } | { kind: 'report'; message?: ReportedMessage } | { kind: 'block' };

export interface SafetyDialogsProps {
  serviceRequestId: string;
  step: SafetyStep | null;
  onStep: (step: SafetyStep | null) => void;
}

/** Shows one step at a time, so a caller holds a single state for every entry point. */
export function SafetyDialogs({ serviceRequestId, step, onStep }: SafetyDialogsProps) {
  const close = () => onStep(null);
  if (step === null) return null;
  if (step.kind === 'report') {
    return (
      <ReportDialog serviceRequestId={serviceRequestId} message={step.message} onClose={close} />
    );
  }
  if (step.kind === 'block') {
    return <BlockDialog serviceRequestId={serviceRequestId} onClose={close} />;
  }
  return (
    <Dialog open onClose={close} title="Report or block">
      <div className="flex flex-wrap gap-3">
        <Button onClick={() => onStep({ kind: 'report' })}>Report</Button>
        <Button variant="secondary" onClick={() => onStep({ kind: 'block' })}>
          Block
        </Button>
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}

/** The quiet "Report or block" link on the request and case pages (R22.13 (f)). */
export function ReportOrBlockLink({
  serviceRequestId,
  className,
}: {
  serviceRequestId: string;
  className?: string;
}) {
  const [step, setStep] = useState<SafetyStep | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={() => setStep({ kind: 'choose' })}
        className={cn(
          'inline-flex min-h-11 cursor-pointer items-center self-start text-16 text-slate underline underline-offset-3 hover:text-ink',
          className,
        )}
      >
        Report or block
      </button>
      <SafetyDialogs serviceRequestId={serviceRequestId} step={step} onStep={setStep} />
    </>
  );
}
