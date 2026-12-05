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

-- Requests already held keep what their helper could already see and do: one in progress or
-- done must not lose its meeting place or its next step.
UPDATE service_requests
   SET helper_approved_at = COALESCE(accepted_at, updated_at)
 WHERE accepted_by_user_id IS NOT NULL;
