import { NEEDS } from '../../components/needs';
import { Select } from '../../components/Select';
import { TextArea } from '../../components/TextArea';
import { TextField } from '../../components/TextField';
import {
  CATEGORIES,
  DESTINATION_MAX,
  MEETING_PLACE_MAX,
  NEEDED_BY_PART_OPTIONS,
  SUMMARY_MAX,
  TIMING_MAX,
  destinationAllowed,
  meetingPlaceRequired,
  neededByWindow,
  type FieldErrors,
  type RequestFields,
} from './request-fields';

const CATEGORY_OPTIONS = CATEGORIES.map((value) => ({ value, label: NEEDS[value].label }));

export interface RequestFieldsFormProps {
  fields: RequestFields;
  errors: FieldErrors;
  disabled?: boolean;
  /** The category is shown but cannot change (editing a sent request). */
  categoryLocked?: boolean;
  onChange: (patch: Partial<RequestFields>) => void;
  /** Called when a field loses focus; the draft card saves its edits here. */
  onBlur?: () => void;
}

/**
 * The request fields, shared by the draft card, the plain form and the edit form so the
 * meeting-place rule and the limits are stated once. The destination shows for rides only; the
 * needed-by time of day shows once a date is chosen.
 */
export function RequestFieldsForm({
  fields,
  errors,
  disabled,
  categoryLocked,
  onChange,
  onBlur,
}: RequestFieldsFormProps) {
  const required = meetingPlaceRequired(fields.category);
  const days = neededByWindow(new Date());
  return (
    <div className="flex flex-col gap-5">
      <Select
        label="What kind of help do you need?"
        placeholder="Choose one"
        options={CATEGORY_OPTIONS}
        value={fields.category}
        error={errors.category}
        disabled={disabled || categoryLocked}
        onValueChange={(category) => onChange({ category })}
        onBlur={onBlur}
      />
      <TextArea
        label="Short summary"
        helper={`A sentence or two. Up to ${SUMMARY_MAX} characters.`}
        rows={3}
        maxLength={SUMMARY_MAX}
        value={fields.summary}
        error={errors.summary}
        disabled={disabled}
        onChange={(event) => onChange({ summary: event.target.value })}
        onBlur={onBlur}
      />
      <TextField
        label="When do you need it? (optional)"
        helper={`For example, today after 3 pm. Up to ${TIMING_MAX} characters.`}
        maxLength={TIMING_MAX}
        value={fields.timing}
        error={errors.timing}
        disabled={disabled}
        onChange={(event) => onChange({ timing: event.target.value })}
        onBlur={onBlur}
      />
      <TextField
        type="date"
        label="Needed by (optional)"
        helper="A day from today to 14 days from now."
        min={days.min}
        max={days.max}
        value={fields.neededByDate}
        error={errors.neededByDate}
        disabled={disabled}
        onChange={(event) => onChange({ neededByDate: event.target.value })}
        onBlur={onBlur}
      />
      {fields.neededByDate !== '' ? (
        <Select
          label="Time of day"
          placeholder="Choose one"
          options={NEEDED_BY_PART_OPTIONS}
          value={fields.neededByPart}
          error={errors.neededByPart}
          disabled={disabled}
          onValueChange={(neededByPart) => onChange({ neededByPart })}
          onBlur={onBlur}
        />
      ) : null}
      <TextField
        label="Where should the helper meet you?"
        helper={
          required
            ? `Required for this kind of request. Only you and the person who accepts it see this. Up to ${MEETING_PLACE_MAX} characters.`
            : `Optional. Only you and the person who accepts it see this. Up to ${MEETING_PLACE_MAX} characters.`
        }
        maxLength={MEETING_PLACE_MAX}
        required={required}
        value={fields.meetingPlace}
        error={errors.meetingPlace}
        disabled={disabled}
        onChange={(event) => onChange({ meetingPlace: event.target.value })}
        onBlur={onBlur}
      />
      {destinationAllowed(fields.category) ? (
        <TextField
          label="Where are you going? (optional)"
          helper={`Only you and the person who accepts it see this. Up to ${DESTINATION_MAX} characters.`}
          maxLength={DESTINATION_MAX}
          value={fields.destination}
          error={errors.destination}
          disabled={disabled}
          onChange={(event) => onChange({ destination: event.target.value })}
          onBlur={onBlur}
        />
      ) : null}
    </div>
  );
}
