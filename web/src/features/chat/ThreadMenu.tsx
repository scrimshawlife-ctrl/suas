import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../components/Button';

/**
 * The conversation header's small menu. Its one item today is "Report or block" (R22.13 (f)); the
 * item hands off to the caller and closes the menu, so the dialog it opens outlives the panel.
 */
export function ThreadMenu({ onReportOrBlock }: { onReportOrBlock: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    // Focus landing outside closes it (Tab past the panel). Not blur: Safari does not focus a
    // clicked button, so blur's relatedTarget is null and the panel closed before the click.
    const onFocusIn = (event: FocusEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      if (rootRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Conversation options"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="grid size-11 cursor-pointer place-items-center rounded-8 text-24 leading-none font-bold text-ink hover:bg-mist"
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open ? (
        <div
          id={panelId}
          className="absolute top-full right-0 z-40 mt-2 flex w-56 flex-col rounded-12 border border-line bg-white p-2"
        >
          <Button
            variant="ghost"
            size="small"
            className="justify-start"
            onClick={() => {
              setOpen(false);
              onReportOrBlock();
            }}
          >
            Report or block
          </Button>
        </div>
      ) : null}
    </div>
  );
}
