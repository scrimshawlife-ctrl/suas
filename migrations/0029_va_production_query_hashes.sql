-- 0029_va_production_query_hashes.sql — what each VA production attempt asked about
--
-- R21.6 (SUAS-specs 0.14.0, not tagged) security review: an account may send VA production at
-- most two distinct identities in its lifetime, and deleting the account and signing up again
-- with the same email must not reset that budget. identity_hash is kept only on answers VA gave
-- and is cleared when an account is deleted, so it cannot carry this budget.
--
-- query_identity_hash: HMAC of the canonical name and birth date (label suas/identity/v1, the
--   identity_hash value), written on the PENDING row of every PRODUCTION attempt, whatever VA
--   answers. No index reads it, so it never blocks another account from the identity.
-- query_account_hash: HMAC of the account's normalized email (label suas/va-account/v1), so a
--   re-created account with the same email shares the budget. Never the email itself.
-- query_key_id: the SUAS_FINGERPRINT_KEY id both hashes were made with.
--
-- Additive and nullable; rows outside PRODUCTION leave all three empty. No backfill.

ALTER TABLE veteran_verifications
    ADD COLUMN query_identity_hash text,
    ADD COLUMN query_account_hash text,
    ADD COLUMN query_key_id text,
    ADD CONSTRAINT veteran_verifications_query_hash_check
        CHECK ((query_identity_hash IS NULL) = (query_key_id IS NULL)
               AND (query_account_hash IS NULL OR query_key_id IS NOT NULL));

CREATE INDEX veteran_verifications_query_account_idx
    ON veteran_verifications (tenant_id, query_account_hash)
    WHERE query_account_hash IS NOT NULL;
