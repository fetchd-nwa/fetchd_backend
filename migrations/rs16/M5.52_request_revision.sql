-- M5.52 (O-REQ-EDIT-ORDER; wire 9.3.0-pre.17; designs/req-edit-order.md Revision 3): the request's
-- version. Every write of what a person decides on moves it; bookkeeping does not (the repository's writers).
--
-- No backfill: every row takes 0, open ones included. No client held a revision before this step. Creates no table, so it
-- revokes nothing. The CHECK scans `pending_requests` under the lock: small at pilot.
--
-- Rev.: (only after the code that reads `revision` is reverted, or every request read is a 500)
--   ALTER TABLE pending_requests DROP COLUMN revision;
-- A revert loses every request's revision and nothing else.
-- A revert and re-apply sets every request back to 0, so a desk holding an old 0 would pass the check: reload every desk
-- after a re-apply.
SET LOCAL lock_timeout = '5s';

ALTER TABLE pending_requests
  ADD COLUMN revision integer NOT NULL DEFAULT 0
    CONSTRAINT pending_requests_revision_check CHECK (revision >= 0);
