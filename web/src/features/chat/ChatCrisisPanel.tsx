import { Button } from '../../components/Button';
import { CrisisPanel } from '../../components/CrisisPanel';
import { cn } from '../../lib/cn';
import { BACK_TO_MESSAGES } from './copy';

export interface ChatCrisisPanelProps {
  /** A bold line above the panel (the helper's "suggestions are off" notice). */
  lead?: string | undefined;
  /** Which edge of the conversation it sits on: under the header or above the composer. */
  edge: 'top' | 'bottom';
  /** Phones: the panel stands in for the message list until the person goes back to it. */
  phoneOpen: boolean;
  onBack: () => void;
}

/**
 * The released crisis panel inside a conversation, its SAFETY_COPY.md copy unchanged. From 640 px
 * up it is a capped strip beside the messages; on phones it replaces the message list at full
 * height until "Back to messages" (R23 U2).
 */
export function ChatCrisisPanel({ lead, edge, phoneOpen, onBack }: ChatCrisisPanelProps) {
  return (
    <div
      className={cn(
        'flex max-h-[45%] shrink-0 flex-col gap-3 overflow-y-auto border-line px-5 py-4 max-sm:max-h-none max-sm:overflow-visible max-sm:px-4',
        edge === 'top' ? 'border-b' : 'border-t',
        !phoneOpen && 'max-sm:hidden',
      )}
    >
      {lead !== undefined ? <p className="font-bold">{lead}</p> : null}
      <CrisisPanel />
      <Button variant="secondary" className="sm:hidden" onClick={onBack}>
        {BACK_TO_MESSAGES}
      </Button>
    </div>
  );
}
