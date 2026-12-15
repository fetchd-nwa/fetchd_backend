-- M5.81 (item 103, Slice 2; wire 9.3.0-pre.81 (placeholder; main assigns); designs/approval-system-103.md
-- R5.1.4): the request clock and "move my lesson".
--
-- `reply_by`: when an open request runs out (NULL: it never does). `waiting_since`: server-only, her send or her
-- last stamping edit; the staff read computes `overdue` from it. `lapsed_at`: the clock's close, always the
-- `reply_by` it passed. `reschedules_booking_id` + `move_price_cents`: a move of one booked private lesson, at the
-- lesson's own price (C1-C6). One open move per lesson (the partial unique index).
--
-- No backfill: a request sent before this step has no clock and never lapses (R1.3). The CHECKs scan
-- `pending_requests` under the lock: small at pilot.
--
-- Rev., in this order (close every open move first, so none is left to book as a plain lesson):
--   UPDATE scheduled_notifications SET status = 'cancelled' WHERE status = 'pending' AND dedupe_key LIKE 'staff-approve:%' AND split_part(dedupe_key, ':', 2)::uuid IN (SELECT id FROM pending_requests WHERE reschedules_booking_id IS NOT NULL AND status IN ('submitted', 'approved-awaiting-payment'));
--   UPDATE pending_requests SET status = 'cancelled', closed_by = 'school' WHERE reschedules_booking_id IS NOT NULL AND status IN ('submitted', 'approved-awaiting-payment');
--   DROP INDEX pending_requests_reply_by_idx;
--   DROP INDEX pending_requests_one_open_move_uidx;
--   ALTER TABLE pending_requests DROP CONSTRAINT pending_requests_move_lesson_check, DROP CONSTRAINT pending_requests_move_pair_check, DROP CONSTRAINT pending_requests_lapsed_check, DROP COLUMN move_price_cents, DROP COLUMN reschedules_booking_id, DROP COLUMN lapsed_at, DROP COLUMN waiting_since, DROP COLUMN reply_by;
-- A revert loses every clock and every move's link; lapsed rows stay closed by 'clock'.
SET LOCAL lock_timeout = '5s';

ALTER TABLE pending_requests
  ADD COLUMN reply_by               timestamptz,
  ADD COLUMN waiting_since          timestamptz,
  ADD COLUMN lapsed_at              timestamptz,
  ADD COLUMN reschedules_booking_id uuid REFERENCES bookings(id),
  ADD COLUMN move_price_cents       integer
    CONSTRAINT pending_requests_move_price_cents_check CHECK (move_price_cents > 0),
  ADD CONSTRAINT pending_requests_lapsed_check
    CHECK (lapsed_at IS NULL OR (status = 'cancelled' AND closed_by = 'clock')),
  ADD CONSTRAINT pending_requests_move_pair_check
    CHECK ((reschedules_booking_id IS NULL) = (move_price_cents IS NULL)),
  ADD CONSTRAINT pending_requests_move_lesson_check
    CHECK (reschedules_booking_id IS NULL OR (category = 'private-lesson'
           AND staff_preference IS NOT NULL AND staff_preference <> 'any'));

CREATE UNIQUE INDEX pending_requests_one_open_move_uidx ON pending_requests (reschedules_booking_id)
  WHERE reschedules_booking_id IS NOT NULL
    AND status IN ('submitted', 'approved-awaiting-payment') AND expired_at IS NULL;

CREATE INDEX pending_requests_reply_by_idx ON pending_requests (reply_by)
  WHERE reply_by IS NOT NULL
    AND status IN ('submitted', 'approved-awaiting-payment') AND expired_at IS NULL;
