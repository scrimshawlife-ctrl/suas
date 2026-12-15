-- 0028_helper_approval.sql — the Veteran approves the helper who accepted their request
--
-- R19.3 / D-069 (contributor proposal, suas-specs Round 19, not released): after an accept the
-- helper sees category, summary, timing and county only; the meeting place, destination and the
-- Veteran's name appear once the Veteran approves, and START and FULFILL wait for it. A release
-- or a decline clears the approval with the holder. Additive and nullable.
--
-- Option C, per the owner's review on suas #391: no backfill. Every hold that exists at deploy
-- starts unapproved. An ACCEPTED one waits for the Veteran's APPROVE or DECLINE, and the 24-hour
-- timeout releases it (at once if it was accepted over 24 hours ago). Past ACCEPTED the Veteran
-- can no longer approve, so an IN_PROGRESS one is cleared by the Veteran's CANCEL. The helper
-- cannot FULFILL or RELEASE such a hold, and it counts toward their cap of 3 until the Veteran
-- cancels. At deploy the operator, signed in as the synthetic Veterans (fixture accounts),
-- cancels any started request. CONFIRM and CLOSE need no approval, so FULFILLED and CONFIRMED
-- holds finish as before. Chat and the helper's view of the meeting place, destination and name
-- stay shut on every unapproved hold.

ALTER TABLE service_requests
    ADD COLUMN helper_approved_at timestamptz,
    ADD CONSTRAINT service_requests_helper_approved_needs_holder
        CHECK (helper_approved_at IS NULL OR accepted_by_user_id IS NOT NULL);
