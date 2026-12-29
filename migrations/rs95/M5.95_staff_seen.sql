-- M5.95 (O-PORTAL-BADGES, her #132; wire 9.3.0-pre.95; designs/o-portal-badges.md §3.2, §5): the numbers beside
-- the staff portal's Bookings, Lodging and Lessons. The id and the group are proposals: main names the M5 number
-- and the folder at landing and renames this file then.
--
-- Who made a booking. `bookings.made_by_staff_id` is the staffer whose act inserted the row (a staff order, a staff
-- change, a staff lesson, a staff confirm), NULL when a family's act did, so what a staffer did is never news to
-- them. It is not `booked_by_staff_id`, which a change carries forward and never re-stamps with the changer. Every
-- row on file keeps NULL: each is older than every mark below, so none is counted.
--
-- The last look. `staff_seen` holds one mark per staffer, portal screen and campus, moved by `POST /staff/seen` and
-- never back. Every staffer but the school's system row is marked here at this step's now(), so day one shows
-- nothing old. One who has left is marked too: a rehire clears `expired_at` on the same row, whose `created_at` is
-- their first day, so with no mark every booking since then would be new to them. A staffer added later counts from
-- their own `created_at` until a first look.
--
-- `bookings_created_at_idx` serves the bell's one aggregate per call.
--
-- Additive: no existing row changes. What it holds until the step commits: `bookings` whole, reads too (the ADD COLUMN
-- takes ACCESS EXCLUSIVE, and the CREATE INDEX builds under it), and writes, not reads, to `staff` and `locations` (the
-- foreign keys' SHARE ROW EXCLUSIVE). The column is nullable with no default, so metadata only; the index is the part
-- that grows with the table (10 ms measured at 59,990 rows). `lock_timeout` bounds the wait for a lock, not the hold.
--
-- Rev. (1518 (5)), in this order:
--   DROP TABLE staff_seen;
--   DROP INDEX bookings_created_at_idx;
--   ALTER TABLE bookings DROP COLUMN made_by_staff_id;
-- (The DROP COLUMN takes its foreign key with it. A revert loses the marks and the stamps, nothing else.)
--
-- This unit's own group, rs95: the REVOKE that closes `staff_seen` as it is created (DECISIONS 71) is also the
-- group's closing one, this being its last step (DECISIONS 86; test/migrateRunner.test.ts).
SET LOCAL lock_timeout = '5s';

ALTER TABLE bookings
  ADD COLUMN made_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL;

CREATE INDEX bookings_created_at_idx ON bookings (created_at);

CREATE TABLE staff_seen (
  staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  screen   text NOT NULL CONSTRAINT staff_seen_screen_check
             CHECK (screen IN ('bookings', 'lodging', 'lessons')),
  location text NOT NULL REFERENCES locations(slug),
  seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, screen, location)
);
REVOKE ALL ON staff_seen FROM anon, authenticated;

INSERT INTO staff_seen (staff_id, screen, location)
SELECT s.id, screen, l.slug
  FROM staff s
 CROSS JOIN unnest(ARRAY['bookings', 'lodging', 'lessons']) AS screen
 CROSS JOIN locations l
 WHERE NOT s.is_system_account;
