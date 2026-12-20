-- 0033_blocks_and_reports.sql — a person blocks or reports the other party of a request
--
-- Report and block, released in SUAS-specs 0.18.0 (R22.12 (f), R22.13 (h); the contributor's call).
-- Only the requester and anyone recorded as having accepted a request may block or report each other.
--
-- user_blocks: one row per blocker and blocked person. A block works both ways: neither sees
--   the other's open requests, accepts or chats. Silent: never shown to the blocked person,
--   never in their export. Account deletion deletes every block involving the person.
--
-- user_reports: a reporter's note (1-500 characters) and, optionally, a copy of one chat message
--   taken at filing time, so a later removal of the message cannot erase it. No foreign key to
--   chat_messages for the same reason. Only a message the reported person sent may be cited;
--   message_sender_user_id records that sender beside the copy. An operator reads it by command and dismisses it.
--   Account deletion of the reporter clears the note, the copy and the reporter id; a report
--   about a deleted person keeps its text (R22.13 (i), still open owner question 3).
--
-- Additive: two new tables with no backfill. suas_app gets row access from ensureAppRole's
-- default privileges, not a grant here (R21.9(b)).

CREATE TABLE user_blocks (
    block_id        uuid        PRIMARY KEY,
    tenant_id       uuid        NOT NULL,
    blocker_user_id uuid        NOT NULL,
    blocked_user_id uuid        NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),

    FOREIGN KEY (blocker_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    FOREIGN KEY (blocked_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    -- User ids are unique across tenants, so the pair alone is the key.
    CONSTRAINT user_blocks_pair_key UNIQUE (blocker_user_id, blocked_user_id),
    CONSTRAINT user_blocks_not_self CHECK (blocker_user_id <> blocked_user_id)
);

-- The pair key serves "is there a block either way"; this one serves deletion of the blocked.
CREATE INDEX user_blocks_blocked_idx ON user_blocks (blocked_user_id);

CREATE TABLE user_reports (
    report_id          uuid        PRIMARY KEY,
    tenant_id          uuid        NOT NULL,
    -- Null once the reporter deletes their account.
    reporter_user_id   uuid,
    reported_user_id   uuid        NOT NULL,
    service_request_id uuid        NOT NULL,
    reason             text        NOT NULL,
    -- Null once the reporter deletes their account.
    note               text,
    chat_message_id    uuid,
    message_copy       text,
    message_sender_user_id uuid,
    status             text        NOT NULL DEFAULT 'OPEN',
    created_at         timestamptz NOT NULL DEFAULT now(),
    dismissed_at       timestamptz,

    FOREIGN KEY (reporter_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    FOREIGN KEY (reported_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    FOREIGN KEY (message_sender_user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    FOREIGN KEY (service_request_id, tenant_id)
        REFERENCES service_requests (service_request_id, tenant_id),
    CONSTRAINT user_reports_reason_check CHECK (
        reason IN ('HARASSMENT', 'THREAT', 'SCAM_OR_MONEY', 'UNSAFE_MEETING', 'INAPPROPRIATE', 'OTHER')
    ),
    CONSTRAINT user_reports_note_check CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
    CONSTRAINT user_reports_copy_needs_message CHECK (message_copy IS NULL OR chat_message_id IS NOT NULL),
    CONSTRAINT user_reports_sender_needs_message CHECK (
        message_sender_user_id IS NULL OR chat_message_id IS NOT NULL
    ),
    CONSTRAINT user_reports_status_check CHECK (status IN ('OPEN', 'DISMISSED')),
    CONSTRAINT user_reports_dismissed_at_check CHECK ((status = 'DISMISSED') = (dismissed_at IS NOT NULL))
);

CREATE INDEX user_reports_open_idx ON user_reports (created_at DESC, report_id DESC)
    WHERE status = 'OPEN';
CREATE INDEX user_reports_reporter_idx ON user_reports (tenant_id, reporter_user_id);
CREATE INDEX user_reports_reported_idx ON user_reports (tenant_id, reported_user_id);
