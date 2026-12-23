-- M5.92 (O-ANNOUNCE-FIXES S3, her items 126 and 129; wire 9.3.0-pre.91; designs/o-announce-fixes.md §6, migration
-- M-c, Revision 3.10a). The id is a proposal: main names the M5 number at landing and renames this file then.
--
-- The photo (item 126). An announcement photo is a `media_assets` row of purpose 'announcement-image' (M5.91) that
-- belongs to no one family, the second purpose with no owner (DECISIONS 1518, the second lander's form (2)): ONE
-- statement drops the shared `media_assets_owner_purpose_check` and adds it back listing both no-owner purposes, so
-- the table is never unchecked, and adds this purpose's own rules in its own named CHECK (a staff image naming no
-- dog, no report and no class week). `owner_id` is already nullable (rs12/M5.45 dropped NOT NULL); nothing here
-- touches it. `announcements.image_media_id` names the photo a post shows, on every kind; its partial index serves
-- the family GET's EXISTS and the FK's ON DELETE SET NULL.
--
-- The post's own time (item 129, second reading; r3.10a · M1). `announcements.starts_at` is an Event post's own
-- date and start time (NULL = none). `announcements_starts_check` keeps it on an Event post that links no event
-- (a linked event shows its own time); each refusal has a route 400 in front (§6.3).
--
-- Additive: no row on file is an 'announcement-image' and every announcement gets image_media_id and starts_at
-- NULL, so every CHECK below holds; each ADD COLUMN is nullable with no default (metadata only). The CHECKs scan
-- their tables under the lock, fine while they are small at pilot (split into NOT VALID + VALIDATE if not).
--
-- Rev. (1518 (5)), in this order:
--   UPDATE media_assets SET expired_at = now() WHERE purpose = 'announcement-image' AND expired_at IS NULL;
--   DELETE FROM media_assets WHERE purpose = 'announcement-image';
--   ALTER TABLE announcements DROP COLUMN starts_at, DROP COLUMN image_media_id;
--   ALTER TABLE media_assets DROP CONSTRAINT media_assets_announcement_image_check,
--     DROP CONSTRAINT media_assets_owner_purpose_check,
--     ADD CONSTRAINT media_assets_owner_purpose_check CHECK ((owner_id IS NULL) = (purpose IN ('class-week')));
-- (The two DROP COLUMNs take announcements_image_media_idx, the foreign key and announcements_starts_check with
-- them. No SET NOT NULL: 'class-week' stays in the list, and only the last no-owner purpose standing sets it again.
-- A revert loses every announcement photo row and every post's own time; their R2 objects stay until a sweeper
-- exists.)
--
-- This unit's own group, rs91: it creates no table, so it needs no closing REVOKE (DECISIONS 86;
-- test/migrateRunner.test.ts), as for rs13.
SET LOCAL lock_timeout = '5s';

ALTER TABLE media_assets
  DROP CONSTRAINT media_assets_owner_purpose_check,
  ADD CONSTRAINT media_assets_owner_purpose_check
    CHECK ((owner_id IS NULL) = (purpose IN ('class-week', 'announcement-image'))),
  ADD CONSTRAINT media_assets_announcement_image_check
    CHECK (purpose <> 'announcement-image'
           OR (created_by = 'staff' AND kind = 'image' AND dog_id IS NULL AND report_id IS NULL
               AND class_meeting_id IS NULL));

ALTER TABLE announcements
  ADD COLUMN image_media_id uuid REFERENCES media_assets(id) ON DELETE SET NULL,
  ADD COLUMN starts_at timestamptz,
  ADD CONSTRAINT announcements_starts_check CHECK (starts_at IS NULL OR (category = 'event' AND event_id IS NULL));

CREATE INDEX announcements_image_media_idx ON announcements (image_media_id) WHERE image_media_id IS NOT NULL;
