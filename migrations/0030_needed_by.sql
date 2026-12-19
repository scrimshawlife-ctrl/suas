-- 0030_needed_by.sql — the model's draft proposal, and a date reader that cannot fail
--
-- R22.4 (SUAS-specs 0.15.0, D-093) measures how often people keep what the Intake Assistant
-- drafted. The draft's own columns hold what the person last saved, so the model's proposal
-- needs a place of its own to be compared with at submit.
--
-- model_fields: the Intake Assistant's last proposal of the draft fields (category, summary,
--   timing, meeting place, destination, needed-by), in the shape of details plus category.
--   Only an assistant turn writes it and a later turn replaces it; a person's edit never does.
--   Sensitive free text like details: exported with the draft (D-007), never logged.
--
-- suas_safe_date(text): the date a stored needed_by_date names, or NULL when it is not a real
--   YYYY-MM-DD day (R22.2 (d)). It never raises, so one bad value in details (written before
--   validation, or hand-edited) cannot abort the expiry sweep for every other request.
--
-- Additive: the column is nullable with no backfill, so drafts made before 0030 record kept null.

ALTER TABLE service_request_drafts ADD COLUMN model_fields jsonb;

CREATE FUNCTION suas_safe_date(value text) RETURNS date
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
BEGIN
    IF value IS NULL OR value !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN NULL;
    END IF;
    RETURN value::date;
EXCEPTION WHEN others THEN
    RETURN NULL;
END;
$$;
