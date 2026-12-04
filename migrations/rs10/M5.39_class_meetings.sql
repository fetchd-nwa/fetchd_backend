-- M5.39 (her #110, Slice 1; wire 9.3.0-pre.4; designs/group-class-weeks-110.md §3): one row per
-- weekly meeting of a group-class run, with that week's own place and what staff posted for it.
-- Built ahead of P28: these are M7.05's columns plus `learned`, `homework`, `tutorials` and
-- `revision`, so P28 keeps this table. `place_address` is P28's; nothing writes it yet.
--
-- Every run on file gets its weeks here, at `computeCohortSessionDates`' instants, which the
-- families' bookings carry: week 1 is `start_date` itself, and a later week keeps its Chicago
-- clock, to the minute, across a clock change. 50 minutes is a class (`lib/bookingBucket.ts`).
--
-- Additive: no row moved. Rev.: drop the table (staff's words go with it; the audit log keeps
-- only text a later save replaced).
SET LOCAL lock_timeout = '5s';

CREATE TABLE class_meetings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id        uuid NOT NULL REFERENCES cohorts(id),
  location         text NOT NULL REFERENCES locations(slug),
  starts_at        timestamptz NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  place_label      text,
  place_address    text,
  learned          text NOT NULL DEFAULT '',
  homework         text NOT NULL DEFAULT '',
  tutorials        jsonb NOT NULL DEFAULT '[]'::jsonb,
  revision         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expired_at       timestamptz
);
REVOKE ALL ON class_meetings FROM anon, authenticated;
CREATE UNIQUE INDEX class_meetings_cohort_starts_uidx
  ON class_meetings (cohort_id, starts_at) WHERE expired_at IS NULL;
CREATE TRIGGER class_meetings_audit AFTER UPDATE OR DELETE ON class_meetings
  FOR EACH ROW EXECUTE FUNCTION audit_capture();
COMMENT ON TABLE class_meetings IS 'One weekly meeting of a group-class run (M5.39): when, at which campus, this week''s own place (place_label, NULL = the campus), and what staff posted for the whole class. revision goes up by one on every save. Audited.';

INSERT INTO class_meetings (cohort_id, location, starts_at, duration_minutes)
SELECT run.id, run.location,
       CASE week
         WHEN 0 THEN run.start_date
         ELSE (date_trunc('minute', run.start_date AT TIME ZONE 'America/Chicago')
               + week * interval '7 days') AT TIME ZONE 'America/Chicago'
       END,
       50
  FROM cohorts run, generate_series(0, run.weeks - 1) AS week;
