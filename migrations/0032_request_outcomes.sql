-- 0032_request_outcomes.sql — the requester's answer to "Did you get the help?"
--
-- Round 22 F3 (outcome check; proposed for SUAS-specs 0.17.0). After the helper marks a request
-- done, the requester answers YES, PARTLY or NO. YES and PARTLY confirm the request; NO sends it
-- back to IN_PROGRESS. Not a Settlement, not a fulfillment confirmation record, not clinical,
-- and never a score of anyone.
--
-- request_outcomes: one row per answer, so a NO followed by a YES after a new fulfil is two rows.
--   helper_user_id: who held the request when the answer was given; only that helper and the
--     requester read the answer (the request detail shows the latest one). NULL only for a
--     request fulfilled without a peer holder.
--   thanks: an optional thank-you, 1 to 280 characters, only with YES or PARTLY. Sensitive free
--     text: never in a log, an event, a notification or a list. Account deletion of the requester
--     sets it to NULL and keeps the answer; the D-007 export includes the person's own rows.
--
-- The fulfil time the reminder counts from is the request's latest SERVICE_FULFILLED Domain Event,
-- so service_requests gains no column. Additive: a new table with no backfill. suas_app gets row
-- access from ensureAppRole's default privileges, not a grant here (R21.9(b)).

CREATE TABLE request_outcomes (
    outcome_id         uuid        PRIMARY KEY,
    tenant_id          uuid        NOT NULL,
    service_request_id uuid        NOT NULL,
    answer             text        NOT NULL,
    thanks             text,
    answered_by        uuid        NOT NULL,
    helper_user_id     uuid,
    answered_at        timestamptz NOT NULL DEFAULT now(),

    FOREIGN KEY (service_request_id, tenant_id)
        REFERENCES service_requests (service_request_id, tenant_id),
    FOREIGN KEY (answered_by, tenant_id) REFERENCES users (user_id, tenant_id),
    FOREIGN KEY (helper_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    CONSTRAINT request_outcomes_answer_check CHECK (answer IN ('YES', 'PARTLY', 'NO')),
    CONSTRAINT request_outcomes_thanks_check CHECK (
        thanks IS NULL
        OR (answer IN ('YES', 'PARTLY') AND char_length(thanks) BETWEEN 1 AND 280)
    )
);

-- The latest answer of a request, and a person's own answers for deletion and export.
CREATE INDEX request_outcomes_request_idx
    ON request_outcomes (tenant_id, service_request_id, answered_at DESC);
CREATE INDEX request_outcomes_answered_by_idx ON request_outcomes (tenant_id, answered_by);
