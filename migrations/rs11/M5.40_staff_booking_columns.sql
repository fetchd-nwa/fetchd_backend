-- M5.40 (O-STAFF-BOOK part 1, items 85 and 60; wire 9.3.0-pre.6; designs/o-staff-book.md §3.1 with
-- its §13 AM6): who on staff booked a day session for a family, whether it went over its date's cap,
-- and the owner or manager who booked it over. The id is the builder's proposal (three branch notes
-- propose M5.40); the orchestrator re-takes it by census at landing and renames this file and
-- `rs11-steps.test.ts` together.
-- Additive; existing rows read NULL, false and NULL (her own bookings, and every booking made before
-- this). A staff booking that fit the cap is (staffer, false, NULL), hers is (NULL, false, NULL).
-- Nullable FKs and a constant default are a metadata-only add (no rewrite on Postgres 11+), and the
-- CHECK passes on every existing row because every new id is NULL.
-- Rev.: ALTER TABLE bookings DROP CONSTRAINT bookings_over_capacity_by_check,
--   DROP COLUMN over_capacity_by_staff_id, DROP COLUMN over_capacity, DROP COLUMN booked_by_staff_id;
-- `lock_timeout` first: the ALTER takes an exclusive lock on a hot table, so a step queued behind a
-- long transaction fails in 5 s and runs again instead of stalling the API behind it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE bookings
  ADD COLUMN booked_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN over_capacity boolean NOT NULL DEFAULT false,
  ADD COLUMN over_capacity_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  ADD CONSTRAINT bookings_over_capacity_by_check
    CHECK (over_capacity_by_staff_id IS NULL OR over_capacity);
