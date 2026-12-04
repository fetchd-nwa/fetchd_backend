-- M5.37 (her #55, #98 and #103; wire 9.3.0-pre.3): what the school answers a request with.
-- designs/approval-system-103.md R4.5 B.
-- Twelve columns on `pending_requests`, seven named CHECKs and one foreign key.
-- Additive: no column dropped, no row moved, no data step. Rev.: drop the twelve columns
-- (each takes its own constraints with it).
--
-- Every column is nullable with no default, but for `notice_seq`, whose constant default is a
-- metadata-only add. Every CHECK passes on every existing row, because every new column is NULL
-- or 0. `lock_timeout` first, as M5.36: a step queued behind a long transaction fails in 5 s.
-- Every constraint is named, so a database born from `schema.sql` and one that took this step
-- hold the same names (`scripts/db/fingerprint.sql`). M5.23 is never re-run: its predicate
-- would match a lesson suggestion.
SET LOCAL lock_timeout = '5s';

ALTER TABLE pending_requests
  ADD COLUMN countered_at              timestamptz,
  ADD COLUMN approved_scheduled_at     timestamptz,
  ADD COLUMN approved_duration_minutes integer
    CONSTRAINT pending_requests_approved_duration_check CHECK (approved_duration_minutes BETWEEN 15 AND 240),
  ADD COLUMN approved_location         text REFERENCES locations(slug),
  ADD COLUMN approved_lesson_address_line1 text,
  ADD COLUMN approved_lesson_address_line2 text,
  ADD COLUMN approved_lesson_address_city  text,
  ADD COLUMN approved_lesson_address_state text,
  ADD COLUMN approved_lesson_address_zip   text,
  ADD COLUMN staff_note                text
    CONSTRAINT pending_requests_staff_note_check CHECK (char_length(staff_note) <= 2000),
  ADD COLUMN closed_by                 text
    CONSTRAINT pending_requests_closed_by_check CHECK (closed_by IN ('school', 'family', 'clock')),
  ADD COLUMN notice_seq                integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT pending_requests_closed_by_state_check
    CHECK (closed_by IS NULL OR status = 'cancelled'),
  ADD CONSTRAINT pending_requests_counter_state_check
    CHECK (countered_at IS NULL OR status <> 'submitted'),
  ADD CONSTRAINT pending_requests_lesson_terms_pair_check
    CHECK ((approved_scheduled_at IS NULL) = (approved_location IS NULL)),
  ADD CONSTRAINT pending_requests_approved_address_whole_check CHECK (
    (approved_lesson_address_line1 IS NOT NULL AND approved_scheduled_at IS NOT NULL) OR (
          approved_lesson_address_line1 IS NULL AND approved_lesson_address_line2 IS NULL
      AND approved_lesson_address_city  IS NULL AND approved_lesson_address_state IS NULL
      AND approved_lesson_address_zip   IS NULL));
