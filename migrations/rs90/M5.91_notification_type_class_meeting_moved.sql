-- migrate: no-transaction
-- M5.91 (item 110, Slice 2; wire 9.3.0-pre.90 (placeholder; main assigns); designs/group-class-weeks-110.md
-- R3.3 step 2): `notification_type` gains 'class-meeting-moved', the notice that a class week has a new place.
-- This step uses it nowhere. `ADD VALUE` appends, so `schema.sql` lists it last, in `NOTIFICATION_TYPES`' order.
-- Rev.: none (Postgres has no DROP VALUE).
BEGIN;
ALTER TYPE notification_type ADD VALUE 'class-meeting-moved';
COMMIT;
