-- M5.42 (her item 66, announcement sign-ups; wire 9.3.0-pre.8; designs/o-announce-signup.md §2.6): a Class or
-- Event announcement may take sign-ups. `announcements` gains its sign-up state and capacity (dogs) and who
-- posted it; `announcement_signups` holds one row per signed-up dog. A list for staff: no money, no credits,
-- no class seat, not an enrolment.
--
-- Every row on file takes no sign-up (`none`, no capacity) and has no author (one cannot be invented): the
-- three CHECKs pass on it, and each ADD COLUMN (a constant default, two nullable) is metadata only.
--
-- Additive: no row moved. Rev.: DROP TABLE announcement_signups; then on announcements DROP the three
-- constraints and the columns created_by_staff_id, signup_capacity, signup_state. It drops the sign-up lists
-- and the authors: export announcement_signups first if anyone has signed up.
SET LOCAL lock_timeout = '5s';

ALTER TABLE announcements
  ADD COLUMN signup_state text NOT NULL DEFAULT 'none',
  ADD COLUMN signup_capacity integer,
  ADD COLUMN created_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  ADD CONSTRAINT announcements_signup_state_check
    CHECK (signup_state IN ('none', 'open', 'closed')),
  ADD CONSTRAINT announcements_signup_capacity_check
    CHECK (signup_capacity IS NULL OR (signup_capacity BETWEEN 1 AND 500 AND signup_state <> 'none')),
  ADD CONSTRAINT announcements_signup_kind_check
    CHECK (signup_state = 'none' OR (category IN ('class', 'event') AND deep_link_path IS NULL));

CREATE TABLE announcement_signups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id uuid NOT NULL REFERENCES announcements(id),
  owner_id        uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  dog_id          uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  signed_up_at    timestamptz NOT NULL DEFAULT now(),
  expired_at      timestamptz
);
REVOKE ALL ON announcement_signups FROM anon, authenticated;
CREATE UNIQUE INDEX announcement_signups_live_dog_uidx
  ON announcement_signups (announcement_id, dog_id) WHERE expired_at IS NULL;
CREATE INDEX announcement_signups_live_owner_idx
  ON announcement_signups (announcement_id, owner_id) WHERE expired_at IS NULL;
CREATE TRIGGER announcement_signups_audit AFTER UPDATE OR DELETE ON announcement_signups
  FOR EACH ROW EXECUTE FUNCTION audit_capture();
COMMENT ON TABLE announcement_signups IS 'A family''s dog on an announcement''s sign-up list (M5.42, item 66): one live row per (announcement, dog); a withdrawal expires it. Counted only while the row, its dog and its owner are live. A list for staff: no money, no credits, no seat. Audited.';
