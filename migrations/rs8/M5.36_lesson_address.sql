-- M5.36 (her #45; wire 9.3.0-pre.2; build DECISIONS 790, 1057) — where a private lesson
-- happens: five nullable columns on each of `pending_requests` and `bookings`, as the family
-- typed or confirmed the place, and two named CHECKs on each. designs/private-lesson-where.md
-- §1.2. The id is the builder's proposal, taken by census on the clone's refs (the next free
-- after M5.35); the orchestrator rules it at landing and renames the file and
-- `rs8-steps.test.ts` together.
-- Additive: no column dropped, no row moved. Rev.: drop the ten columns and four constraints.
--
-- Nullable columns with no default are a metadata-only add, and both CHECKs pass on every
-- existing row because every new column is NULL. No backfill: filling a 'public' row from
-- the owner's home address would invent a place she never named.
-- `lock_timeout` first: both ALTERs take an exclusive lock on a hot table, so a step queued
-- behind a long transaction fails in 5 s and runs again instead of stalling the API behind
-- it. A non-zero runner exit means nothing was applied.
-- Every constraint is named, so a database born from `schema.sql` and one that took this
-- step hold the same names (`scripts/db/fingerprint.sql`).
SET LOCAL lock_timeout = '5s';

ALTER TABLE pending_requests
  ADD COLUMN lesson_address_line1 text,
  ADD COLUMN lesson_address_line2 text,
  ADD COLUMN lesson_address_city text,
  ADD COLUMN lesson_address_state text,
  ADD COLUMN lesson_address_zip text,
  ADD CONSTRAINT pending_requests_lesson_address_whole_check CHECK (
    lesson_address_line1 IS NOT NULL OR (
          lesson_address_line2 IS NULL AND lesson_address_city IS NULL
      AND lesson_address_state IS NULL AND lesson_address_zip  IS NULL)),
  ADD CONSTRAINT pending_requests_lesson_address_lesson_check CHECK (
    lesson_address_line1 IS NULL OR (category = 'private-lesson' AND lesson_setting IS NOT NULL));

ALTER TABLE bookings
  ADD COLUMN lesson_address_line1 text,
  ADD COLUMN lesson_address_line2 text,
  ADD COLUMN lesson_address_city text,
  ADD COLUMN lesson_address_state text,
  ADD COLUMN lesson_address_zip text,
  ADD CONSTRAINT bookings_lesson_address_whole_check CHECK (
    lesson_address_line1 IS NOT NULL OR (
          lesson_address_line2 IS NULL AND lesson_address_city IS NULL
      AND lesson_address_state IS NULL AND lesson_address_zip  IS NULL)),
  ADD CONSTRAINT bookings_lesson_address_lesson_check CHECK (
    lesson_address_line1 IS NULL OR (category = 'private-lesson' AND lesson_setting IS NOT NULL));
