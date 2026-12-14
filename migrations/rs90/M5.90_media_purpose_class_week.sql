-- migrate: no-transaction
-- M5.90 (item 110, Slice 2; wire 9.3.0-pre.90 (placeholder; main assigns); designs/group-class-weeks-110.md
-- R3.3 step 1): `media_purpose` gains 'class-week', a photo or video staff add to one class week.
-- Postgres refuses a new value's use in the transaction that adds it, so it lands here alone; M5.92 uses it.
-- `ADD VALUE` appends, so `schema.sql` lists it last, in `MEDIA_PURPOSES`' order.
-- Rev.: none (Postgres has no DROP VALUE); an unused value is harmless.
BEGIN;
ALTER TYPE media_purpose ADD VALUE 'class-week';
COMMIT;
