-- migrate: no-transaction
-- M5.50 (O-ANNOUNCE-FIXES S3, her item 126; wire 9.3.0-pre.16; designs/o-announce-fixes.md §6, migration M-b):
-- `media_purpose` gains 'announcement-image', an announcement's photo, uploaded by staff through POST /media/upload.
-- Postgres refuses a new value's use in the transaction that adds it, so it lands here alone; M5.51 uses it
-- (the form of rs12/M5.43, DECISIONS 1518 (3)). `ADD VALUE` appends, so `schema.sql` lists it last, in
-- `MEDIA_PURPOSES`' order. The id is a proposal: main names the M5 number at landing.
-- Rev.: none (Postgres has no DROP VALUE); an unused value is harmless.
BEGIN;
ALTER TYPE media_purpose ADD VALUE 'announcement-image';
COMMIT;
