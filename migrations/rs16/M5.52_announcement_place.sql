-- M5.52 (O-ANNOUNCE-FIXES S7, her item 127, reading (A); wire 9.3.0-pre.17; designs/o-announce-fixes.md
-- §6A, migration M-d, Revision 3.10b). The id and the group are proposals: main names the M5 number at landing and
-- renames this file then.
--
-- A place of the staff's own on a post (`Lake Fayetteville Park`), on every kind: `announcements.place`, one line of
-- 1-60 characters (NULL = none). The route trims it, stores a blank one as NULL and refuses a longer one with a 400
-- naming `place`; `announcements_place_check` is the floor. Words only: who is notified still comes from
-- `target_location`.
--
-- Additive: every announcement on file gets place NULL, so the CHECK holds; the ADD COLUMN is nullable with no default
-- (metadata only). The CHECK scans the table under the lock, fine while it is small at pilot (split into NOT VALID +
-- VALIDATE if not).
--
-- Rev. (1518 (5)):
--   ALTER TABLE announcements DROP COLUMN place;
-- (The DROP COLUMN takes announcements_place_check with it. A revert loses every post's place.)
--
-- This unit's own group, rs16: it creates no table, so it needs no closing REVOKE (DECISIONS 86;
-- test/migrateRunner.test.ts), as for rs13 and rs15.
SET LOCAL lock_timeout = '5s';

ALTER TABLE announcements
  ADD COLUMN place text,
  ADD CONSTRAINT announcements_place_check CHECK (place IS NULL OR char_length(place) BETWEEN 1 AND 60);
