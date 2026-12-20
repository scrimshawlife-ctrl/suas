import { useState, type FormEvent } from 'react';
import type { ServiceCategory } from '../../api/types';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { AlertCircleIcon } from '../../components/icons';
import { NEEDS } from '../../components/needs';
import { useHelperPreferences, useSaveHelperPreferences } from './api';
import { ErrorNotice, errorSentence } from './errors';
import {
  HELPER_CATEGORIES,
  SLOT_ROWS,
  preferencesBody,
  type HelperPreferences,
  type HelperSlot,
} from './helper-preferences';

const DOING = 'save how you can help';

function toggled<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

function Checkbox({
  label,
  name,
  checked,
  onChange,
}: {
  /** The visible words. */
  label: string;
  /** The accessible name, when the visible words need their row to make sense. */
  name?: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-18">
      <input
        type="checkbox"
        aria-label={name}
        className="size-6 shrink-0 accent-service-blue"
        checked={checked}
        onChange={onChange}
      />
      {label}
    </label>
  );
}

/** The form, seeded once from the saved choices. A failed save keeps what was ticked. */
function HelperPreferencesForm({ saved }: { saved: HelperPreferences }) {
  const save = useSaveHelperPreferences();
  const [categories, setCategories] = useState<ReadonlySet<ServiceCategory>>(
    () => new Set(saved.categories),
  );
  const [slots, setSlots] = useState<ReadonlySet<HelperSlot>>(() => new Set(saved.slots));
  const [saveError, setSaveError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);

  const changed = () => {
    setDone(false);
    setSaveError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    changed();
    setSaving(true);
    try {
      await save.mutateAsync(preferencesBody(categories, slots));
      setDone(true);
    } catch (error) {
      setSaveError(errorSentence(error, DOING));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-6">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-17 font-bold">Kinds of help</legend>
        <div className="grid grid-cols-2 gap-x-4 max-sm:grid-cols-1">
          {HELPER_CATEGORIES.map((category) => (
            <Checkbox
              key={category}
              label={NEEDS[category].label}
              checked={categories.has(category)}
              onChange={() => {
                setCategories((current) => toggled(current, category));
                changed();
              }}
            />
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-17 font-bold">When you can usually help</legend>
        {SLOT_ROWS.map((row) => (
          <div key={row.heading} className="flex flex-col gap-1">
            <p className="font-bold text-slate">{row.heading}</p>
            <div className="flex flex-wrap gap-x-6">
              {row.slots.map((entry) => (
                <Checkbox
                  key={entry.slot}
                  label={entry.part}
                  name={entry.name}
                  checked={slots.has(entry.slot)}
                  onChange={() => {
                    setSlots((current) => toggled(current, entry.slot));
                    changed();
                  }}
                />
              ))}
            </div>
          </div>
        ))}
      </fieldset>
      <div role="status" aria-live="polite" className="empty:hidden">
        {saveError ? (
          <p className="flex items-center gap-2 text-16 font-bold">
            <AlertCircleIcon size={20} />
            {saveError}
          </p>
        ) : done ? (
          <p className="font-bold">Saved.</p>
        ) : null}
      </div>
      <div className="flex">
        <Button type="submit" size="form" disabled={saving}>
          {saving ? 'Saving' : 'Save'}
        </Button>
      </div>
    </form>
  );
}

/**
 * Settings, "How you can help" (R22.7): the kinds of help and the usual times a helper gives.
 * They only sort and mark that helper's own Serve board; nothing is hidden or gated by them.
 */
export function HelperPreferencesSection() {
  const preferences = useHelperPreferences();
  return (
    <Card
      aria-labelledby="how-you-can-help"
      padding="none"
      className="flex flex-col gap-6 p-10 max-sm:p-6"
    >
      <h2 id="how-you-can-help" className="heading text-32">
        How you can help
      </h2>
      <p>
        This only sorts your Serve board. You still see every open request and can take any of them.
        No one else sees these choices.
      </p>
      {preferences.isPending ? (
        <p role="status">Loading your choices…</p>
      ) : preferences.isError ? (
        <ErrorNotice
          error={preferences.error}
          doing="load how you can help"
          onRetry={() => void preferences.refetch()}
        />
      ) : (
        <HelperPreferencesForm saved={preferences.data} />
      )}
    </Card>
  );
}
