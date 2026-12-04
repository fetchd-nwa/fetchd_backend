-- migrate: no-transaction
-- M5.38 (her #103; wire 9.3.0-pre.3): `notification_type` gains 'request-declined' and
-- 'request-expired'. designs/approval-system-103.md R4.5 B. Rev.: no (Postgres has no DROP VALUE).
--
-- The school declined a request or took an answer back; nobody answered it in time (no producer
-- until Slice 2). Postgres refuses a new enum value's use in the transaction that added it, and
-- nothing here uses either, so both land in one bracket: a failure on the second leaves neither.
-- `ADD VALUE` appends, so `schema.sql` lists them last, in `NOTIFICATION_TYPES`' order.
BEGIN;
ALTER TYPE notification_type ADD VALUE 'request-declined';
ALTER TYPE notification_type ADD VALUE 'request-expired';
COMMIT;
