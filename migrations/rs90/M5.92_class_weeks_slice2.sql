-- M5.92 (item 110, Slice 2; wire 9.3.0-pre.90 (placeholder; main assigns); designs/group-class-weeks-110.md
-- R3.3 step 3, written as the first lander of DECISIONS 1518): a dog's attendance mark at one class meeting,
-- and the media seam a class week's photos and videos need.
--
-- `bookings.class_attendance`: 'present' or 'absent', NULL when not taken; only a group-class row may hold one.
-- A mark moves no credit and no money, writes no check-in and never moves `last_seen_on` (R20).
--
-- `media_assets`: a class-week file belongs to no one family, so `owner_id` is NULL exactly for the purposes in
-- the ONE shared CHECK's list (1518 (1)); here that list is 'class-week' alone. S2's own rules sit in its own
-- named CHECK, never in the shared one: a class-week row names its week, was uploaded by staff, and names no
-- dog and no report. `class_meeting_id` cascades on a hard delete of its week, which only the two wipes do
-- (`scripts/seed-dev.ts`, `test/contracts/_fixture.ts`): no product road hard-deletes a week.
--
-- Every existing booking has no mark, and every existing media row has an owner, another purpose and no
-- week, so all three CHECKs hold. They scan `bookings` and `media_assets` under the lock, small at pilot (if
-- either is large: `NOT VALID` here and a `VALIDATE` step after). Both tables are already audited.
--
-- Rev. (1518 (5)), in this order:
--   UPDATE scheduled_notifications SET status = 'cancelled' WHERE status = 'pending' AND type = 'class-meeting-moved';
--   UPDATE media_assets SET expired_at = now() WHERE purpose = 'class-week' AND expired_at IS NULL;
--   DELETE FROM media_assets WHERE purpose = 'class-week';
--   DROP INDEX media_assets_class_meeting_idx;
--   ALTER TABLE media_assets DROP CONSTRAINT media_assets_class_week_check,
--     DROP CONSTRAINT media_assets_owner_purpose_check, ALTER COLUMN owner_id SET NOT NULL, DROP COLUMN class_meeting_id;
--   ALTER TABLE bookings DROP CONSTRAINT bookings_class_attendance_check, DROP COLUMN class_attendance;
--   DROP TYPE class_attendance_mark;
-- (`SET NOT NULL` only while 'class-week' is the last purpose in the shared list; if another has landed, re-form
-- the shared CHECK without 'class-week' in one DROP + ADD statement instead.) A revert loses every mark and every
-- class file (their R2 objects stay until a sweeper exists).
SET LOCAL lock_timeout = '5s';

CREATE TYPE class_attendance_mark AS ENUM ('present', 'absent');

ALTER TABLE bookings
  ADD COLUMN class_attendance class_attendance_mark,
  ADD CONSTRAINT bookings_class_attendance_check
    CHECK (category = 'group-class' OR class_attendance IS NULL);

ALTER TABLE media_assets
  ADD COLUMN class_meeting_id uuid REFERENCES class_meetings(id) ON DELETE CASCADE,
  ALTER COLUMN owner_id DROP NOT NULL,
  ADD CONSTRAINT media_assets_owner_purpose_check
    CHECK ((owner_id IS NULL) = (purpose IN ('class-week'))),
  ADD CONSTRAINT media_assets_class_week_check
    CHECK ((class_meeting_id IS NOT NULL) = (purpose = 'class-week')
           AND (purpose <> 'class-week' OR (created_by = 'staff' AND dog_id IS NULL AND report_id IS NULL)));

CREATE INDEX media_assets_class_meeting_idx ON media_assets (class_meeting_id) WHERE class_meeting_id IS NOT NULL;
