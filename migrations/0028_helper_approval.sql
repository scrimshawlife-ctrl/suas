-- 0028_helper_approval.sql — the Veteran approves the helper who accepted their request
--
-- R19.3 / D-069 (contributor proposal, suas-specs Round 19, not released): after an accept the
-- helper sees category, summary, timing and county only; the meeting place, destination and the
-- Veteran's name appear once the Veteran approves, and START and FULFILL wait for it. A release
-- or a decline clears the approval with the holder. Additive and nullable.

ALTER TABLE service_requests
    ADD COLUMN helper_approved_at timestamptz,
    ADD CONSTRAINT service_requests_helper_approved_needs_holder
        CHECK (helper_approved_at IS NULL OR accepted_by_user_id IS NOT NULL);

-- Existing holds at deploy (option B, contributor proposal; option C remains the owner's call):
-- help already under way counts as approved, so its meeting place and next step stay. Only the
-- statuses reachable solely through the holder's START count: IN_PROGRESS, then FULFILLED,
-- CONFIRMED and CLOSED (only from CONFIRMED). ESCALATED and CANCELLED are left out, since both
-- can follow ACCEPTED directly and START leaves no record to tell them apart. Anything else held
-- stays unapproved: it waits for the Veteran, and an ACCEPTED one for the 24-hour timeout.
UPDATE service_requests
   SET helper_approved_at = COALESCE(accepted_at, updated_at)
 WHERE accepted_by_user_id IS NOT NULL
   AND status IN ('IN_PROGRESS', 'FULFILLED', 'CONFIRMED', 'CLOSED');
