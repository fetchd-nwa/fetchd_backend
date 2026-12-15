-- M5.82 (item 103, Slice 2; wire 9.3.0-pre.81 (placeholder; main assigns); designs/approval-system-103.md
-- 5.4): a lesson moved by an accepted move is cancelled 'moved', and names the booking it moved to.
--
-- The old CHECK was inline and unnamed in schema.sql, so Postgres named it `bookings_cancelled_by_check`;
-- schema.sql now names it, so a database born there and one that took this step hold the same name. One
-- statement, so there is no instant without the CHECK. The CHECKs scan `bookings` under the lock: small at pilot.
--
-- Rev., in this order:
--   ALTER TABLE bookings DROP CONSTRAINT bookings_moved_to_check, DROP CONSTRAINT bookings_cancelled_by_check;
--   UPDATE bookings SET cancelled_by = 'owner' WHERE cancelled_by = 'moved';
--   ALTER TABLE bookings DROP COLUMN moved_to_booking_id, ADD CONSTRAINT bookings_cancelled_by_check CHECK (cancelled_by IN ('owner', 'staff'));
-- (she asked for the move, so 'owner'). A revert loses which lessons were moved, and to where.
SET LOCAL lock_timeout = '5s';

ALTER TABLE bookings
  ADD COLUMN moved_to_booking_id uuid REFERENCES bookings(id),
  DROP CONSTRAINT bookings_cancelled_by_check,
  ADD CONSTRAINT bookings_cancelled_by_check CHECK (cancelled_by IN ('owner', 'staff', 'moved')),
  ADD CONSTRAINT bookings_moved_to_check
    CHECK ((cancelled_by IS NOT DISTINCT FROM 'moved') = (moved_to_booking_id IS NOT NULL));
