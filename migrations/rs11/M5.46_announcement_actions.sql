-- M5.46 (items 115-121, one action per announcement and the per-kind composer; wire 9.3.0-pre.12;
-- designs/o-announce-fixes.md §5.2, migration M-a). The id is a proposal: main names the M5 number at landing and
-- renames this file and rs11-announcement-actions.test.ts together.
-- An announcement gains its Type (`subtype`, Class and Urgent), its links (Event and General), the classes it
-- names (`cohort_ids`, Class and Urgent), its linked event (Event) and its package (`offer_package_key`, Offer at
-- one campus; written from S2B, never by S2). `announcements_one_action_check` keeps a button, an event, a package
-- and classes apart, and an open sign-up away from the last three; a button beside an open sign-up stays a route
-- rule (400 `announcement_action_refused`), because rows posted before this step may hold both.
--
-- Additive: every row on file gets subtype NULL, links '[]', cohort_ids '{}', event_id NULL, offer_package_key
-- NULL, and passes every CHECK below; each ADD COLUMN (a constant default, or nullable) is metadata only.
--
-- Rev.: on announcements DROP the six constraints and the five columns (drops the links, the picked classes, the
-- linked event and package): ALTER TABLE announcements DROP CONSTRAINT announcements_one_action_check,
-- DROP CONSTRAINT announcements_offer_check, DROP CONSTRAINT announcements_event_check,
-- DROP CONSTRAINT announcements_runs_check, DROP CONSTRAINT announcements_links_check,
-- DROP CONSTRAINT announcements_subtype_check, DROP COLUMN offer_package_key, DROP COLUMN event_id,
-- DROP COLUMN cohort_ids, DROP COLUMN links, DROP COLUMN subtype; (the closing REVOKE below needs no reverse).
--
-- rs11's last step: it closes the group with the REVOKE of every table rs11 creates (DECISIONS 86;
-- test/migrateRunner.test.ts), M5.42's announcement_signups. M5.42 revoked it already, so no privilege changes.
SET LOCAL lock_timeout = '5s';

ALTER TABLE announcements
  ADD COLUMN subtype text,
  ADD COLUMN links jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN cohort_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN event_id uuid REFERENCES events(id) ON DELETE SET NULL,
  ADD COLUMN offer_package_key text,
  ADD CONSTRAINT announcements_subtype_check CHECK (subtype IS NULL
    OR (category = 'class'  AND subtype IN ('new-class', 'schedule-change', 'cancelled', 'general-update'))
    OR (category = 'urgent' AND subtype IN ('cancelled', 'closure', 'schedule-change', 'other'))),
  ADD CONSTRAINT announcements_links_check CHECK (jsonb_typeof(links) = 'array'
    AND jsonb_array_length(links) <= 3
    AND (jsonb_array_length(links) = 0 OR category IN ('event', 'team'))),
  ADD CONSTRAINT announcements_runs_check CHECK (cardinality(cohort_ids) <= 10
    AND (cardinality(cohort_ids) = 0 OR category IN ('class', 'urgent'))),
  ADD CONSTRAINT announcements_event_check CHECK (event_id IS NULL OR category = 'event'),
  ADD CONSTRAINT announcements_offer_check CHECK (offer_package_key IS NULL
    OR (category = 'promo' AND target_location IS NOT NULL)),
  ADD CONSTRAINT announcements_one_action_check CHECK (
    num_nonnulls(cta_kind, event_id, offer_package_key,
                 CASE WHEN cardinality(cohort_ids) > 0 THEN true END) <= 1
    AND (signup_state <> 'open'
         OR (event_id IS NULL AND offer_package_key IS NULL AND cardinality(cohort_ids) = 0)));

-- The group's closing REVOKE (DECISIONS 86).
REVOKE ALL ON announcement_signups FROM anon, authenticated;
