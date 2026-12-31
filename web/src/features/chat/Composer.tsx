import { useRef, useState, type FormEvent } from 'react';
import { Button } from '../../components/Button';
import { SendIcon } from '../../components/icons';
import { TextArea } from '../../components/TextArea';
import { cn } from '../../lib/cn';
import { ASSIST_THINKING, SUGGEST_LABEL, SUGGESTION_NO_ROOM, SUGGESTION_NOTE } from './copy';
import type { ChatAssist } from './useChatAssist';

export const MAX_MESSAGE_LENGTH = 2000;
/** The character count appears only when the limit is near. */
const COUNT_FROM = 1800;

export interface ComposerProps {
  name: string;
  onSend: (body: string) => void;
  /** Present for a helper with assistance on (R18.1, released in SUAS-specs 0.11.0). */
  assist?: ChatAssist | undefined;
}

/**
 * Message box and Send. The label is for assistive tech only; the box is the board's. The box
 * grows up to 160 px; on phones Send is an icon named "Send", and with Suggest the box takes its
 * own row so the visual order stays the tab order (R23 U1).
 */
export function Composer({ name, onSend, assist }: ComposerProps) {
  const [text, setText] = useState('');
  const [note, setNote] = useState<string | null>(null);
  // The box as last set, read when a suggestion arrives after the helper kept typing.
  const latest = useRef('');
  const form = useRef<HTMLFormElement>(null);
  const body = text.trim();
  const update = (next: string) => {
    latest.current = next;
    setText(next);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (body === '') return;
    onSend(body);
    update('');
    setNote(null);
    form.current?.querySelector('textarea')?.focus();
  };

  // A suggestion only fills the box: into an empty one, or on a new line after what is there.
  // One that would not fit whole is left out, never cut (review 2026-12-01).
  const insert = (suggestion: string) => {
    const next = latest.current === '' ? suggestion : `${latest.current}\n${suggestion}`;
    if (next.length > MAX_MESSAGE_LENGTH) {
      setNote(SUGGESTION_NO_ROOM);
      return;
    }
    update(next);
    setNote(SUGGESTION_NOTE);
  };
  const assistStatus =
    assist?.pending === 'SUGGEST_REPLY'
      ? ASSIST_THINKING
      : assist?.failure?.kind === 'SUGGEST_REPLY'
        ? assist.failure.text
        : null;

  return (
    <form
      ref={form}
      aria-label="Send a message"
      onSubmit={submit}
      className="flex items-end gap-2.5 border-t border-line px-5 py-4 max-sm:flex-wrap max-sm:px-4"
    >
      <div
        className={cn(
          'min-w-0 flex-1 [&_label]:sr-only',
          assist !== undefined && 'max-sm:basis-full',
        )}
      >
        <TextArea
          label={`Message ${name}`}
          placeholder={`Message ${name}`}
          rows={1}
          maxLength={MAX_MESSAGE_LENGTH}
          value={text}
          onChange={(event) => {
            update(event.target.value);
          }}
          className="max-h-40 text-18 [field-sizing:content]"
          helper={
            text.length >= COUNT_FROM
              ? `${String(text.length)} of ${String(MAX_MESSAGE_LENGTH)} characters`
              : undefined
          }
        />
        {note !== null ? <p className="mt-1.5 text-16 text-slate">{note}</p> : null}
        {assist !== undefined ? (
          <p role="status" aria-live="polite" className="mt-1.5 text-16 empty:hidden">
            {assistStatus}
          </p>
        ) : null}
      </div>
      {assist !== undefined ? (
        <Button
          variant="secondary"
          className="max-sm:flex-1"
          disabled={assist.pending !== null}
          onClick={() => {
            assist.suggest(insert);
          }}
        >
          {assist.pending === 'SUGGEST_REPLY' ? ASSIST_THINKING : SUGGEST_LABEL}
        </Button>
      ) : null}
      <Button
        type="submit"
        icon={<SendIcon />}
        aria-label="Send"
        className="max-sm:w-13 max-sm:px-0"
        disabled={body === ''}
      >
        <span className="max-sm:hidden">Send</span>
      </Button>
    </form>
  );
}
