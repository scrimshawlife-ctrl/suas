-- 0031_helper_preferences.sql — which kinds of help a person gives, and when they usually can
--
-- Round 22 F2 (helper preferences; proposed for SUAS-specs 0.16.0). A helper's preferences only
-- sort and mark the open list for that helper: they never hide a request or gate an accept.
--
-- helper_preferences: one row per person.
--   categories: the MVP categories they help with (DISPATCH.md §7); none means nothing fits.
--   slots: day type and part of day, WEEKDAY or WEEKEND by the Pacific needed-by date, with
--     MORNING, AFTERNOON or EVENING; none means any time fits.
--   No row and a row with both lists empty mean the same thing, so the app deletes the row
--   instead of storing two empty lists. Never shown to another person, never in an event or a
--   log, and not consent. Account deletion deletes the row; the D-007 export includes it.
--
-- Additive: a new table with no backfill. suas_app gets row access from ensureAppRole's default
-- privileges, not a grant here (R21.9(b)).

CREATE TABLE helper_preferences (
    tenant_id  uuid                    NOT NULL,
    user_id    uuid                    NOT NULL,
    categories suas_service_category[] NOT NULL DEFAULT '{}',
    slots      text[]                  NOT NULL DEFAULT '{}',
    updated_at timestamptz             NOT NULL DEFAULT now(),

    PRIMARY KEY (tenant_id, user_id),
    FOREIGN KEY (user_id, tenant_id) REFERENCES users (user_id, tenant_id),
    -- The enum may gain DISPATCH.md §7's reserved categories later; preferences stay on the four.
    CONSTRAINT helper_preferences_categories_check CHECK (
        categories <@ ARRAY['FOOD', 'TRANSPORTATION', 'SHELTER', 'PEER_SUPPORT']::suas_service_category[]
    ),
    CONSTRAINT helper_preferences_slots_check CHECK (
        slots <@ ARRAY['WEEKDAY_MORNING', 'WEEKDAY_AFTERNOON', 'WEEKDAY_EVENING',
                       'WEEKEND_MORNING', 'WEEKEND_AFTERNOON', 'WEEKEND_EVENING']::text[]
    )
);
