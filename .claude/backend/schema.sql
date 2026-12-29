-- =============================================================================
-- NWA School for Dogs — Phase 3 backend schema (PostgreSQL)
-- =============================================================================
-- Locked 2026-05-18. Source of truth for the Node.js API's database.
--
-- Design rulings baked in (see .claude/backend/DATA-CONTRACT.md "Decision register"):
--   R1  PendingRequest aligned to Booking's multi-dog shape (lead + join table)
--   R2  Report = base row + program discriminator + JSONB content/results
--   R3  Ownership root = owners; dogs.owner_id; bookings/threads carry owner_id
--   R4  Staff are real rows keyed to a Supabase Auth UID + role claim
--   R5  Absolute timestamptz everywhere; capacity day is a DATE, not an instant
--   R6  UUID PKs; every migratable entity carries (external_ref, source) so a
--       later Gingr import is an additive backfill, never a schema break
--   R7  Group-class prereq eligibility is server-derived, not a stored flag
--   R8  focus tags stored structured (columns), not the mock "kind:value" string
--
-- Mock-layer gotchas this schema deliberately FIXES (not ports forward):
--   - enrollInGroupClass is now ONE transaction (digest gotcha #4)
--   - cohort capacity is enforced by CHECK + row lock (gotcha #5)
--   - booking<->report link is an explicit FK, not a (dog,category,day) guess
--     (gotcha #8)
--   - IDs are server-generated UUIDs, no client Date.now() collisions (#3)
--   - credits are an append-only ledger, not a mutable counter
--
-- LIFECYCLE CONVENTION (locked 2026-05-19) — "nothing is ever lost":
--   - The Node API NEVER issues `DELETE` and never destructively overwrites.
--     "Delete"/"remove" = set `expired_at = now()` (soft-expire). Reads filter
--     `WHERE expired_at IS NULL`. Account/dog deletion = expire + PII-anonymize;
--     financial rows are retained for legal/tax (privacy-policy obligation).
--   - Soft-expire tables carry `expired_at timestamptz` (NULL = live). Join
--     tables too, so unlinking one association is non-destructive.
--   - Append-only / immutable-by-nature tables carry NO expiry marker —
--     corrections are new rows: credit_ledger, charges, invoices (status
--     transitions only), scheduled_notifications, notifications, audit_log.
--   - Every edit's prior state is preserved by `audit_log` (one generic table +
--     trigger capturing the OLD row as JSONB on UPDATE/DELETE).
--   - Financial owner FKs are `ON DELETE RESTRICT` as a hard backstop so a
--     stray manual DELETE can never destroy charges/invoices/ledger history.
--     (The app-never-deletes rule is the primary guarantee; this is defense.)
--   - Natural-key UNIQUE/PK constraints on soft-expire tables are PARTIAL
--     (`WHERE expired_at IS NULL`) so expiring a row frees its natural key for
--     a fresh live row (re-RSVP, re-opt-in, re-import the same Gingr id).
--     Re-linking a join row the API soft-expired = clear expired_at (UPDATE),
--     never a second INSERT (see txn-contract notes). The lone exception to
--     never-delete is `idempotency_keys` — transport-layer request dedupe, not
--     business state, TTL-pruned by a sweep (documented at that table). The lone
--     exception to never-overwrite is `staff_seen` (M5.53): when a staffer last
--     looked at a portal screen, a UI mark with no history value, moved forward
--     in place and not audited (documented at that table).
--   - Booking-time gates are DB BEFORE-INSERT trigger floors mirroring the
--     payment guarantee (staff-owned dogs exempt): a live card on file, current
--     required vaccinations, and signed current-version required agreements.
--     The trigger floor checks the LEAD dog/owner; the API enforces the full
--     set across all booking_dogs (same floor-vs-full split as payments).
--
-- Conventions: snake_case; timestamptz (UTC) for instants; date for calendar
-- days; *_cents integers for money (never float); created_at on all tables.
-- BUSINESS TIMEZONE = America/Chicago (locked 2026-05-19). Instants stored
-- UTC, but ALL business-day math — day_capacity dates, the campus day's open
-- and close, today/tomorrow bucketing, the 24h-before-dropoff reminder — is
-- computed in America/Chicago. Never derive a calendar day straight from a UTC
-- timestamp (that was the mock's off-by-one bug class).
-- The Node API verifies the Supabase JWT, resolves it to an owners/staff row
-- by supabase_uid, and authorizes every request in app code (no RLS — the
-- deliberate Supabase-Auth-only design).
-- =============================================================================

-- ----------------------------------------------------------------------------
-- DEV RESET — full-rebuild teardown. COMMENTED OUT BY DEFAULT (safe in git).
-- For the local DataGrip reload loop: uncomment the 4 lines below to wipe +
-- rebuild a throwaway dev DB from this one file. Re-comment before committing.
-- HARD RULE: this MUST stay commented in git — a live DROP SCHEMA here would
-- nuke whatever database a programmatic/CI/staging/prod load runs against.
-- Phase 3 (IMPLEMENTATION.md Day 1) loads schema.sql into a fresh empty DB and
-- never relies on this; non-interactive loads must assert it stays commented.
-- ----------------------------------------------------------------------------
-- DROP SCHEMA public CASCADE;
-- CREATE SCHEMA public;
-- GRANT ALL ON SCHEMA public TO postgres;
-- GRANT ALL ON SCHEMA public TO public;

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- Migration log + default privileges (LG1, wire 2.0.0; design §4 preamble).
-- Every change after this file was locked reaches a live database as one
-- committed step file under migrations/<group>/, applied by
-- `npm run migrate:apply` (src/db/migrate.ts), which writes migrations_applied
-- as the step's last statement. This file carries every step's result, so a
-- fresh load equals a database that took the steps; `scripts/migrate-rehearse.sh`
-- proves it (schema fingerprint, 0 differences). Requires the roles of
-- 00-supabase-roles.sql (mounted ahead of this file in docker-compose.yml).
-- ----------------------------------------------------------------------------
-- M1.00 (S01) — the migration log, and no default grants to the API-less roles.
-- design §4 preamble + LG1 table (design.md:6077-6092, :6130). Apply with
-- `npm run migrate:apply -- <this file> --url … --project …`, never the SQL editor.
--
-- DECISIONS 51: written before production's pg_default_acl reading. The three
-- IN SCHEMA public revokes are here; if that reading shows a global grant, the
-- global form (no IN SCHEMA) is added to this step before its first production
-- application. Rows whose grantor is supabase_admin are recorded, not altered.
CREATE TABLE migrations_applied (
  step_id     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  applied_by  text NOT NULL,
  sql_sha256  text NOT NULL
);
REVOKE ALL ON migrations_applied FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- Enums
-- ----------------------------------------------------------------------------
CREATE TYPE service_category AS ENUM (
  'day-school', 'day-care', 'group-class', 'private-lesson',
  'board-and-train', 'boarding', 'evaluation'
);
CREATE TYPE booking_status     AS ENUM ('upcoming', 'past', 'cancelled', 'payment-pending');
-- M5.01 (S29, DAY-U29, DAY-U33): the six kinds of the check-in log. No `attended`
-- kind and no `hand-off` kind: a hand-off is a `check-out` whose note says so.
-- `no-show` is the board's *Didn't come*. The three settling kinds are
-- turn-away, sent-home and no-show.
CREATE TYPE checkin_event_kind AS ENUM ('check-in', 'check-out', 'undo', 'turn-away', 'sent-home', 'no-show');
CREATE TYPE request_status    AS ENUM ('submitted', 'approved', 'approved-awaiting-payment', 'converted', 'cancelled');
CREATE TYPE scheduled_status   AS ENUM ('pending', 'sent', 'cancelled');
CREATE TYPE invoice_status     AS ENUM ('open', 'paid', 'void');
CREATE TYPE evaluation_status  AS ENUM ('not-evaluated', 'pending', 'passed', 'failed');
CREATE TYPE report_program     AS ENUM (
  'foundation', 'advanced', 'loose-leash', 'house-manners', 'cgc',
  'private-lesson', 'boarding-session', 'group-class-session',
  'board-train-session'
);
CREATE TYPE thread_category    AS ENUM ('sessions', 'billing', 'enrollment', 'other');
-- Δ 2026-07-14 (Allison): where a PRIVATE LESSON happens — the owner picks at
-- request time, the approve conversion copies it onto the booking, and the
-- bookings card labels it ("At your home" / "Public spot"). NULL on every
-- other category.
CREATE TYPE lesson_setting     AS ENUM ('home', 'public');
CREATE TYPE notification_type  AS ENUM (
  'booking-confirmed', 'report-published', 'booking-cancelled',
  'announcement', 'message-received',
  -- Day-16 §A amendment 2026-05-26: scheduler outbound triggers. The
  -- delivered feed and the scheduled queue share this enum; adding the
  -- arms here lets the FE render a reminder differently from a fresh
  -- confirmation without inferring intent from the title.
  'booking-reminder', 'boarding-profile-check',
  -- Credit-expiry Phase-3 amendment 2026-06-20: the money-adjacent feed
  -- arms. `credits-expiring` is the scheduled-scan warning (a lot is
  -- within its location's warning_lead_days of expiry); `payment-failed`
  -- + `payment-succeeded` are the money receipts: a failed card and a
  -- settled charge. Shared by the delivered feed + the scheduled queue.
  -- M4.02 (wire 5.0.0-lg4.1) rebuilt this type without `alumni-attendance`
  -- and `membership-ended`.
  'credits-expiring', 'payment-failed', 'payment-succeeded',
  -- Shanthi ruling 2026-07-14: fires on the owner's stated spay/neuter
  -- planned date, prompting them to update the dog's profile.
  'spay-neuter-reminder',
  -- R3 (Allison sim-QA 2026-07-27): the cash/check invoice reminder. Fires ~1h
  -- before the linked booking's drop-off (or ~1h before the invoice's due time
  -- when no booking is linked), telling the owner to bring payment at drop-off.
  'payment-due',
  -- Nothing writes `invoice-overdue` since M4.04 (q87's default): its scan left
  -- with the lane. The label stays so rows already written still read.
  'invoice-overdue',
  -- The owner's default card is within CARD_EXPIRY_WARNING_DAYS of lapsing (or
  -- lapsed yesterday), so she can replace it before it is next charged.
  'card-expiring',
  -- A waitlisted request got a seat — either one opened up or staff overrode
  -- the cap. Deep-links to the booking that was just created.
  'waitlist-spot-open',
  -- M5.20 (P49; wire 9.0.0, A11): staff approved a Board & Train with dates and a
  -- trainer, and it waits on the family's yes. Nothing is booked or charged then.
  -- Deep-links to the request (`deep_link_kind` 'request'). `ADD VALUE` appends.
  'request-approved',
  -- M5.38 (her #103; wire 9.3.0-pre.3): the school declined a request or took an answer
  -- back; nobody at the school answered it in time (no producer until #103 Slice 2).
  'request-declined', 'request-expired',
  -- M5.44 (item 110, Slice 2; wire 9.3.0-pre.11): staff gave a class week a
  -- new place before it met. One per family told or shown another place; it opens that dog's booking.
  -- No category switch mutes it; the master switch does. `ADD VALUE` appends.
  'class-meeting-moved'
);
CREATE TYPE announcement_category AS ENUM ('urgent','team','class','event','promo','report');
-- M1.19 (STAFF-U02): rebuilt from ('owner-shanthi', 'trainer', 'office').
-- Descriptive: what a staffer may DO is the settings registry's classes and
-- staff_settings' role lists, computed into GET /me's capabilities.
CREATE TYPE staff_role         AS ENUM ('owner', 'manager', 'trainer');
-- Locations are a TABLE (`locations`, below), not an enum, since the robustness
-- Δ 2026-06-08: a school is an attributed entity (display_name/address/coords/
-- timezone) and adding one is a row INSERT, not an ALTER TYPE. The `slug` is the
-- stable natural key + the wire value; every `location` column FKs locations(slug).
CREATE TYPE booking_mode       AS ENUM ('school', 'daycare');  -- credits axis
-- R6 import seam + provenance. 'app' = user/staff-created; 'gingr' = migrated;
-- 'seed' = curated preload (e.g. the ~50 starter vets) — distinct so a
-- curated row is tellable from user-submitted, and re-running a seed is
-- idempotent via the partial (source, external_ref) unique.
CREATE TYPE record_source      AS ENUM ('app', 'gingr', 'seed');
CREATE TYPE sender_kind        AS ENUM ('owner', 'staff');
CREATE TYPE group_class_key    AS ENUM ('puppy', 'manners-1', 'manners-2', 'public-pups');
CREATE TYPE charge_purpose     AS ENUM ('package','board-train','group-class');
CREATE TYPE charge_status      AS ENUM ('requires_payment','succeeded','failed','refunded');
-- M5.03 (S29/S30, DAY-U34): 'settlement-return' is the one return label from LG5
-- (a cancel of the session or of one dog, a ticked check-out, *Didn't come*, a
-- turn-away, an unfinished send-home). Listed LAST, the position `ALTER TYPE ...
-- ADD VALUE` gives it. 'cancel-refund' stays in the type (Postgres has no DROP
-- VALUE) and is no longer written.
CREATE TYPE ledger_reason      AS ENUM ('purchase','booking-debit','cancel-refund','adjustment','settlement-return');
-- 2026-08-19 (`designs/client-keyed-refund-recovery.md` §4): 'unroutable' is a
-- TERMINAL fourth state, not a variant of 'pending'. It means "money is owed
-- back and no automatic path can ever send it" — the charge behind the refund
-- carries no stripe_payment_intent_id (pre-Stripe-wire seed money), so there is
-- nothing at Stripe to reverse and a human must resolve it out of band. Keeping
-- those rows at 'pending' made every worklist and every abandon report carry
-- them forever with an instruction nobody could follow. `ADD VALUE` is
-- effectively irreversible (Postgres cannot drop an enum value without a type
-- rebuild) — accepted, because the arm names a real, permanent business state.
-- Δ 2026-08-24 (`designs/money-residue.md` §4): 'resolved-external' — TERMINAL,
-- staff-only, and the one exit two otherwise exit-less classes never had. A
-- 'failed' refund (Stripe created it, then failed it — a closed card account,
-- R18/R19) shouts on the abandon report FOREVER, unbounded by age, and its
-- amount drops back out of the cumulative cap (`ne('failed')`) so a future
-- automatic leg could re-mint money a human has already returned. An
-- 'unroutable' row is terminal at birth with no way to record the promise as
-- KEPT. This value means exactly one thing: *the money behind this row was
-- returned OUTSIDE our Stripe machinery, attested by a named human* — written
-- only by `refundsRepository.markResolvedExternal`, only from 'failed' or
-- 'unroutable', and only with a non-empty `resolution_note`. It counts in
-- `sumNonFailedForCharge`, so an attested return CLOSES the cap.
-- Δ 6.0.0 (P22): the machine is `pending → succeeded | failed` and ONE backwards edge,
-- `succeeded → failed` (Stripe fails a refund after it succeeded): the cap reopens, a
-- `refunded` charge is recomputed under the charge lock (to `failed` when the charge
-- carries a `late-success-refund` row, a charge the app never accepted; to `succeeded`
-- otherwise), and the credits the refund removed stay removed, since the money is still
-- owed. `failed`, `unroutable` and `resolved-external` take no event, so the edge happens
-- at most once and a `failed` row never reads `succeeded` again. Every status change goes
-- through `applyLiveRefund` (`lib/refundApply.ts`) under the charge lock;
-- `refundsRepository.markStatus` refuses every other move. 'resolved-external' is written
-- by `POST /staff/refunds/:id/resolve-external` with `resolved_outcome`: one closed
-- 'returned' (or with no outcome, a row closed before P22) still closes the cap; one closed
-- 'withdrawn' (the family keeps the purchase) counts in NO sum, so it reopens it.
CREATE TYPE refund_status      AS ENUM ('pending','succeeded','failed','unroutable','resolved-external');
CREATE TYPE rate_unit          AS ENUM ('per-day','per-night','per-session','per-week','flat');
CREATE TYPE media_kind         AS ENUM ('image', 'video');
-- M5.43 (item 110, Slice 2; wire 9.3.0-pre.11): 'class-week' appended, a photo or
-- video staff add to one class week. Its row has no owner (`media_assets_owner_purpose_check`).
-- M5.50 (O-ANNOUNCE-FIXES S3, item 126; wire 9.3.0-pre.16): 'announcement-image' appended, an
-- announcement's photo, uploaded by staff. Its row has no owner either.
CREATE TYPE media_purpose      AS ENUM ('dog-profile','owner-avatar','report-photo','report-video','message-attachment','class-week','announcement-image');
-- M5.45 (item 110, Slice 2): a dog's mark at one class meeting (`bookings.class_attendance`). No mark means
-- not taken. A mark moves no credit and no money, writes no check-in and never moves `last_seen_on`.
CREATE TYPE class_attendance_mark AS ENUM ('present', 'absent');
-- Day-17 §A amendment 2026-05-27: derivatives-worker job queue states. The
-- worker (runMediaDerivativesOnce, composed into the scheduler tick) claims
-- 'pending' rows via FOR UPDATE SKIP LOCKED, flips to 'processing', runs sharp
-- to populate media_assets.derivatives, then 'done' on success or 'failed'
-- with last_error captured. 'failed' rows are parked (no auto-retry today);
-- Day-20 observability decides whether to re-enqueue.
CREATE TYPE media_derivative_job_status AS ENUM ('pending','processing','done','failed');

-- ----------------------------------------------------------------------------
-- Identity (R3, R4) — the Supabase-Auth mirror rows
-- ----------------------------------------------------------------------------
-- ----------------------------------------------------------------------------
-- Locations (Δ 2026-06-08) — the physical schools, as an attributed entity.
-- `slug` is the natural PK + the value every `location` column FKs and the wire
-- emits (unchanged). Add a school = INSERT a row (no ALTER TYPE). `timezone`
-- replaces the hardcoded America/Chicago assumption for a future region.
-- ----------------------------------------------------------------------------
CREATE TABLE locations (
  slug         text PRIMARY KEY,                       -- 'fayetteville','bentonville'
  display_name text NOT NULL,                          -- 'Fayetteville, AR'
  address      text,
  latitude     double precision,
  longitude    double precision,
  timezone     text NOT NULL DEFAULT 'America/Chicago',
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The two physical schools, seeded with the schema as reference data so every
-- `location` FK resolves on a fresh volume. address/coords are backfilled when
-- known; both share America/Chicago. Adding a school = adding a row here.
INSERT INTO locations (slug, display_name) VALUES
  ('fayetteville', 'Fayetteville, AR'),
  ('bentonville',  'Bentonville, AR');

CREATE TABLE owners (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supabase_uid      uuid UNIQUE NOT NULL,            -- the Supabase Auth user id
  -- name, phone and location (the home campus) may be NULL (M2.01, ACCT-U04):
  -- an imported owner may arrive with any of them empty, and the signup-field
  -- map (account_settings.signup_fields) decides which an owner must fill.
  -- PATCH /me stores an emptied one as NULL, never ''. email stays NOT NULL:
  -- it is the login identity, fixed mandatory in the map.
  name              text,
  email             text NOT NULL,
  phone             text,
  location          text REFERENCES locations(slug),
  avatar_image_path text,
  emergency_name    text,
  emergency_relationship text,
  emergency_phone   text,
  -- Home address (owner self-entered; native OS autofill on mobile). All
  -- nullable — existing/imported owners predate the field, and onboarding
  -- may skip it. No `country` column: NWA is Arkansas-only (YAGNI).
  address_line1     text,
  address_line2     text,
  address_city      text,
  address_state     text,
  address_zip       text,
  -- Notification prefs are a leaf preference document, not relational. JSONB.
  push_notifications_enabled  boolean NOT NULL DEFAULT true,
  push_notification_categories  jsonb NOT NULL DEFAULT '{}'::jsonb,
  email_notifications_enabled boolean NOT NULL DEFAULT true,
  email_notification_categories jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Public welcome-screen gallery opt-OUT (default true): when true, this owner's
  -- dogs may appear in the pre-login GET /welcome-dogs gallery. Owners toggle it
  -- in Account. Opt-out model per the 2026-06-14 product decision (public by
  -- default) — only name + photo are exposed, never PII.
  show_dogs_on_welcome boolean NOT NULL DEFAULT true,
  external_ref      text,                             -- R6: gingr id when imported
  source            record_source NOT NULL DEFAULT 'app',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- Account deletion = expire + scrub PII columns (name/email/phone/avatar/
  -- emergency_*/address_*), and every `lesson_address_*` copy on her `pending_requests`
  -- and `bookings` (#45). supabase_uid is retained for audit linkage; the Supabase
  -- Auth user is disabled there so it can never re-authenticate.
  expired_at        timestamptz
);
-- R6 import seam: one LIVE row per (source, external_ref). Partial so an
-- expired/anonymized account never blocks a re-import of the same Gingr id.
CREATE UNIQUE INDEX owners_source_ref_uidx
  ON owners (source, external_ref) WHERE expired_at IS NULL;

CREATE TABLE staff (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supabase_uid  uuid UNIQUE,                          -- staff log in via the SAME
                                                      -- Supabase project, role:'staff';
                                                      -- NULL only on the system row (M5.26)
  name          text NOT NULL,                        -- seed = lib/staff.ts roster
  role          staff_role NOT NULL,
  image_path    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expired_at    timestamptz,                          -- NULL = live (never hard-deleted);
                                                      -- sign-in reads this alone
  -- M1.20 (STAFF-U03, E67): the staffer's home campuses, a set of
  -- locations.slug (no FK on an array; `npm run staff:provision`, the one
  -- writer, refuses an empty set, an unknown slug and a repeat). Descriptive
  -- only (STAFF-71): no route refuses a staffer outside them. Replaces
  -- `location` (one campus or NULL); `active` was dropped with it (q34).
  home_locations text[] NOT NULL CHECK (cardinality(home_locations) > 0),
  -- M5.21 (P49; wire 9.0.0, A9; design request-services-v1 §4.3): her flat price per
  -- private lesson, whatever the number of dogs, paid after (Shanthi #6.8). NULL = she
  -- teaches no lessons, so she is never offered or assigned one. And whether she may be
  -- requested for, and assigned, a Board & Train (its price is the program's). Both are
  -- written by `npm run staff:provision`'s roster alone, on every run.
  lesson_price_cents   integer CONSTRAINT staff_lesson_price_cents_check
                         CHECK (lesson_price_cents > 0),
  board_train_eligible boolean NOT NULL DEFAULT false,
  -- M5.26 (P45, wire 9.2.0; design §4 M8.03, MSG-U03): the school's own row, *NWA School for
  -- Dogs*, the participant of every school-addressed thread. Never a principal (no login: its
  -- uid is NULL, and only its uid may be), never on a roster, pick list or responder choice;
  -- role `trainer`, which confers nothing. `livePrincipal(staff)` (live AND NOT
  -- is_system_account) is the default staff read.
  is_system_account boolean NOT NULL DEFAULT false,
  CONSTRAINT staff_system_account_uid_check CHECK (is_system_account = (supabase_uid IS NULL))
);
-- One live system row.
CREATE UNIQUE INDEX staff_one_system_account_uidx ON staff ((true))
  WHERE is_system_account AND expired_at IS NULL;
-- The system row, with M5.26's fixed id and columns (brief CR8): a database born from this file
-- and one that ran M5.26 hold the same row (`test/contracts/rs3-steps.test.ts`). The one staff
-- row `npm run staff:provision` never writes; `scripts/seed-dev.ts` re-inserts it after its
-- staff delete. Never delete it.
INSERT INTO staff (id, supabase_uid, name, role, image_path, home_locations, is_system_account)
VALUES ('5c400001-0000-4000-8000-000000000001', NULL, 'NWA School for Dogs', 'trainer', NULL,
        '{bentonville,fayetteville}', true);

-- ----------------------------------------------------------------------------
-- Dogs (R3 ownership root). A dog belongs to EITHER an owner (a client) OR a
-- staff member (staff bring their own dogs; staff are never clients). Staff
-- dogs are capacity-exempt — see capacity_exempt + the API capacity logic.
-- ----------------------------------------------------------------------------
CREATE TABLE dogs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           uuid REFERENCES owners(id) ON DELETE RESTRICT,
  staff_owner_id     uuid REFERENCES staff(id)  ON DELETE RESTRICT,
  name               text NOT NULL,
  breed              text NOT NULL,
  -- R5 improvement: store birthdate, derive age. The mock's age_months is a
  -- stale snapshot; a birthdate stays correct forever. API still emits
  -- age_months (computed) so the FE is unchanged.
  birthdate          date,
  age_months_override integer,   -- fallback when birthdate unknown (import)
  profile_image_path text,
  special_notes      text NOT NULL DEFAULT '',
  evaluation_status  evaluation_status NOT NULL DEFAULT 'not-evaluated',
  evaluation_date    timestamptz,
  -- Staff-gated boarding access. Boarding is not offered to everyone; staff flip
  -- this per dog. Default false = hidden until granted. Owner-facing surfaces
  -- (dog-profile boarding tile, boarding booking flow) hide boarding for dogs
  -- where this is false; not a server booking-gate trigger like evaluation.
  boarding_enabled   boolean NOT NULL DEFAULT false,
  -- Spay/neuter (Shanthi ruling 2026-07-14): a PROFILE question. NULL =
  -- unanswered. No booking path reads it from wire 3.0.0 until the refusal
  -- lands (S11, LG2b). planned_on: the owner's stated spay/neuter date — a
  -- scheduled reminder fires that day prompting a profile update. Only
  -- meaningful while not yet fixed (CHECK below).
  spayed_neutered    boolean,
  spay_neuter_planned_on date,
  -- Per-dog overrides of which optional dog-form sections this dog collects
  -- (trainingGoals / feeding / medications / notes / primaryVet / otherVaccines).
  -- A partial preference document — same JSONB-leaf pattern as
  -- owners.*_notification_categories — keyed by the FE DogFieldKey. '{}' = no
  -- override. The API layers it over the app-wide intake_field_settings default
  -- so the owner form only asks for what staff want for this dog (sign-up shows
  -- the app default; manage shows default + this dog's overrides). Staff-set,
  -- same control model as boarding_enabled.
  field_overrides    jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Primary vet on file so staff can call to confirm vaccines / ask health
  -- questions. FK wired after `vets` is created (forward ref — same deferred-
  -- ALTER pattern as credit_ledger→charges). NULL = none recorded.
  primary_vet_id     uuid,
  -- Staff-owned dogs do not count toward cohort/day capacity. Generated so
  -- capacity queries are a trivial `WHERE NOT capacity_exempt`.
  capacity_exempt    boolean GENERATED ALWAYS AS (staff_owner_id IS NOT NULL) STORED,
  external_ref       text,
  source             record_source NOT NULL DEFAULT 'app',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  expired_at         timestamptz,                     -- NULL = live; soft-delete only
  -- M2.16: the day the dog was last seen. Sent on DogWire, omitted while NULL.
  -- A board check-in moves it (P20, 6.0.0-lg5.1) and its undo puts it back; no gate,
  -- clock or client acts on it yet (S14's).
  last_seen_on       date,
  -- M4.11: stored, set when the fifth curriculum level is recorded, and never cleared.
  is_alumni          boolean NOT NULL DEFAULT false,
  CHECK (birthdate IS NOT NULL OR age_months_override IS NOT NULL),
  -- A dog belongs to exactly one of: a client owner, or a staff member.
  CHECK ((owner_id IS NOT NULL) <> (staff_owner_id IS NOT NULL)),
  -- A planned spay/neuter date only makes sense while the dog isn't fixed.
  CHECK (spay_neuter_planned_on IS NULL OR spayed_neutered IS NOT TRUE)
);
CREATE INDEX dogs_owner_idx       ON dogs (owner_id);
CREATE INDEX dogs_staff_owner_idx ON dogs (staff_owner_id);
CREATE UNIQUE INDEX dogs_source_ref_uidx
  ON dogs (source, external_ref) WHERE expired_at IS NULL;

-- ----------------------------------------------------------------------------
-- Vets (locked 2026-05-19) — the dog's primary veterinarian / clinic contact
-- so staff can phone to confirm vaccinations or ask a health question. Its own
-- table (not JSON on the dog) so one clinic serving many dogs is ONE row — a
-- phone/address change updates once, not per dog. dogs.primary_vet_id is a
-- single primary contact; a M2M dog_vets join is YAGNI until a real second
-- case. Per-shot provenance (dog_vaccines.issued_by_vet_id) is an additive
-- future option, intentionally not modeled now. Soft-expire + import seam.
--
-- Population model: ~50 curated rows are preloaded with source='seed' + a
-- stable external_ref slug (idempotent re-seed via the partial unique). Owners
-- creating a dog pick from that list; "my vet isn't here" creates a row with
-- source='app' (the default). De-duplication of user-created rows is a
-- CREATE-FLOW concern (search-existing-first typeahead), NOT a DB constraint —
-- a fuzzy clinic name can't be UNIQUE. Staff verify/merge user rows in the
-- DEFERRED admin dashboard; PATCH/DELETE vets is staff-only (a shared row must
-- not be editable by one owner). Expiring a vet referenced by live dogs is
-- API-blocked; the ON DELETE SET NULL FK is only a stray-hard-delete backstop.
-- ----------------------------------------------------------------------------
CREATE TABLE vets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,                          -- vet or clinic name as the owner gives it
  phone        text,                                   -- load-bearing: staff call this
  email        text,
  address      text,
  notes        text,                                   -- staff context ("ask for Dr. X", hours)
  external_ref text,
  source       record_source NOT NULL DEFAULT 'app',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  expired_at   timestamptz                             -- NULL = live; soft-delete only
);
-- Partial unique (hardening-bake convention) — an expired vet never blocks a
-- re-import of the same clinic; app rows (NULL external_ref) stay distinct.
CREATE UNIQUE INDEX vets_source_ref_uidx
  ON vets (source, external_ref) WHERE expired_at IS NULL;
-- Forward-ref FK: vets is defined after dogs, so wire it here — exact mirror
-- of the credit_ledger→charges deferred-constraint pattern further below.
-- ON DELETE SET NULL: losing the vet lookup must never block/destroy the dog.
ALTER TABLE dogs
  ADD CONSTRAINT dogs_primary_vet_fk
  FOREIGN KEY (primary_vet_id) REFERENCES vets(id) ON DELETE SET NULL;
CREATE INDEX dogs_primary_vet_idx ON dogs (primary_vet_id);

-- Vaccination gating (locked 2026-05-19, health rule). Catalog of vaccines
-- that GATE bookings, data-driven so the rule isn't hardcoded in the trigger:
-- gates_categories lists the service categories each vaccine is mandatory for
-- (seed: rabies/dhpp/bordetella gate day-care, day-school, boarding,
-- board-and-train). A free-text dog_vaccines row with no requirement_key is a
-- display-only record and never gates. Soft-expire like group_classes.
CREATE TABLE required_vaccines (
  key              text PRIMARY KEY,                    -- 'rabies' | 'dhpp' | 'bordetella' | ...
  label            text NOT NULL,
  gates_categories service_category[] NOT NULL,         -- categories this vaccine is required for
  -- Shanthi ruling 2026-07-14: puppy classes don't require the full set (no
  -- rabies yet). Group-class bookings whose cohort's class_key is listed here
  -- skip THIS vaccine; only consulted when category = 'group-class'.
  exempt_class_keys group_class_key[] NOT NULL DEFAULT '{}',
  expired_at       timestamptz                          -- NULL = live (retire a requirement = expire)
);

CREATE TABLE dog_vaccines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id          uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  name            text NOT NULL,                        -- as entered/displayed
  -- Set when this record satisfies a gating requirement; NULL = display-only.
  requirement_key text REFERENCES required_vaccines(key),
  expires_at      date NOT NULL,
  expired_at      timestamptz                           -- NULL = live (soft-delete)
);
CREATE INDEX dog_vaccines_dog_idx ON dog_vaccines (dog_id);
CREATE INDEX dog_vaccines_req_idx ON dog_vaccines (dog_id, requirement_key)
  WHERE requirement_key IS NOT NULL AND expired_at IS NULL;

CREATE TABLE dog_medications (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id    uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  name      text NOT NULL,
  dose      text NOT NULL,
  frequency text NOT NULL,
  expired_at timestamptz                              -- NULL = live (soft-delete)
);
CREATE INDEX dog_medications_dog_idx ON dog_medications (dog_id);

CREATE TABLE dog_feeding (                            -- 1:1 with dogs
  dog_id    uuid PRIMARY KEY REFERENCES dogs(id) ON DELETE CASCADE,
  brand     text NOT NULL,
  amount    text NOT NULL,
  frequency text NOT NULL,
  notes     text,
  expired_at timestamptz                              -- NULL = live (soft-delete)
);

-- Group classes a dog completed. R7: replaces the mock dog.completed_class_keys
-- denormalized field with real rows derived from completed group-class bookings.
-- The API computes prereq eligibility from this, never trusts a client flag.
CREATE TABLE dog_completed_classes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id        uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  class_key     group_class_key NOT NULL,
  completed_at  timestamptz NOT NULL DEFAULT now(),
  expired_at    timestamptz                           -- NULL = live (soft-delete)
);
-- One LIVE completion per (dog, class); partial so an erroneously-recorded
-- completion can be expired and the class genuinely re-completed later.
CREATE UNIQUE INDEX dog_completed_classes_uidx
  ON dog_completed_classes (dog_id, class_key) WHERE expired_at IS NULL;

-- §J.3 (2026-07-09): day-school curriculum programs a dog completed — the "5
-- courses" (foundation / advanced / loose-leash / house-manners / cgc).
-- Staff-authored (report `results` are per-skill JSONB with no per-course
-- aggregate, so completion needs its own record — same reasoning as
-- dog_completed_classes above). M4.11: ALUMNI STATUS IS STORED, on dogs.is_alumni.
-- It is set under the dog's row lock when the fifth level is recorded and never
-- cleared, so a level un-recorded later does not take it back.
CREATE TABLE dog_completed_programs (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id                 uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  program                report_program NOT NULL CHECK (program IN
    ('foundation', 'advanced', 'loose-leash', 'house-manners', 'cgc')),
  completed_at           timestamptz NOT NULL DEFAULT now(),
  completed_by_staff_id  uuid REFERENCES staff(id) ON DELETE RESTRICT,
  expired_at             timestamptz                -- NULL = live (soft-delete)
);
-- One LIVE completion per (dog, program); partial so an erroneously-recorded
-- completion can be expired and genuinely re-completed later.
CREATE UNIQUE INDEX dog_completed_programs_uidx
  ON dog_completed_programs (dog_id, program) WHERE expired_at IS NULL;

-- ----------------------------------------------------------------------------
-- Group classes + cohorts (capacity enforced — fixes digest gotcha #5)
-- ----------------------------------------------------------------------------
CREATE TABLE group_classes (
  key                group_class_key PRIMARY KEY,
  name               text NOT NULL,
  weeks              integer NOT NULL CHECK (weeks > 0),
  price_per_dog_cents integer NOT NULL CHECK (price_per_dog_cents >= 0),
  capacity           integer NOT NULL CHECK (capacity > 0),
  age_range          text,
  description        text NOT NULL,
  enrollment_type    text NOT NULL CHECK (enrollment_type IN ('open','cohort')),
  expired_at         timestamptz                      -- NULL = live (soft-delete)
);

-- Per-class prerequisite OR-alternatives (amended 2026-05-20, Day 6a). Each
-- row is one option; multiple rows for the same class_key = OR (the dog needs
-- to have completed ANY ONE). Zero rows = no prereqs. Example: a future
-- public-manners class with rows for both manners-1 AND manners-2 — the dog
-- passes either to be eligible. R7 eligibility is server-derived: walk this
-- table for the target class and check dog_completed_classes for any matching
-- option. If AND-chains arrive ("advanced needs manners-1 AND puppy"), add a
-- `group_id smallint` column and treat group_id as the AND-set; OR across
-- groups (DNF). Replaced the prior singular `group_classes.prereq_class_key`
-- FK, which couldn't express OR.
CREATE TABLE class_prereq_options (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_key         group_class_key NOT NULL REFERENCES group_classes(key) ON DELETE CASCADE,
  prereq_class_key  group_class_key NOT NULL REFERENCES group_classes(key),
  created_at        timestamptz NOT NULL DEFAULT now(),
  expired_at        timestamptz                      -- NULL = live (soft-delete)
);
CREATE UNIQUE INDEX class_prereq_options_uidx
  ON class_prereq_options (class_key, prereq_class_key) WHERE expired_at IS NULL;
CREATE INDEX class_prereq_options_class_idx ON class_prereq_options (class_key);

-- Per-class resource links (handouts / info-page articles) surfaced on the
-- dog-profile Group page. The gate is COMPLETION: a resource is shown to an
-- owner only once a dog has completed the class. Eligibility is derived from
-- dog_completed_classes at read time — the same completion source that gates
-- prerequisites (R7) — never a stored "unlocked" flag. Mirrors
-- class_prereq_options: keyed by class_key, soft-expire, FK ON DELETE CASCADE;
-- adds `position` for explicit display order within a class.
CREATE TABLE class_resources (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_key       group_class_key NOT NULL REFERENCES group_classes(key) ON DELETE CASCADE,
  title           text NOT NULL,
  subtitle        text,
  deep_link_path  text NOT NULL,                  -- allowlisted in-app route, e.g. '/info/puppy-class'
  position        smallint NOT NULL DEFAULT 0,    -- display order within a class
  created_at      timestamptz NOT NULL DEFAULT now(),
  expired_at      timestamptz                     -- NULL = live (soft-delete)
);
-- One LIVE link per (class, route); partial so a retired resource can be
-- re-added later.
CREATE UNIQUE INDEX class_resources_uidx
  ON class_resources (class_key, deep_link_path) WHERE expired_at IS NULL;
CREATE INDEX class_resources_class_idx ON class_resources (class_key) WHERE expired_at IS NULL;

CREATE TABLE cohorts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_key    group_class_key NOT NULL REFERENCES group_classes(key),
  location     text NOT NULL REFERENCES locations(slug),
  start_date   timestamptz NOT NULL,
  end_date     timestamptz,
  weekly_time  text NOT NULL,                          -- display label e.g. "6:00 PM"
  weeks        integer NOT NULL CHECK (weeks > 0),
  capacity     integer NOT NULL CHECK (capacity > 0),  -- snapshot of class cap
  filled       integer NOT NULL DEFAULT 0 CHECK (filled >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expired_at   timestamptz,                            -- NULL = live (soft-delete)
  CHECK (filled <= capacity)                            -- gotcha #5: hard ceiling
);
CREATE INDEX cohorts_class_idx ON cohorts (class_key);

-- One weekly meeting of a run (M5.39, her #110; P28's table, built ahead of it). Weeks are
-- numbered by `starts_at`, the instant the families' bookings carry in `scheduled_at`.
-- `place_label` is this week's own place, NULL when it meets at its campus (`location`);
-- `place_address` is P28's, written by nothing yet. `learned`, `homework` and `tutorials`
-- are one set for the whole class, and `revision` goes up by one on every save.
CREATE TABLE class_meetings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id        uuid NOT NULL REFERENCES cohorts(id),
  location         text NOT NULL REFERENCES locations(slug),
  starts_at        timestamptz NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  place_label      text,
  place_address    text,
  learned          text NOT NULL DEFAULT '',
  homework         text NOT NULL DEFAULT '',
  tutorials        jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{label, url}]
  revision         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expired_at       timestamptz                          -- NULL = live (soft-delete)
);
REVOKE ALL ON class_meetings FROM anon, authenticated;
CREATE UNIQUE INDEX class_meetings_cohort_starts_uidx
  ON class_meetings (cohort_id, starts_at) WHERE expired_at IS NULL;

-- ----------------------------------------------------------------------------
-- Reports (R2: base row + discriminator + JSONB variant payloads)
-- ----------------------------------------------------------------------------
-- One reports row per session/cohort. Curriculum reports populate `results`
-- (JSONB envelope: `{ results: Record<skillKey, SkillResult>, practice_at_home?,
-- friends_today?, additional_skills_completed? }` — pinned Day 6b; the wire
-- helper spreads the envelope to four sibling top-level keys per §B Report);
-- the four variant report kinds populate `content` (JSONB doc; shape
-- documented per-variant in DATA-CONTRACT.md). The CHECK encodes "category
-- implies which payload" so the DB enforces what the mock only enforced
-- with runtime route guards.
CREATE TABLE reports (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id              uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  date                timestamptz NOT NULL,
  trainer_staff_id    uuid REFERENCES staff(id),       -- day-care has none
  category            service_category NOT NULL,
  program             report_program NOT NULL,
  excerpt             text NOT NULL,
  full_text           text NOT NULL,
  visit_count         integer,
  verdict_headline    text,
  results             jsonb,   -- curriculum envelope: { results, practice_at_home?, friends_today?, additional_skills_completed? }
  content             jsonb,   -- variant doc: private_lesson | boarding_session | board_train_session | group_class_session
  external_ref        text,
  source              record_source NOT NULL DEFAULT 'app',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  expired_at          timestamptz,                     -- NULL = live (soft-delete)
  -- R2 consistency guard: variant programs must carry `content`.
  CHECK (
    (program IN ('private-lesson','boarding-session','board-train-session','group-class-session')
       AND content IS NOT NULL)
    OR
    (program IN ('foundation','advanced','loose-leash','house-manners','cgc'))
  )
);
CREATE INDEX reports_dog_date_idx ON reports (dog_id, date DESC);
CREATE UNIQUE INDEX reports_source_ref_uidx
  ON reports (source, external_ref) WHERE expired_at IS NULL;

-- ----------------------------------------------------------------------------
-- Media assets (locked 2026-05-19) — Cloudflare R2 object store; Postgres holds
-- ONLY metadata + the object key, never bytes. Upload: client gets a presigned
-- PUT from POST /uploads/sign, uploads direct to R2, then POST /media records
-- the row. Download: Node issues a short-lived presigned GET (ownership
-- enforced in middleware — no RLS). Derivatives (2-3 image sizes + blurhash;
-- one H.264 MP4 for video) generated at upload by a sharp/ffmpeg worker. The
-- photo/video refs inside reports.content (JSONB) + dogs.profile_image_path +
-- owners.avatar_image_path carry a media_assets.id; the API resolves id →
-- signed URL at read time so the FE shape is unchanged. No HLS (YAGNI).
-- ----------------------------------------------------------------------------
CREATE TABLE media_assets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- M5.45 (item 110, Slice 2; DECISIONS 1518): NULL exactly for the purposes in
  -- `media_assets_owner_purpose_check`'s list: a file that belongs to no one family. Every
  -- "is it mine?" reader asks `ownsMedia`, which never matches a NULL owner.
  owner_id      uuid REFERENCES owners(id) ON DELETE CASCADE,
  dog_id        uuid REFERENCES dogs(id) ON DELETE CASCADE,
  report_id     uuid REFERENCES reports(id) ON DELETE CASCADE,
  kind          media_kind NOT NULL,
  purpose       media_purpose NOT NULL,
  object_key    text NOT NULL,                -- R2 key; bucket is private
  content_type  text NOT NULL,
  bytes         bigint NOT NULL,
  width         integer,
  height        integer,
  duration_ms   integer,                      -- video only
  blurhash      text,                         -- images; consumed by expo-image
  derivatives   jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{label,object_key,w,h}] + mp4
  created_by    sender_kind NOT NULL,         -- owner upload vs staff (report authoring)
  external_ref  text,
  source        record_source NOT NULL DEFAULT 'app',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expired_at    timestamptz,                  -- NULL = live; expire row, then R2 object swept by a cleanup job
  -- M5.45 (item 110, Slice 2): the class week a 'class-week' file belongs to, and only such a
  -- file. Cascades on a hard delete of its week, which only the two wipes do.
  class_meeting_id uuid REFERENCES class_meetings(id) ON DELETE CASCADE,
  -- M5.45 (DECISIONS 1518 (1)): ONE shared CHECK; a later purpose with no owner joins its list.
  -- M5.51 (O-ANNOUNCE-FIXES S3, 1518 (2)): 'announcement-image' joined it, in one DROP + ADD.
  CONSTRAINT media_assets_owner_purpose_check
    CHECK ((owner_id IS NULL) = (purpose IN ('class-week', 'announcement-image'))),
  -- M5.45: S2's own rules, in its own CHECK: a class-week row names its week, was uploaded by
  -- staff, and names no dog and no report.
  CONSTRAINT media_assets_class_week_check
    CHECK ((class_meeting_id IS NOT NULL) = (purpose = 'class-week')
           AND (purpose <> 'class-week' OR (created_by = 'staff' AND dog_id IS NULL AND report_id IS NULL))),
  -- M5.51 (O-ANNOUNCE-FIXES S3, item 126): S3's own rules, in its own CHECK: an announcement photo was
  -- uploaded by staff, is an image, and names no dog, no report and no class week.
  CONSTRAINT media_assets_announcement_image_check
    CHECK (purpose <> 'announcement-image'
           OR (created_by = 'staff' AND kind = 'image' AND dog_id IS NULL AND report_id IS NULL
               AND class_meeting_id IS NULL))
);
CREATE UNIQUE INDEX media_assets_source_ref_uidx
  ON media_assets (source, external_ref) WHERE expired_at IS NULL;
CREATE INDEX media_assets_owner_idx  ON media_assets (owner_id);
CREATE INDEX media_assets_dog_idx    ON media_assets (dog_id);
CREATE INDEX media_assets_report_idx ON media_assets (report_id);
CREATE INDEX media_assets_class_meeting_idx ON media_assets (class_meeting_id) WHERE class_meeting_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Media derivatives job queue (Day-17 §A amendment 2026-05-27). Worker queue,
-- one row per media_assets row that needs derivative processing. Same pattern
-- as scheduled_notifications: claim via FOR UPDATE SKIP LOCKED on
-- (status='pending'), worker processes sharp pipeline (200/600/1200 + blurhash
-- for images; video deferred), flips status='done' + writes the derivatives
-- jsonb back on media_assets. 'failed' rows are parked with last_error for
-- Day-20 observability. UNIQUE on media_asset_id makes enqueue idempotent
-- (a re-POST /media on the same key can't double-add).
-- Append-only by nature — no expired_at (cancel = status='failed').
-- ----------------------------------------------------------------------------
CREATE TABLE media_derivative_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  media_asset_id  uuid NOT NULL UNIQUE REFERENCES media_assets(id) ON DELETE CASCADE,
  status          media_derivative_job_status NOT NULL DEFAULT 'pending',
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_derivative_jobs_pending_idx
  ON media_derivative_jobs (created_at) WHERE status = 'pending';

-- ----------------------------------------------------------------------------
-- Orders (M3.02, S20; PAY-U04). One Confirm: at most one charge, the row with
-- `charges.order_id` set, and any session rows, each with `bookings.order_id`
-- set. Stores no status: an order's money is read from its charge. A credits-only
-- Confirm is an order with no charge; a walk-in opens no order.
--
-- `invoice_id` names the invoice an invoice payment pays (many orders may try one
-- invoice, one at a time). `invoices.order_id` is the other direction, written only
-- by a purchase's settle, and unique. FK added AFTER CREATE TABLE invoices below.
-- ----------------------------------------------------------------------------
CREATE TABLE orders (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  invoice_id uuid
);
REVOKE ALL ON orders FROM anon, authenticated;
CREATE INDEX orders_owner_idx ON orders (owner_id);
CREATE INDEX orders_invoice_idx ON orders (invoice_id) WHERE invoice_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Bookings (R1 multi-dog via join table; explicit report FK fixes gotcha #8)
-- ----------------------------------------------------------------------------
CREATE TABLE bookings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  lead_dog_id       uuid NOT NULL REFERENCES dogs(id),
  category          service_category NOT NULL,
  status            booking_status NOT NULL DEFAULT 'upcoming',
  scheduled_at      timestamptz NOT NULL,
  duration_minutes  integer,
  trainer_staff_id  uuid REFERENCES staff(id),
  notes             text,
  lesson_setting    lesson_setting,                    -- Δ 2026-07-14: private-lesson only ('home'|'public'), copied from the request at approve; NULL otherwise
  -- #45 (9.3.0-pre.2; DECISIONS 790): where a private lesson happens, as the family typed or
  -- confirmed it. Copied from the request at the staff approve and never
  -- read from `owners`. NULL on every other category, and on a lesson sent before this step.
  -- Never erased: the row keeps it as the record. A staff read omits it once the lesson is cancelled or
  -- the Chicago day it starts on has passed
  -- (designs/private-lesson-where.md §7 default 12, `lib/lessonAddress.ts`).
  lesson_address_line1 text,
  lesson_address_line2 text,
  lesson_address_city  text,
  lesson_address_state text,
  lesson_address_zip   text,
  cohort_id         uuid REFERENCES cohorts(id),       -- set for group-class rows
  -- Explicit linkage replaces the mock (dogId,category,day) fuzzy join.
  -- report_id: the per-session report for this booking (1:1).
  -- session_report_id: the shared cohort report N weekly rows point at.
  report_id         uuid REFERENCES reports(id),
  session_report_id uuid REFERENCES reports(id),
  -- Confirmation + stay window (locked 2026-05-19; PHASE-PLAN backend-req §648).
  -- confirmed_at: set when staff confirms (NULL until then) — drives reminders.
  -- dropoff_at/pickup_at: boarding + board-and-train stay window, distinct from
  -- scheduled_at; the notification scheduler keys the 24h profile-check off
  -- dropoff_at. NULL for non-stay categories.
  confirmed_at      timestamptz,
  dropoff_at        timestamptz,
  pickup_at         timestamptz,
  -- Which physical school this session is at. Drives per-location day capacity
  -- (day_capacity is keyed by location) and the rate lookup. FKs locations(slug);
  -- owners/staff now reference the same locations table (unified Δ 2026-06-08).
  location          text REFERENCES locations(slug),
  -- Cancellation (6.0.0-lg5.2, P21; CXL-U04, design §2.7:4115-4159): no cancel has
  -- a window and none forfeits. On cancel the API sets cancelled_at, status
  -- 'cancelled' and cancel_forfeited = false, and every credit the row debited comes
  -- back; no cancel moves money. cancel_deadline_at is stamped by nothing (M5.08
  -- dropped cancel_window_settings, the 2026-05-19 window's per-category hours): new
  -- rows hold NULL, and a deadline stamped on a row before P21 is read by nothing.
  -- cancel_forfeited = true survives only on a row cancelled before P21 inside the old
  -- 48-hour window. Both columns stay, as BookingWire's typed fields do (contract
  -- notes D2).
  cancelled_at        timestamptz,
  cancellation_reason text,
  cancel_deadline_at  timestamptz,
  cancel_forfeited    boolean NOT NULL DEFAULT false,
  -- R5 (Allison sim-QA 2026-07-27): WHO cancelled + WHY, surfaced in the owner
  -- app's cancelled-booking banner. cancelled_by = 'owner' (self-cancel) or
  -- 'staff' (the school cancelled it); cancel_reason is the optional free-text
  -- a staff caller supplies ("The school cancelled this on Jul 17" + the reason
  -- line). Both NULL on legacy-import + not-yet-cancelled rows. Distinct from the
  -- older, still-unused `cancellation_reason` column above.
  -- M5.48 (item 103, Slice 2; wire 9.3.0-pre.15): 'moved' when an accepted move replaced it,
  -- with `moved_to_booking_id` naming the new lesson. Named, so a database born here and one that
  -- took M5.48 hold the same name (it was inline and unnamed, so Postgres's default).
  cancelled_by        text CONSTRAINT bookings_cancelled_by_check
                        CHECK (cancelled_by IN ('owner','staff','moved')),
  cancel_reason       text,
  external_ref      text,
  source            record_source NOT NULL DEFAULT 'app',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  expired_at        timestamptz,                     -- NULL = live; cancellation sets status, deletion expires
  -- M3.02: the order this session belongs to. Every day-program create sets it, one
  -- order per call: `POST /bookings`, `POST /booking-orders`, the staff order and the
  -- staff change. A lesson, a stay, a class row and an older row stay NULL.
  order_id          uuid REFERENCES orders(id),
  -- M5.21 (P49; wire 9.0.0, A8): a private lesson's or a Board & Train's price, fixed
  -- at booking: the trainer's lesson price at the staff confirm, or the flat price
  -- the family said yes to. Nothing is charged at booking (P51 bills it after).
  quoted_price_cents integer CONSTRAINT bookings_quoted_price_cents_check
                       CHECK (quoted_price_cents > 0),
  -- M5.40 (O-STAFF-BOOK, items 85 and 60): the staffer who booked this day session for the
  -- family (`POST /staff/owners/:id/booking-orders`), carried forward by a staff change, never
  -- re-stamped with the changer. NULL on her own bookings and once that staff row is gone.
  booked_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  -- M5.40 (O-STAFF-BOOK, items 85 and 60): an owner or manager booked it over its date's cap,
  -- on a full open day the staffer listed (`override_capacity`). The cap is never written.
  over_capacity      boolean NOT NULL DEFAULT false,
  -- M5.40 (O-STAFF-BOOK, items 85 and 60; AM6): the owner or manager who booked it over the
  -- cap. Only with `over_capacity` (the named CHECK below); NULL once that staff row is gone.
  over_capacity_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  -- M5.45 (item 110, Slice 2; wire 9.3.0-pre.11): staff's mark for this
  -- dog at this class meeting; NULL = not taken. Read by the staff reader only. It moves no credit
  -- and no money, writes no check-in event and never moves `dogs.last_seen_on` (R20).
  class_attendance   class_attendance_mark,
  -- #45: line 1 is the anchor: no part without it. Which other parts a place needs is the
  -- route's rule (`lib/lessonAddress.ts`), not the database's, so a product change there needs
  -- no migration step. A place is a private lesson's, with its setting. Named, so a database
  -- born here and one that took M5.36 hold the same names.
  CONSTRAINT bookings_lesson_address_whole_check CHECK (
    lesson_address_line1 IS NOT NULL OR (
          lesson_address_line2 IS NULL AND lesson_address_city IS NULL
      AND lesson_address_state IS NULL AND lesson_address_zip  IS NULL)),
  CONSTRAINT bookings_lesson_address_lesson_check CHECK (
    lesson_address_line1 IS NULL OR (category = 'private-lesson' AND lesson_setting IS NOT NULL)),
  -- #7 cross-column guards: cohort iff group-class; stay window only for stays.
  CHECK ((category = 'group-class') = (cohort_id IS NOT NULL)),
  CHECK (dropoff_at IS NULL OR category IN ('boarding','board-and-train')),
  -- M5.40 (AM6): an overrider's name only on a session stamped over the cap. Named, so a
  -- database born here and one that took M5.40 hold the same name.
  CONSTRAINT bookings_over_capacity_by_check
    CHECK (over_capacity_by_staff_id IS NULL OR over_capacity),
  -- M5.45 (item 110, Slice 2): a mark only on a group-class row. Named, so a database born here
  -- and one that took M5.45 hold the same name.
  CONSTRAINT bookings_class_attendance_check
    CHECK (category = 'group-class' OR class_attendance IS NULL),
  -- M5.48 (item 103, Slice 2; wire 9.3.0-pre.15): the lesson an accepted move booked in this
  -- one's place; set exactly when `cancelled_by` is 'moved'.
  moved_to_booking_id uuid REFERENCES bookings(id),
  CONSTRAINT bookings_moved_to_check
    CHECK ((cancelled_by IS NOT DISTINCT FROM 'moved') = (moved_to_booking_id IS NOT NULL)),
  -- M5.53 (O-PORTAL-BADGES, her #132): the staffer whose act inserted this row (a staff order,
  -- a staff change, a staff lesson, a staff confirm), so it is not news to them; NULL when a
  -- family's act did, a yes to a staffer's suggestion included. Unlike `booked_by_staff_id`, a
  -- change stamps the changer. Read by the staff bell and `POST /staff/seen` only; never on the wire.
  made_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL
);
CREATE INDEX bookings_owner_idx       ON bookings (owner_id);
CREATE INDEX bookings_lead_dog_idx    ON bookings (lead_dog_id, scheduled_at);
CREATE INDEX bookings_cohort_idx      ON bookings (cohort_id);
CREATE INDEX bookings_status_time_idx ON bookings (status, scheduled_at);
CREATE INDEX bookings_dropoff_idx ON bookings (dropoff_at) WHERE dropoff_at IS NOT NULL;
CREATE INDEX bookings_location_time_idx ON bookings (location, scheduled_at);
CREATE INDEX bookings_order_idx ON bookings (order_id) WHERE order_id IS NOT NULL;
-- M5.53: the staff bell counts what was booked since a mark.
CREATE INDEX bookings_created_at_idx ON bookings (created_at);
CREATE UNIQUE INDEX bookings_source_ref_uidx
  ON bookings (source, external_ref) WHERE expired_at IS NULL;

-- All dogs on a booking (lead + additional). is_lead mirrors bookings.lead_dog_id
-- so single-dog and multi-dog queries are uniform. Each row is one dog's SHARE of the
-- session. `expired_at` is the soft unlink: the one-dog cancel (s11, 6.0.0-lg5.1)
-- stamps it, so the seat count and the overlap guard, which read live shares, free her
-- seat. A dog's presence is the check-in log's (`checkin_events`, M5.01): M5.12 dropped
-- the overwritable `attendance`, `checked_in_at` and `checked_in_by_staff_id` columns.
CREATE TABLE booking_dogs (
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  dog_id     uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  is_lead    boolean NOT NULL DEFAULT false,
  expired_at             timestamptz,                 -- NULL = live; unlinking a dog expires the row
  -- M5.04 (S31, DAY-U43): this dog stays for that date's after-school session at the
  -- campus (day.after_school_start_time to _end_time), her opt-in, ticked at booking
  -- (POST /bookings `after_school`). Counted in dogs, as the seats are, against
  -- day.after_school_capacity_count under the date's capacity lock. Never charged in v1.
  after_school           boolean NOT NULL DEFAULT false,
  PRIMARY KEY (booking_id, dog_id)
);
CREATE INDEX booking_dogs_dog_idx ON booking_dogs (dog_id);

-- M5.01 (S29, DAY-U29, DAY-U33; design §2.3:2354-2370, §4 M5.01): the check-in log,
-- one append-only row per board verb on one dog's share of one session. A dog's
-- state is FOLDED from her live events (`src/lib/checkinFold.ts`), never stored.
-- The fold orders by `seq`, which is assigned at INSERT, after the booking row
-- lock every verb takes first, and so is append order: `created_at` is the
-- transaction's start and `id` is random, so neither is (a check-out whose
-- transaction began first but locked second would fold before the check-in it
-- follows). `at` and `created_at` are display only. An `undo` names the event it
-- removes. `last_seen_moved` / `last_seen_prior` record what a check-in did to
-- `dogs.last_seen_on`, so its undo can put the clock back (question 44).
-- `training_completed` is the send-home's box, `reissue_credit` the check-out's.
-- A mistake is corrected by an `undo`, never by an edit: a row trigger refuses
-- UPDATE and DELETE unless a cascade from `booking_dogs` is deleting the row,
-- and a statement trigger refuses TRUNCATE.
CREATE TABLE checkin_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                 bigint GENERATED ALWAYS AS IDENTITY,
  booking_id          uuid NOT NULL,
  dog_id              uuid NOT NULL,
  kind                checkin_event_kind NOT NULL,
  at                  timestamptz NOT NULL,
  by_staff_id         uuid NOT NULL REFERENCES staff(id),
  undoes_event_id     uuid REFERENCES checkin_events(id),
  training_completed  boolean,
  reissue_credit      boolean,
  note                text,
  last_seen_moved     boolean NOT NULL DEFAULT false,
  last_seen_prior     date,
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (booking_id, dog_id) REFERENCES booking_dogs (booking_id, dog_id) ON DELETE CASCADE,
  -- M5.10 (P20 fix 1): the target of `credit_ledger_checkin_event_fkey`, so a ledger row
  -- naming an event names that event's own booking and dog.
  CONSTRAINT checkin_events_share_key UNIQUE (id, booking_id, dog_id)
);
-- The fold reads one share's log in append order; the undo's clock recompute reads
-- one dog's check-ins across her sessions.
CREATE INDEX checkin_events_share_seq_idx ON checkin_events (booking_id, dog_id, seq);
CREATE INDEX checkin_events_dog_idx ON checkin_events (dog_id);
-- M5.02 (S30, DAY-U33): one settling event per dog per session. No settling event can be
-- undone (design §2.3:2387-2390), so the index never needs to read the undos.
CREATE UNIQUE INDEX checkin_events_one_settling_uidx ON checkin_events (booking_id, dog_id)
  WHERE kind IN ('turn-away', 'sent-home', 'no-show');
REVOKE ALL ON checkin_events FROM anon, authenticated;

-- Append-only. A row reached at trigger depth 1 is a statement aimed at the log
-- itself and is refused; deeper, it is the FK cascade from `booking_dogs` (a
-- booking or a dog hard-deleted), which passes.
CREATE FUNCTION checkin_events_append_only() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'checkin_events is append-only: TRUNCATE is refused'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'checkin_events is append-only: % of event % is refused; correct it with an undo', TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TRIGGER checkin_events_append_only_row BEFORE UPDATE OR DELETE ON checkin_events
  FOR EACH ROW EXECUTE FUNCTION checkin_events_append_only();
CREATE TRIGGER checkin_events_append_only_truncate BEFORE TRUNCATE ON checkin_events
  FOR EACH STATEMENT EXECUTE FUNCTION checkin_events_append_only();
REVOKE ALL ON FUNCTION checkin_events_append_only() FROM PUBLIC, anon, authenticated;

-- (M5.04, P21: the after-school opt-in is booking_dogs.after_school, one flag per
-- share. `after_school_optins` and `bookings_id_category_uidx`, the index that
-- existed only for its subtype FK, are dropped; design §4 M5.04, question 43.)

-- ----------------------------------------------------------------------------
-- Pending requests (R1: same multi-dog shape as bookings; R8 structured tags)
-- ----------------------------------------------------------------------------
CREATE TABLE pending_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  lead_dog_id         uuid NOT NULL REFERENCES dogs(id),
  category            service_category NOT NULL,
  status              request_status NOT NULL DEFAULT 'submitted',
  submitted_at        timestamptz NOT NULL DEFAULT now(),
  notes_per_dog       text,                            -- structured PendingNotes
  notes_joint         text,
  staff_preference    text,                            -- R8: 'any' | a staff id (lesson, B&T; P49) | free text
  lesson_setting      lesson_setting,                  -- Δ 2026-07-14: private-lesson only ('home'|'public'); NULL otherwise
  -- #45 (9.3.0-pre.2; DECISIONS 790): where a private lesson happens, as the family typed or
  -- confirmed it. Copied to the booking at the staff approve and never
  -- read back from `owners`. NULL on every other category, and on a lesson sent before this step.
  -- Never erased: the row keeps it as the record. A staff read omits it once the request has left
  -- 'submitted', but for a lesson suggestion that waits for her (9.3.0-pre.3)
  -- (designs/private-lesson-where.md §7 default 12, `lib/lessonAddress.ts`).
  lesson_address_line1 text,
  lesson_address_line2 text,
  lesson_address_city  text,
  lesson_address_state text,
  lesson_address_zip   text,
  -- R8 + Δ 2026-06-17: replaced the single comfort_level enum with a
  -- staff-defined, multi-select trait list (the `descriptor:<key>` wire tags).
  -- Stores keys; the label vocabulary lives in dog_descriptors. Flat text[] to
  -- match staff_preference's untyped-text style — no FK on array elements
  -- (same loose coupling as staff_preference → staff slug).
  descriptor_keys     text[] NOT NULL DEFAULT '{}',
  length_weeks        integer,                         -- board-and-train only
  -- Approval lifecycle (real, produced by the minimal staff portal — not auto)
  approved_at         timestamptz,
  approved_by_staff_id uuid REFERENCES staff(id),
  -- When status='converted', the booking the portal-approval created.
  converted_booking_id uuid REFERENCES bookings(id),
  external_ref        text,
  source              record_source NOT NULL DEFAULT 'app',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  expired_at          timestamptz,                     -- NULL = live; cancel sets status, deletion expires
  -- M5.21 (P49; wire 9.0.0, A6): what staff approved for a Board & Train, which is
  -- exactly what the family says yes to: the trainer, the stay (the pick-up is the
  -- cue transfer session) and the flat price. Kept after her yes and after a cancel.
  -- NULL before approval. The trainer and the price also sit on a lesson suggestion (M5.37).
  approved_trainer_staff_id uuid REFERENCES staff(id),
  approved_dropoff_at       timestamptz,
  approved_pickup_at        timestamptz,
  approved_price_cents      integer CONSTRAINT pending_requests_approved_price_cents_check
                              CHECK (approved_price_cents > 0),
  -- M5.37 (her #55, #98 and #103; wire 9.3.0-pre.3): the school's answer.
  -- `countered_at` set: the school suggested its own terms, or approved a request it had already
  -- answered; her yes must name it, so it is strictly later on each new suggestion.
  -- `approved_scheduled_at`, `_duration_minutes`, `_location` and `_lesson_address_*` are a lesson
  -- suggestion's terms (the place is always a public spot; none: hers stands). `staff_note` is the
  -- school's note on its latest answer. `closed_by` says who closed a cancelled request, and is NULL
  -- on one closed before this step. `notice_seq` counts the answers she was told of: server-only, and
  -- `lib/enqueueApprovalNotice.ts` is its one writer.
  countered_at              timestamptz,
  approved_scheduled_at     timestamptz,
  approved_duration_minutes integer CONSTRAINT pending_requests_approved_duration_check
                              CHECK (approved_duration_minutes BETWEEN 15 AND 240),
  approved_location         text REFERENCES locations(slug),
  approved_lesson_address_line1 text,
  approved_lesson_address_line2 text,
  approved_lesson_address_city  text,
  approved_lesson_address_state text,
  approved_lesson_address_zip   text,
  staff_note                text CONSTRAINT pending_requests_staff_note_check
                              CHECK (char_length(staff_note) <= 2000),
  closed_by                 text CONSTRAINT pending_requests_closed_by_check
                              CHECK (closed_by IN ('school', 'family', 'clock')),
  notice_seq                integer NOT NULL DEFAULT 0,
  -- M5.84 (O-REQ-EDIT-ORDER; wire 9.3.0-pre.82; designs/req-edit-order.md Revision 3): the request's
  -- version. Every write of what a person decides on (what she asked, the school's answer, the
  -- status) moves it, in the repository's writers; bookkeeping (`notice_seq`) does not.
  revision                  integer NOT NULL DEFAULT 0
                              CONSTRAINT pending_requests_revision_check CHECK (revision >= 0),
  -- #45: line 1 is the anchor: no part without it. Which other parts a place needs is the
  -- route's rule (`lib/lessonAddress.ts`), not the database's, so a product change there needs
  -- no migration step. A place is a private lesson's, with its setting. Named, so a database
  -- born here and one that took M5.36 hold the same names.
  CONSTRAINT pending_requests_lesson_address_whole_check CHECK (
    lesson_address_line1 IS NOT NULL OR (
          lesson_address_line2 IS NULL AND lesson_address_city IS NULL
      AND lesson_address_state IS NULL AND lesson_address_zip  IS NULL)),
  CONSTRAINT pending_requests_lesson_address_lesson_check CHECK (
    lesson_address_line1 IS NULL OR (category = 'private-lesson' AND lesson_setting IS NOT NULL)),
  CONSTRAINT pending_requests_approved_window_check
    CHECK (approved_pickup_at > approved_dropoff_at),
  CONSTRAINT pending_requests_approved_window_pair_check
    CHECK ((approved_dropoff_at IS NULL) = (approved_pickup_at IS NULL)),
  CONSTRAINT pending_requests_closed_by_state_check
    CHECK (closed_by IS NULL OR status = 'cancelled'),
  CONSTRAINT pending_requests_counter_state_check
    CHECK (countered_at IS NULL OR status <> 'submitted'),
  CONSTRAINT pending_requests_lesson_terms_pair_check
    CHECK ((approved_scheduled_at IS NULL) = (approved_location IS NULL)),
  CONSTRAINT pending_requests_approved_address_whole_check CHECK (
    (approved_lesson_address_line1 IS NOT NULL AND approved_scheduled_at IS NOT NULL) OR (
          approved_lesson_address_line1 IS NULL AND approved_lesson_address_line2 IS NULL
      AND approved_lesson_address_city  IS NULL AND approved_lesson_address_state IS NULL
      AND approved_lesson_address_zip   IS NULL)),
  -- M5.47 (item 103, Slice 2; wire 9.3.0-pre.15; designs/approval-system-103.md R5.1.4): the
  -- request clock and "move my lesson". `reply_by`: when an open request runs out (NULL: never).
  -- `waiting_since`: server-only, her send or her last stamping edit; `overdue` is read from it.
  -- `lapsed_at`: the clock's close, always the `reply_by` it passed. `reschedules_booking_id` +
  -- `move_price_cents`: a move of one booked private lesson, at that lesson's own price (C1-C6).
  reply_by               timestamptz,
  waiting_since          timestamptz,
  lapsed_at              timestamptz,
  reschedules_booking_id uuid REFERENCES bookings(id),
  move_price_cents       integer CONSTRAINT pending_requests_move_price_cents_check
                           CHECK (move_price_cents > 0),
  CONSTRAINT pending_requests_lapsed_check
    CHECK (lapsed_at IS NULL OR (status = 'cancelled' AND closed_by = 'clock')),
  CONSTRAINT pending_requests_move_pair_check
    CHECK ((reschedules_booking_id IS NULL) = (move_price_cents IS NULL)),
  CONSTRAINT pending_requests_move_lesson_check
    CHECK (reschedules_booking_id IS NULL OR (category = 'private-lesson'
           AND staff_preference IS NOT NULL AND staff_preference <> 'any'))
);
CREATE UNIQUE INDEX pending_requests_source_ref_uidx
  ON pending_requests (source, external_ref) WHERE expired_at IS NULL;
CREATE INDEX pending_requests_owner_idx  ON pending_requests (owner_id);
CREATE INDEX pending_requests_status_idx ON pending_requests (status);
-- M5.47 (item 103, Slice 2): one open move per lesson; the lapse tick's due read.
CREATE UNIQUE INDEX pending_requests_one_open_move_uidx ON pending_requests (reschedules_booking_id)
  WHERE reschedules_booking_id IS NOT NULL
    AND status IN ('submitted', 'approved-awaiting-payment') AND expired_at IS NULL;
CREATE INDEX pending_requests_reply_by_idx ON pending_requests (reply_by)
  WHERE reply_by IS NOT NULL
    AND status IN ('submitted', 'approved-awaiting-payment') AND expired_at IS NULL;

CREATE TABLE pending_request_dogs (
  request_id uuid NOT NULL REFERENCES pending_requests(id) ON DELETE CASCADE,
  dog_id     uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  is_lead    boolean NOT NULL DEFAULT false,
  expired_at timestamptz,                              -- NULL = live
  PRIMARY KEY (request_id, dog_id)
);

CREATE TABLE pending_request_preferred_dates (
  request_id   uuid NOT NULL REFERENCES pending_requests(id) ON DELETE CASCADE,
  ordinal      smallint NOT NULL,                      -- 1,2,3 ranked preference
  preferred_at timestamptz NOT NULL,
  expired_at   timestamptz,                            -- NULL = live
  PRIMARY KEY (request_id, ordinal)
);

-- ----------------------------------------------------------------------------
-- Day capacity (R5: a capacity day is a calendar DATE; sparse = override-only)
-- Per-LOCATION (locked 2026-05-19): each school runs its own seats, so the key
-- is (location, date). One count per date: day school and daycare share it
-- (M3.01, DAY-U05). A row is the store of day.capacity_override_dogs, edited by
-- PUT and DELETE /staff/day-capacity/:location/:date. Where no live row exists
-- the Node API applies the campus's day.open_weekdays_list and
-- day.daily_capacity_dogs (lib/availability.dayCapacityFor): an open weekday gets
-- the daily cap, any other date 0. That rule is API logic, not schema.
-- updated_at and updated_by_staff_id are the settings audit pair (STAFF-74), stamped
-- by the writers: a date's first PUT is an INSERT, which audit_capture does not see.
-- ----------------------------------------------------------------------------
CREATE TABLE day_capacity (
  location             text NOT NULL REFERENCES locations(slug),
  date                 date NOT NULL,
  expired_at           timestamptz,                    -- NULL = live (override withdrawn = expire)
  capacity_dogs        integer NOT NULL CHECK (capacity_dogs >= 0),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id  uuid REFERENCES staff(id) ON DELETE SET NULL,
  PRIMARY KEY (location, date)
);

-- (M5.08, P21: `cancel_window_settings`, the per-category free-cancel hours that
-- stamped bookings.cancel_deadline_at, is dropped with its seed and COMMENT. No
-- cancel has a window: every cxl.* key is stored only, design §3.8.)

-- Intake field settings (added 2026-06-17) — the app-wide default for which
-- optional dog-form sections we collect, tunable from the staff portal. One row
-- per field key, the API reads it
-- to seed the owner dog form (sign-up + the default for new dogs), and
-- dogs.field_overrides layers per-dog exceptions on top. A missing row falls
-- back to collected=true in API code. `field_key` is the FE DogFieldKey (camelCase) so the JSONB
-- override keys, the wire, and this table share one vocabulary — no mapping.
-- updated_by_staff_id stamps the last editor (NULL = still the seeded default).
CREATE TABLE intake_field_settings (
  field_key             text PRIMARY KEY,
  collected             boolean NOT NULL DEFAULT true,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id   uuid REFERENCES staff(id) ON DELETE SET NULL
);

INSERT INTO intake_field_settings (field_key) VALUES
  ('trainingGoals'),
  ('feeding'),
  ('medications'),
  ('notes'),
  ('primaryVet'),
  ('otherVaccines');

-- Dog descriptors (added 2026-06-17) — the org-wide list of trait pills an
-- owner can tag a dog with at private-lesson / board-and-train intake (replaced
-- the fixed low/medium/high comfort scale). Staff-defined and arbitrary: staff
-- add/relabel/remove from the portal. `key` is the stable id stored on a
-- request (pending_requests.descriptor_keys / the `descriptor:<key>` wire tag)
-- so relabeling never orphans a stored pick; `label` is the display text. Same
-- org-config role as intake_field_settings. `sort_order` drives chip render
-- order; `active=false` hides a descriptor from new intakes without deleting it
-- (stored picks on old requests still resolve their label).
CREATE TABLE dog_descriptors (
  key                 text PRIMARY KEY,
  label               text NOT NULL,
  sort_order          integer NOT NULL DEFAULT 0,
  active              boolean NOT NULL DEFAULT true,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL
);

INSERT INTO dog_descriptors (key, label, sort_order) VALUES
  ('nervous',               'Nervous',                1),
  ('shy-with-strangers',    'Shy with strangers',     2),
  ('reactive-on-leash',     'Reactive on leash',      3),
  ('good-with-dogs',        'Good with dogs',         4),
  ('high-energy',           'High energy',            5),
  ('food-motivated',        'Food motivated',         6),
  ('easily-overstimulated', 'Easily overstimulated',  7),
  ('easy-going',            'Easy-going',             8);

-- ----------------------------------------------------------------------------
-- Settings — one table per domain (LG1, wire 2.0.0; SET-U01; design §2.1, §3,
-- §4 M1.01–M1.16). Each is a singleton keyed `id boolean PRIMARY KEY DEFAULT
-- true CHECK (id)`, or two tiers (`day`, `eval`: one global row with location
-- NULL plus one per campus), or key/scope rows (`pay`), so audit_capture() can
-- name every row (M1.18). Every key is a typed column seeded with §3's value;
-- NOT SEEDED keys are NULL and no reader defaults them. Which role may edit a
-- key and which keys are inert live in src/lib/settingsRegistry.ts. Each table
-- is revoked from anon/authenticated as it is created (design §4 preamble).
-- Not created in v1: boarding_settings, board_train_settings,
-- private_lesson_settings (M1.03, M1.04, M1.14). staff_settings (M1.21, P02)
-- needs M1.19's rebuilt staff_role.
-- ----------------------------------------------------------------------------

-- M1.01 (S01, SET-U01 ← ACCT-U02) — the `acct` settings domain.
-- design §4 LG1 (design.md:6131), seeds §3.15. Every key is stored only in v1
-- except acct.signup_field_requirement_map (signup_fields), which PATCH /me and
-- the booking pre-check read. locked_account_view_mode is NOT SEEDED: NULL, and
-- no reader may default it.
CREATE TABLE account_settings (
  id                                          boolean PRIMARY KEY DEFAULT true CHECK (id),
  email_verification_grace_days               integer NOT NULL CHECK (email_verification_grace_days >= 0),
  close_blocked_by_pending_refund_enabled     boolean NOT NULL,
  close_auto_refund_fraction                  numeric NOT NULL CHECK (close_auto_refund_fraction BETWEEN 0 AND 1),
  reactivation_restores_expired_value_enabled boolean NOT NULL,
  locked_account_view_mode                    text CHECK (locked_account_view_mode IN ('lock_screen', 'actions_refused')),
  -- service → 'refund' | 'none', for group-class and boarding
  pause_reserved_service_return_mode          jsonb NOT NULL,
  -- the signup field → 'off' | 'asked' | 'mandatory' map (acct.signup_field_requirement_map)
  signup_fields                               jsonb NOT NULL,
  updated_at                                  timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                         uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON account_settings FROM anon, authenticated;

INSERT INTO account_settings (
  email_verification_grace_days, close_blocked_by_pending_refund_enabled, close_auto_refund_fraction,
  reactivation_restores_expired_value_enabled, locked_account_view_mode,
  pause_reserved_service_return_mode, signup_fields
) VALUES (
  7, true, 0, false, NULL,
  '{"group-class": "refund", "boarding": "refund"}',
  '{"name": "mandatory", "phone": "mandatory", "email": "mandatory", "location": "mandatory", "emergency_contact": "mandatory", "address": "asked"}'
);

-- M1.02 (S01, SET-U01 ← ALUM-U06) — the `alum` settings domain.
-- design §4 LG1 (design.md:6132), seeds §3.11.
CREATE TABLE alumni_settings (
  id                                      boolean PRIMARY KEY DEFAULT true CHECK (id),
  recheck_after_months_unseen             integer NOT NULL CHECK (recheck_after_months_unseen > 0),
  recheck_due_mirrors_reeval_due_enabled  boolean NOT NULL,
  updated_at                              timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                     uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON alumni_settings FROM anon, authenticated;

INSERT INTO alumni_settings (recheck_after_months_unseen, recheck_due_mirrors_reeval_due_enabled)
VALUES (6, true);

-- M1.05 (S01, SET-U01 ← CASH-U07) — the `cash` settings domain.
-- design §4 LG1 (design.md:6133), seeds §3.9. Every column is stored only (R2:
-- no in-person invoice exists in v1). cash.due_event is one jsonb column, service
-- → due event (boarding NOT SEEDED: null); there is no cash_due_event_settings table.
-- No package entry and no 'purchase' event: §1.1 never builds that rule
-- (design.md:672, :729-730), which outranks §3.9's and M1.05's "package
-- purchase" (DECISIONS 53, D1).
CREATE TABLE cash_settings (
  id                                boolean PRIMARY KEY DEFAULT true CHECK (id),
  unpaid_checkout_block_enabled     boolean NOT NULL,
  pack_grant_on_promise_enabled     boolean NOT NULL,
  did_not_pay_undo_window_hours     integer NOT NULL CHECK (did_not_pay_undo_window_hours >= 0),
  pack_partial_payment_destination  text NOT NULL CHECK (pack_partial_payment_destination IN ('account-credit', 'cash-refund')),
  bounced_check_fee_cents           integer NOT NULL CHECK (bounced_check_fee_cents >= 0),
  due_event_by_service              jsonb NOT NULL,
  updated_at                        timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id               uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON cash_settings FROM anon, authenticated;

INSERT INTO cash_settings (
  unpaid_checkout_block_enabled, pack_grant_on_promise_enabled, did_not_pay_undo_window_hours,
  pack_partial_payment_destination, bounced_check_fee_cents, due_event_by_service
) VALUES (
  true, false, 24, 'account-credit', 0,
  '{"day-school": "drop-off", "day-care": "drop-off", "group-class": "first-meeting-start", "walk-in": "front-desk-or-pickup", "event": "event-start", "private-lesson": "close-out", "board-and-train": "close-out", "boarding": null}'
);

-- M1.06 (S01, SET-U01 ← CRED-U02) — the `cred` settings domain.
-- design §4 LG1 (design.md:6134), seeds §3.5. Credits expire from day one
-- (expiry_enforced_enabled true, answer 3) with one 7-day notice — and at least
-- one notice, always: the lead list is never empty (DECISIONS 61); no clawback
-- columns, no hand-grant cap (A3, R6, RULING §5). This is the one store of
-- cred.expiry_warning_lead_days (question 35 → (b)).
CREATE TABLE credit_settings (
  id                                        boolean PRIMARY KEY DEFAULT true CHECK (id),
  expiry_enforced_enabled                   boolean NOT NULL,
  expiry_warning_lead_days                  integer[] NOT NULL
    CHECK (cardinality(expiry_warning_lead_days) > 0
           AND 0 <= ALL (expiry_warning_lead_days)
           AND array_position(expiry_warning_lead_days, NULL) IS NULL),
  manual_grant_expiry_months                integer NOT NULL CHECK (manual_grant_expiry_months > 0),
  returned_credit_expiry_months             integer NOT NULL CHECK (returned_credit_expiry_months >= 0),
  booking_outlives_lot_expiry_enabled       boolean NOT NULL,
  single_day_purchase_max_count             integer NOT NULL CHECK (single_day_purchase_max_count > 0),
  account_deletion_expires_credits_enabled  boolean NOT NULL,
  dispute_auto_reversal_enabled             boolean NOT NULL,
  pause_daily_expiry_extension_days         integer NOT NULL CHECK (pause_daily_expiry_extension_days >= 0),
  unpaid_payment_auto_reversal_enabled      boolean NOT NULL,
  updated_at                                timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                       uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON credit_settings FROM anon, authenticated;

INSERT INTO credit_settings (
  expiry_enforced_enabled, expiry_warning_lead_days, manual_grant_expiry_months,
  returned_credit_expiry_months, booking_outlives_lot_expiry_enabled, single_day_purchase_max_count,
  account_deletion_expires_credits_enabled, dispute_auto_reversal_enabled,
  pause_daily_expiry_extension_days, unpaid_payment_auto_reversal_enabled
) VALUES (
  true, '{7}', 1,
  1, false, 30,
  true, false,
  1, false
);

-- M1.07 (S01, SET-U01 ← DAY-U02, STAFF-U42) — the `day` settings domain.
-- design §4 LG1 (design.md:6141), seeds §3.4, offerings E03 (design §2.6).
-- Two tiers in one table: ONE global row
-- (location NULL) and one row per campus, each tier's columns NOT NULL on its
-- own rows and NULL on the other's (the tier CHECK). No day-school price column
-- (the $60 single day is a credit_packages row, R1) and no lookback column.
-- open_weekdays_list is ISO weekdays, 1 = Monday … 7 = Sunday. Times are
-- America/Chicago wall-clock. `offerings` is the campus's service document,
-- service → {offered, client_visible, name, description} (E03), every service at
-- every campus. Whether a service runs at a campus has ONE store, its
-- `offered` here: the §3.4 keys day.day_school_offered_flag and
-- day.daycare_offered_flag are names for offerings['day-school'|'day-care']
-- .offered, not columns (DECISIONS 53, D2). name and description are NOT SEEDED
-- (no design line gives their text, D6): null, and no reader defaults them.
-- No capacity_override_dogs column: its store is the per-date day_capacity row (D3).
CREATE TABLE day_program_settings (
  location                                   text REFERENCES locations(slug),  -- NULL = the global row
  -- the global row
  booking_horizon_months                     integer CHECK (booking_horizon_months > 0),
  max_dogs_per_booking_count                 integer CHECK (max_dogs_per_booking_count > 0),
  day_school_one_on_one_minutes              integer CHECK (day_school_one_on_one_minutes > 0),
  occupied_block_end_time                    time,
  midstay_day_charge_fraction                numeric CHECK (midstay_day_charge_fraction BETWEEN 0 AND 1),
  sent_home_before_training_return_fraction  numeric CHECK (sent_home_before_training_return_fraction BETWEEN 0 AND 1),
  sent_home_after_training_return_fraction   numeric CHECK (sent_home_after_training_return_fraction IN (0, 1)),
  closure_return_fraction                    numeric CHECK (closure_return_fraction BETWEEN 0 AND 1),
  after_school_price_cents                   integer CHECK (after_school_price_cents >= 0),
  -- each campus row
  offerings                                  jsonb,
  open_weekdays_list                         integer[] CHECK (open_weekdays_list <@ ARRAY[1, 2, 3, 4, 5, 6, 7]),
  daily_capacity_dogs                        integer CHECK (daily_capacity_dogs >= 0),
  dropoff_open_time                          time,
  dropoff_close_time                         time,
  pickup_open_time                           time,
  pickup_close_time                          time,
  same_day_cutoff_time                       time,
  late_pickup_call_time                      time,
  late_pickup_grace_minutes                  integer CHECK (late_pickup_grace_minutes >= 0),
  late_pickup_fee_cents                      integer CHECK (late_pickup_fee_cents >= 0),
  after_school_start_time                    time,
  after_school_end_time                      time,
  after_school_capacity_count                integer CHECK (after_school_capacity_count >= 0),
  updated_at                                 timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                        uuid REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT day_program_settings_tier_check CHECK (
    CASE WHEN location IS NULL THEN
      num_nulls(booking_horizon_months, max_dogs_per_booking_count, day_school_one_on_one_minutes,
                occupied_block_end_time, midstay_day_charge_fraction,
                sent_home_before_training_return_fraction, sent_home_after_training_return_fraction,
                closure_return_fraction, after_school_price_cents) = 0
      AND num_nonnulls(offerings, open_weekdays_list, daily_capacity_dogs, dropoff_open_time,
                       dropoff_close_time, pickup_open_time, pickup_close_time, same_day_cutoff_time,
                       late_pickup_call_time, late_pickup_grace_minutes, late_pickup_fee_cents,
                       after_school_start_time, after_school_end_time, after_school_capacity_count) = 0
    ELSE
      num_nulls(offerings, open_weekdays_list, daily_capacity_dogs, dropoff_open_time,
                dropoff_close_time, pickup_open_time, pickup_close_time, same_day_cutoff_time,
                late_pickup_call_time, late_pickup_grace_minutes, late_pickup_fee_cents,
                after_school_start_time, after_school_end_time, after_school_capacity_count) = 0
      AND num_nonnulls(booking_horizon_months, max_dogs_per_booking_count, day_school_one_on_one_minutes,
                       occupied_block_end_time, midstay_day_charge_fraction,
                       sent_home_before_training_return_fraction, sent_home_after_training_return_fraction,
                       closure_return_fraction, after_school_price_cents) = 0
    END
  )
);
REVOKE ALL ON day_program_settings FROM anon, authenticated;

-- Exactly one global row; at most one row per campus.
CREATE UNIQUE INDEX day_program_settings_global_uniq
  ON day_program_settings ((location IS NULL)) WHERE location IS NULL;
CREATE UNIQUE INDEX day_program_settings_location_uniq
  ON day_program_settings (location) WHERE location IS NOT NULL;

INSERT INTO day_program_settings (
  location, booking_horizon_months, max_dogs_per_booking_count, day_school_one_on_one_minutes,
  occupied_block_end_time, midstay_day_charge_fraction, sent_home_before_training_return_fraction,
  sent_home_after_training_return_fraction, closure_return_fraction, after_school_price_cents
) VALUES (
  NULL, 3, 5, 20,
  '17:00', 1, 1,
  0, 1, 0
);

-- M5.24 (P49; wire 9.0.0; build DECISIONS 393): private-lesson and board-and-train are
-- offered and shown at both campuses; boarding stays off, opened per family on Shanthi's
-- switch. `rs1-steps.test.ts` holds this seed equal to the step's own result.
-- M5.34 (plan one-off O-BUGS3, her bug #40; DECISIONS 677 (1), 704): day care is offered
-- and shown at Fayetteville too; its 15 daily places are the campus's one count, shared
-- with day school. `rs6-steps.test.ts` holds this seed equal to M5.24 then M5.34.
INSERT INTO day_program_settings (
  location, offerings, open_weekdays_list, daily_capacity_dogs,
  dropoff_open_time, dropoff_close_time, pickup_open_time, pickup_close_time,
  same_day_cutoff_time, late_pickup_call_time, late_pickup_grace_minutes, late_pickup_fee_cents,
  after_school_start_time, after_school_end_time, after_school_capacity_count
) VALUES (
  'fayetteville',
  '{"day-school": {"offered": true, "client_visible": true, "name": null, "description": null},
    "day-care": {"offered": true, "client_visible": true, "name": null, "description": null},
    "group-class": {"offered": true, "client_visible": true, "name": null, "description": null},
    "evaluation": {"offered": true, "client_visible": true, "name": null, "description": null},
    "private-lesson": {"offered": true, "client_visible": true, "name": null, "description": null},
    "board-and-train": {"offered": true, "client_visible": true, "name": null, "description": null},
    "boarding": {"offered": false, "client_visible": false, "name": null, "description": null}}',
  '{1,2,3,4,5}', 15,
  '07:30', '08:30', '16:30', '17:30',
  '07:30', '17:30', 0, 0,
  '17:30', '18:30', 10
), (
  'bentonville',
  '{"day-school": {"offered": true, "client_visible": true, "name": null, "description": null},
    "day-care": {"offered": true, "client_visible": true, "name": null, "description": null},
    "group-class": {"offered": true, "client_visible": true, "name": null, "description": null},
    "evaluation": {"offered": true, "client_visible": true, "name": null, "description": null},
    "private-lesson": {"offered": true, "client_visible": true, "name": null, "description": null},
    "board-and-train": {"offered": true, "client_visible": true, "name": null, "description": null},
    "boarding": {"offered": false, "client_visible": false, "name": null, "description": null}}',
  '{1,2,3,4,5}', 15,
  '07:30', '08:30', '16:30', '17:30',
  '07:30', '17:30', 0, 0,
  '17:30', '18:30', 5
);

-- M1.08 (S01, SET-U01 ← DOG-U02, E01) — the `dog` settings domain.
-- design §4 LG1 (design.md:6136), seeds §3.1. DOG-U02's table plus the four E01
-- gate switches and card_required_for_evaluation_booking_enabled (true, 05- #8),
-- which supersedes DOG-U02's nullable card_required_for_evaluation_booking (D4).
-- No descriptor_list column (dog_descriptors is the one store), no
-- intake_field_override_mode. The gate keys are inert until P06/P09 (re-cut 11-02).
CREATE TABLE dog_gate_settings (
  id                                            boolean PRIMARY KEY DEFAULT true CHECK (id),
  spay_neuter_required_by_age_months            integer NOT NULL CHECK (spay_neuter_required_by_age_months > 0),
  spay_neuter_gated_categories                  service_category[] NOT NULL,
  spay_neuter_reminder_time                     time NOT NULL,  -- America/Chicago
  card_required_at_board_train_confirm          boolean NOT NULL,
  card_required_for_evaluation_booking_enabled  boolean NOT NULL DEFAULT true,
  gate_card_on_file_enabled                     boolean NOT NULL,
  gate_evaluation_enabled                       boolean NOT NULL,
  gate_vaccines_enabled                         boolean NOT NULL,
  gate_agreements_enabled                       boolean NOT NULL,
  gate_override_allowed_gate_keys               text[] NOT NULL,
  staff_dog_exempt_gate_keys                    text[] NOT NULL,
  updated_at                                    timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                           uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON dog_gate_settings FROM anon, authenticated;

INSERT INTO dog_gate_settings (
  spay_neuter_required_by_age_months, spay_neuter_gated_categories, spay_neuter_reminder_time,
  card_required_at_board_train_confirm, card_required_for_evaluation_booking_enabled,
  gate_card_on_file_enabled, gate_evaluation_enabled, gate_vaccines_enabled, gate_agreements_enabled,
  gate_override_allowed_gate_keys, staff_dog_exempt_gate_keys
) VALUES (
  6, '{day-school,day-care}', '09:00',
  true, true,
  true, true, true, true,
  '{custom}', '{card-on-file}'
);

-- M1.09 (S01, SET-U01 ← EVAL-U08) — the `eval` settings domain.
-- design §4 LG1 (design.md:6137), seeds §3.2. Two tiers with tier CHECKs: the
-- global row (location NULL) carries reeval_after_months_unseen (NULL = the
-- clock is off, EVAL-53; DECISIONS 62; seeded 3) and failed_rebook_wait_hours
-- (required there); each campus row carries max_per_day_dogs (NULL = no limit,
-- which is its seed). No price column — eval.price_cents is the
-- campus's evaluation service_rates row — and no verdict_correction_window_hours.
CREATE TABLE evaluation_settings (
  location                     text REFERENCES locations(slug),  -- NULL = the global row
  reeval_after_months_unseen   integer CHECK (reeval_after_months_unseen > 0),
  failed_rebook_wait_hours     integer CHECK (failed_rebook_wait_hours >= 0),
  max_per_day_dogs             integer CHECK (max_per_day_dogs > 0),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id          uuid REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT evaluation_settings_tier_check CHECK (
    CASE WHEN location IS NULL
      THEN failed_rebook_wait_hours IS NOT NULL AND max_per_day_dogs IS NULL
      ELSE reeval_after_months_unseen IS NULL AND failed_rebook_wait_hours IS NULL
    END
  )
);
REVOKE ALL ON evaluation_settings FROM anon, authenticated;

-- Exactly one global row; at most one row per campus.
CREATE UNIQUE INDEX evaluation_settings_global_uniq
  ON evaluation_settings ((location IS NULL)) WHERE location IS NULL;
CREATE UNIQUE INDEX evaluation_settings_location_uniq
  ON evaluation_settings (location) WHERE location IS NOT NULL;

INSERT INTO evaluation_settings (location, reeval_after_months_unseen, failed_rebook_wait_hours, max_per_day_dogs)
VALUES
  (NULL,           3,    0,    NULL),
  ('fayetteville', NULL, NULL, NULL),
  ('bentonville',  NULL, NULL, NULL);

-- M1.10 (S01, SET-U01 ← MIG-U02) — the `mig` settings domain.
-- design §4 LG1 (design.md:6138), seeds §3.16. No invite_link_lifetime_days,
-- no expiry-anchor column and no migration_expiry_anchor type: every imported
-- lot dates from its family's import (Allison s04, s06).
CREATE TABLE migration_settings (
  id                                boolean PRIMARY KEY DEFAULT true CHECK (id),
  pilot_family_count                integer NOT NULL CHECK (pilot_family_count > 0),
  full_transfer_after_pilot_months  integer NOT NULL CHECK (full_transfer_after_pilot_months > 0),
  import_credit_balances_enabled    boolean NOT NULL,
  imported_credit_expiry_months     integer NOT NULL CHECK (imported_credit_expiry_months > 0),
  import_unpaid_balances_enabled    boolean NOT NULL,
  invite_recent_within_months       integer NOT NULL CHECK (invite_recent_within_months > 0),
  gingr_retention_billing_cycles    integer NOT NULL CHECK (gingr_retention_billing_cycles > 0),
  updated_at                        timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id               uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON migration_settings FROM anon, authenticated;

INSERT INTO migration_settings (
  pilot_family_count, full_transfer_after_pilot_months, import_credit_balances_enabled,
  imported_credit_expiry_months, import_unpaid_balances_enabled, invite_recent_within_months,
  gingr_retention_billing_cycles
) VALUES (5, 1, true, 1, true, 12, 1);

-- M1.11 (S01, SET-U01 ← MSG-U02) — the `msg` settings domain.
-- design §4 LG1 (design.md:6139), seeds §3.13. The two responders are set by
-- `npm run staff:provision` after the staff rows exist, never by a migration.
CREATE TABLE messaging_settings (
  id                                 boolean PRIMARY KEY DEFAULT true CHECK (id),
  referral_subtopic_enabled          boolean NOT NULL,
  school_default_responder_staff_id  uuid REFERENCES staff(id) ON DELETE SET NULL,
  school_backup_responder_staff_id   uuid REFERENCES staff(id) ON DELETE SET NULL,
  school_default_responder_out       boolean NOT NULL,
  video_max_duration_seconds         integer NOT NULL CHECK (video_max_duration_seconds > 0),
  video_max_size_mb                  integer NOT NULL CHECK (video_max_size_mb > 0),
  max_attachments_per_message        integer NOT NULL CHECK (max_attachments_per_message > 0),
  max_text_length_chars              integer NOT NULL CHECK (max_text_length_chars > 0),
  request_reply_window_hours         integer NOT NULL CHECK (request_reply_window_hours > 0),
  reply_signature_mode               text NOT NULL DEFAULT 'staffer_first_name'
    CHECK (reply_signature_mode IN ('staffer_first_name', 'school_name')),
  -- M5.49 (item 103, Slice 2; wire 9.3.0-pre.15): how long a request waits before the staff card
  -- turns late, and how long her request stays open before it runs out. Named CHECKs, so a
  -- database born here and one that took M5.49 hold the same names.
  request_staff_reminder_hours       integer NOT NULL DEFAULT 12
    CONSTRAINT messaging_settings_request_staff_reminder_hours_check
      CHECK (request_staff_reminder_hours BETWEEN 1 AND 48),
  request_expiry_hours               integer NOT NULL DEFAULT 48
    CONSTRAINT messaging_settings_request_expiry_hours_check
      CHECK (request_expiry_hours BETWEEN 24 AND 48),
  updated_at                         timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON messaging_settings FROM anon, authenticated;

INSERT INTO messaging_settings (
  referral_subtopic_enabled, school_default_responder_staff_id, school_backup_responder_staff_id,
  school_default_responder_out, video_max_duration_seconds, video_max_size_mb,
  max_attachments_per_message, max_text_length_chars, request_reply_window_hours, reply_signature_mode
) VALUES (false, NULL, NULL, false, 60, 100, 10, 4000, 24, 'staffer_first_name');

-- M1.12 (S01, SET-U01 ← NOTIF-U02) — the `notif` settings domain.
-- design §4 LG1 (design.md:6140), seeds §3.12. Times are America/Chicago.
-- email_sender_address is NULL until Allison supplies it (the preflight refuses
-- a pilot without it). No push_receipt_check_delay_minutes.
CREATE TABLE notification_settings (
  id                                    boolean PRIMARY KEY DEFAULT true CHECK (id),
  quiet_hours_start_time                time NOT NULL,
  quiet_hours_end_time                  time NOT NULL,
  quiet_hours_bypass_types              text[] NOT NULL,
  scan_send_time                        time NOT NULL,
  booking_reminder_lead_hours           integer NOT NULL CHECK (booking_reminder_lead_hours >= 0),
  card_expiry_warning_days_before       integer NOT NULL CHECK (card_expiry_warning_days_before >= 0),
  email_sender_address                  text,
  broadcast_audience_list               text[] NOT NULL
    CHECK (broadcast_audience_list <@ ARRAY['everyone', 'campus', 'class', 'day-school-families']),
  cash_payment_due_reminder_lead_hours  integer NOT NULL CHECK (cash_payment_due_reminder_lead_hours >= 0),
  email_sender_display_name             text NOT NULL DEFAULT 'NWA School for Dogs',
  -- program → 'push_only' | 'push_then_email'
  reminder_channel_by_program           jsonb NOT NULL,
  expiry_notice_channel                 text NOT NULL DEFAULT 'push_then_email'
    CHECK (expiry_notice_channel IN ('push_only', 'push_then_email')),
  email_inflight_alarm_minutes          integer NOT NULL DEFAULT 5 CHECK (email_inflight_alarm_minutes > 0),
  -- M5.49 (item 103, Slice 2; wire 9.3.0-pre.15): a private lesson's second reminder, this many
  -- hours before it (0: none), and the prep line both its reminders end with. Named CHECKs.
  lesson_second_reminder_lead_hours     integer NOT NULL DEFAULT 2
    CONSTRAINT notification_settings_lesson_second_reminder_lead_hours_check
      CHECK (lesson_second_reminder_lead_hours BETWEEN 0 AND 12),
  lesson_prep_text                      text NOT NULL DEFAULT 'Bring treats and a 6 ft leash.'
    CONSTRAINT notification_settings_lesson_prep_text_check
      CHECK (char_length(lesson_prep_text) BETWEEN 1 AND 120),
  updated_at                            timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                   uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON notification_settings FROM anon, authenticated;

INSERT INTO notification_settings (
  quiet_hours_start_time, quiet_hours_end_time, quiet_hours_bypass_types, scan_send_time,
  booking_reminder_lead_hours, card_expiry_warning_days_before, email_sender_address,
  broadcast_audience_list, cash_payment_due_reminder_lead_hours, email_sender_display_name,
  reminder_channel_by_program, expiry_notice_channel, email_inflight_alarm_minutes
) VALUES (
  '21:00', '08:00', '{payment-failed,closure,staff-reply}', '08:00',
  24, 7, NULL,
  '{everyone,campus,class,day-school-families}', 24, 'NWA School for Dogs',
  '{"day-school": "push_only", "day-care": "push_then_email", "group-class": "push_then_email", "evaluation": "push_then_email"}',
  'push_then_email', 5
);

-- M1.13 (S01, SET-U01 ← PAY-U02; PAY-U05, PAY-U07, PAY-U14) — the `pay` domain.
-- design §4 LG1 (design.md:6141), seeds §3.7. PAY-U02's key/value shape, scope
-- 'global' for an org-wide row and a service (or 'package', 'retail', 'event')
-- for charge_timing_mode, the one per-service key. Seeded whole here (M3.04's
-- inserts move in). No payment_setting_changes table: audit_log is the history.
-- max_sessions_per_booking_count, automatic_return_instrument_mode,
-- charge_timing_mode and price_change_notice_days are stored only in v1.
-- The value CHECK holds each seeded key's shape and bounds; a key with no
-- clause is accepted as any jsonb (the store is generic by design).
CREATE TABLE payment_settings (
  key                  text NOT NULL,
  scope                text NOT NULL DEFAULT 'global',
  value                jsonb NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id  uuid REFERENCES staff(id) ON DELETE SET NULL,
  PRIMARY KEY (key, scope),
  CONSTRAINT payment_settings_scope_check CHECK ((key = 'charge_timing_mode') = (scope <> 'global')),
  CONSTRAINT payment_settings_value_check CHECK (
    CASE
      WHEN key IN ('card_attempts_max_count', 'seat_hold_max_minutes', 'processing_hold_max_minutes',
                   'refund_any_role_limit_cents', 'price_change_notice_days',
                   'max_sessions_per_booking_count')
        THEN CASE
          WHEN jsonb_typeof(value) <> 'number' THEN false
          WHEN (value::text)::numeric <> trunc((value::text)::numeric) THEN false
          WHEN key = 'card_attempts_max_count' THEN (value::text)::numeric BETWEEN 1 AND 5
          WHEN key = 'seat_hold_max_minutes' THEN (value::text)::numeric BETWEEN 1 AND 5
          WHEN key = 'processing_hold_max_minutes' THEN (value::text)::numeric BETWEEN 1 AND 60
          WHEN key = 'max_sessions_per_booking_count' THEN (value::text)::numeric >= 1
          ELSE (value::text)::numeric >= 0
        END
      WHEN key IN ('custom_invoice_kind_list', 'custom_invoice_card_kind_list')
        THEN jsonb_typeof(value) = 'array'
      WHEN key = 'charge_timing_mode'
        THEN value IN ('"at_confirm"'::jsonb, '"at_close_out"'::jsonb)
      WHEN key = 'automatic_return_instrument_mode'
        THEN value = '"original_card"'::jsonb
      ELSE true
    END
  )
);
REVOKE ALL ON payment_settings FROM anon, authenticated;

INSERT INTO payment_settings (key, scope, value) VALUES
  ('card_attempts_max_count',          'global',          '3'),
  ('seat_hold_max_minutes',            'global',          '2'),
  ('processing_hold_max_minutes',      'global',          '10'),
  ('custom_invoice_kind_list',         'global',          '["vet-bill", "damage", "other"]'),
  ('custom_invoice_card_kind_list',    'global',          '["vet-bill", "damage"]'),
  ('refund_any_role_limit_cents',      'global',          '0'),
  ('price_change_notice_days',         'global',          '30'),
  ('max_sessions_per_booking_count',   'global',          '30'),
  ('automatic_return_instrument_mode', 'global',          '"original_card"'),
  ('charge_timing_mode',               'private-lesson',  '"at_close_out"'),
  ('charge_timing_mode',               'board-and-train', '"at_close_out"'),
  ('charge_timing_mode',               'day-school',      '"at_confirm"'),
  ('charge_timing_mode',               'group-class',     '"at_confirm"'),
  ('charge_timing_mode',               'package',         '"at_confirm"'),
  ('charge_timing_mode',               'retail',          '"at_confirm"'),
  ('charge_timing_mode',               'event',           '"at_confirm"');

-- M1.15 (S01, SET-U01 ← RPT-U02) — the `rpt` settings domain.
-- design §4 LG1 (design.md:6143), seeds §3.17. media_max_upload_megabytes is
-- bounded 1..25, 25 being MAX_UPLOAD_BYTES: it can only be lowered in v1 (q101).
-- curriculum_levels is M9.03's table, not a column here.
CREATE TABLE reports_settings (
  id                             boolean PRIMARY KEY DEFAULT true CHECK (id),
  events_enabled                 boolean NOT NULL,
  event_max_dogs_per_rsvp        integer NOT NULL CHECK (event_max_dogs_per_rsvp > 0),
  gallery_enabled                boolean NOT NULL,
  gallery_max_dogs               integer NOT NULL CHECK (gallery_max_dogs > 0),
  gallery_rate_limit_per_minute  integer NOT NULL CHECK (gallery_rate_limit_per_minute > 0),
  media_max_upload_megabytes     integer NOT NULL CHECK (media_max_upload_megabytes BETWEEN 1 AND 25),
  updated_at                     timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id            uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON reports_settings FROM anon, authenticated;

INSERT INTO reports_settings (
  events_enabled, event_max_dogs_per_rsvp, gallery_enabled, gallery_max_dogs,
  gallery_rate_limit_per_minute, media_max_upload_megabytes
) VALUES (false, 5, false, 60, 60, 25);

-- M1.16 (S01, SET-U01 ← VAX-U08) — the `vax` settings domain.
-- design §4 LG1 (design.md:6144), seeds §3.3. The catalog keys (which vaccines,
-- their labels, gate and exemption flags) are required_vaccines columns, not here.
CREATE TABLE vaccine_settings (
  id                                   boolean PRIMARY KEY DEFAULT true CHECK (id),
  proof_file_types                     text[] NOT NULL,
  typical_full_vaccination_age_months  integer NOT NULL CHECK (typical_full_vaccination_age_months > 0),
  updated_at                           timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                  uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON vaccine_settings FROM anon, authenticated;

INSERT INTO vaccine_settings (proof_file_types, typical_full_vaccination_age_months)
VALUES ('{application/pdf,image/jpeg,image/png,image/heic,image/heif}', 4);

-- M1.21 (S02, SET-U01 ← STAFF-U14; STAFF-U07, PAY-U25, CASH-U20) — the `staff`
-- settings domain: who may use each money verb, and the portal's idle sign-out.
-- design §4 LG1 (design.md:6153), §1.1:687-701, seeds §3.14. Every key is
-- `roles` class (owner only); the owner role passes every list whatever it
-- holds (STAFF-09). Each list is non-empty by its own CHECK; read as a set.
CREATE TABLE staff_settings (
  id                           boolean PRIMARY KEY DEFAULT true CHECK (id),
  refund_roles                 staff_role[] NOT NULL CHECK (cardinality(refund_roles) > 0),
  credit_hand_edit_roles       staff_role[] NOT NULL CHECK (cardinality(credit_hand_edit_roles) > 0),
  desk_sale_roles              staff_role[] NOT NULL CHECK (cardinality(desk_sale_roles) > 0),
  custom_invoice_roles         staff_role[] NOT NULL CHECK (cardinality(custom_invoice_roles) > 0),
  cash_day_totals_roles        staff_role[] NOT NULL CHECK (cardinality(cash_day_totals_roles) > 0),
  portal_idle_signout_minutes  integer NOT NULL DEFAULT 30
                                 CHECK (portal_idle_signout_minutes BETWEEN 1 AND 60),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id          uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON staff_settings FROM anon, authenticated;

INSERT INTO staff_settings (
  refund_roles, credit_hand_edit_roles, desk_sale_roles, custom_invoice_roles,
  cash_day_totals_roles, portal_idle_signout_minutes
) VALUES (
  '{owner,manager}', '{owner,manager}', '{owner,manager,trainer}', '{owner,manager}',
  '{owner,manager,trainer}', 30
);

-- M5.07 (CXL-U02's two tables, landed at LG5 with CXL-U09; design §4 M5.07, §3.8).
-- Every cxl.* key is SEEDED AND STORED ONLY (money cut 3): no v1 reader, no
-- settings route over either table until CXL-U02 (P21) adds the `cxl` domain, its
-- shapes and its registry rows together. The one exception is
-- `per_dog_cancel_enabled`, seeded on and read by the owner's one-dog cancel
-- (s11). One row per service category on the first table; the boarding row is
-- `unset`, its fractions NOT SEEDED. NOT SEEDED keys are NULL. Both tables are
-- audited (below) and revoked here, as they are created.
CREATE TABLE cancellation_policy_settings (
  category                          text PRIMARY KEY,
  window_state                      text NOT NULL CHECK (window_state IN ('unset', 'none', 'hours')),
  window_hours                      integer CHECK (window_hours > 0),
  forfeit_fraction                  numeric CHECK (forfeit_fraction BETWEEN 0 AND 1),
  no_show_forfeit_fraction          numeric CHECK (no_show_forfeit_fraction BETWEEN 0 AND 1),
  flat_fee_cents                    integer CHECK (flat_fee_cents >= 0),
  unpaid_no_show_close_after_hours  integer NOT NULL CHECK (unpaid_no_show_close_after_hours > 0),
  no_show_declare_mode              text CHECK (no_show_declare_mode IN ('staff_only', 'auto_after_hours')),
  updated_at                        timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id               uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON cancellation_policy_settings FROM anon, authenticated;

INSERT INTO cancellation_policy_settings (
  category, window_state, window_hours, forfeit_fraction, no_show_forfeit_fraction,
  flat_fee_cents, unpaid_no_show_close_after_hours, no_show_declare_mode
) VALUES
  ('day-school',      'none',  NULL, 0,    0,    0,    24, 'staff_only'),
  ('day-care',        'none',  NULL, 0,    0,    0,    24, 'staff_only'),
  ('group-class',     'none',  NULL, 0,    0,    0,    24, 'staff_only'),
  ('private-lesson',  'none',  NULL, 0,    0,    0,    24, 'staff_only'),
  ('board-and-train', 'none',  NULL, 0,    0,    0,    24, 'staff_only'),
  ('boarding',        'unset', NULL, NULL, NULL, NULL, 24, NULL),
  ('evaluation',      'none',  NULL, 0,    0,    0,    24, 'staff_only');

CREATE TABLE cancellation_global_settings (
  id                                                       boolean PRIMARY KEY DEFAULT true CHECK (id),
  per_dog_cancel_enabled                                   boolean NOT NULL,
  staff_entered_client_cancel_follows_owner_rules_enabled  boolean NOT NULL,
  staff_initiated_cancel_full_return_enabled               boolean NOT NULL,
  class_missed_meeting_money_return_mode                   text,
  started_run_cancel_return_mode                           text,
  updated_at                                               timestamptz NOT NULL DEFAULT now(),
  updated_by_staff_id                                      uuid REFERENCES staff(id) ON DELETE SET NULL
);
REVOKE ALL ON cancellation_global_settings FROM anon, authenticated;

INSERT INTO cancellation_global_settings (
  per_dog_cancel_enabled, staff_entered_client_cancel_follows_owner_rules_enabled,
  staff_initiated_cancel_full_return_enabled
) VALUES (true, true, true);

-- ----------------------------------------------------------------------------
-- Credits — append-only ledger (replaces the mock mutable counter)
-- Δ 2026-06-18 (credit-expiry lot model), M4.10 (owner pools): credits are the
-- owner's, one pool per (owner, location, mode, tier), and they expire. Modeled
-- as LOTS, not a destructive sweep (the ledger stays append-only):
--   • A positive-delta row with lot_id NULL is a credit "lot" (source), and
--     expires_at is when it stops counting.
--   • A debit (delta<0) or a return (delta>0) names the lot it draws from or
--     goes back to, together with that lot's pool (the composite FK below), so a
--     row cannot spend another owner's lot. dog_id on a debit is the dog served;
--     a grant names no dog.
-- A lot pays a date only where lot_pays_date holds, and the booking core assigns
-- dates in two passes: see lib/creditPicker.ts.
-- NON-RETROACTIVE: expires_at is stamped once at grant from the row's months; a
-- later edit affects future purchases only. Balance counts only live lots (see
-- owner_credit_balance below).
-- Append-only by nature: NO expired_at — corrections are reversing entries.
-- ----------------------------------------------------------------------------
-- One row is one campus, program and tier; a key names one campus (M4.05), so the
-- campus copies of one pack carry different keys.
-- Effective-dated, mirroring service_rates: Δ 2026-06-08, each key tracks a sequence of
-- rows with non-overlapping [effective_from, effective_to) windows (effective_to NULL =
-- open-ended current). Repricing or retiring closes the current row's effective_to and
-- (for a reprice) inserts a new row, so a past purchase's package_id keeps pointing at
-- the exact price it bought. An expiry_months edit opens a new row the same way, or
-- corrects a row opened that same Chicago day in place (M4.05; PATCH
-- /staff/credit-packages/:key). Hence a surrogate `id` PK and UNIQUE(key, effective_from).
-- Retirement is the effective window, not a separate `active` flag (one mechanism, same
-- as service_rates). expiry_months is cred.package_expiry_months, and no other table
-- holds it.
CREATE TABLE credit_packages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key            text NOT NULL,                          -- e.g. 'school-2x-weekly-fayetteville'
  location       text NOT NULL REFERENCES locations(slug),  -- the one campus this row sells for
  mode           booking_mode NOT NULL,
  credits        integer NOT NULL CHECK (credits > 0),
  price_cents    integer NOT NULL CHECK (price_cents >= 0),
  label          text NOT NULL,
  is_popular     boolean NOT NULL DEFAULT false,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,      -- when this price takes effect
  effective_to   date,                                    -- NULL = open-ended (current). Close to retire/reprice.
  tier           text NOT NULL DEFAULT 'regular' CHECK (tier IN ('regular', 'alumni')),
  expiry_months  integer NOT NULL DEFAULT 1 CHECK (expiry_months > 0),
  single_day     boolean NOT NULL DEFAULT false,          -- one credit, sold by `count`
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,  -- M5.41: who wrote the row; NULL for seed and migration rows
  UNIQUE (key, effective_from)
);
-- M5.41 (her item 81; designs/o-offerings-crud.md §2.1, §2.3): one open row per key, and a row's terms
-- written once, so no code path and no hand edit can reprice a row a purchase points at. A price or credit
-- change is a new row; name, Popular, expiry_months and effective_to may move.
CREATE UNIQUE INDEX credit_packages_one_open_row_uidx
  ON credit_packages (key) WHERE effective_to IS NULL;

CREATE FUNCTION credit_packages_terms_fixed() RETURNS trigger AS $$
BEGIN
  IF NEW.key IS DISTINCT FROM OLD.key
     OR NEW.location IS DISTINCT FROM OLD.location
     OR NEW.mode IS DISTINCT FROM OLD.mode
     OR NEW.tier IS DISTINCT FROM OLD.tier
     OR NEW.single_day IS DISTINCT FROM OLD.single_day
     OR NEW.credits IS DISTINCT FROM OLD.credits
     OR NEW.price_cents IS DISTINCT FROM OLD.price_cents
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from THEN
    RAISE EXCEPTION 'credit_packages %: price, credits, key, campus, program, tier, single_day and effective_from are written once', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER credit_packages_terms_fixed BEFORE UPDATE ON credit_packages
  FOR EACH ROW EXECUTE FUNCTION credit_packages_terms_fixed();
REVOKE ALL ON FUNCTION credit_packages_terms_fixed() FROM PUBLIC, anon, authenticated;
-- M4.06: the ten rows of the catalog; then M5.25 (plan one-off O-CREDITS, her 553 (b)):
-- the Fayetteville day-school alumni pack closed (`effective_to = effective_from`, no live
-- day) and "Alumni Bentonville 10 Visits" live at Bentonville day care. Reference data, so
-- the test volume carries them too; the fingerprint reads no rows, so the rehearsal's row
-- check, test/contracts/lg4-p18-steps.test.ts and rs2-steps.test.ts prove the steps agree.
-- M5.34 (plan one-off O-BUGS3, her bug #40; DECISIONS 704): Fayetteville day care sold as
-- Bentonville's, a 10-pack at $350.00 and a single day at $35.00. rs6-steps.test.ts holds
-- the step equal. M5.35 (plan one-off O-FAY-ALUMNI, her bug #73; DECISIONS 871): the alumni
-- Fayetteville Day Care 10-pack, $320.00 for 10, Bentonville's alumni pack but its key, campus
-- and label; alumni credits pay day care at the campus that sold them. rs7-steps.test.ts
-- holds the step equal.
INSERT INTO credit_packages (key, location, mode, tier, credits, price_cents, label, is_popular, single_day, expiry_months, effective_from, effective_to) VALUES
  ('school-2x-weekly-fayetteville', 'fayetteville', 'school', 'regular', 8, 45600, 'Fayetteville 2x Weekly', false, false, 1, '2026-01-01', NULL),
  ('school-3x-weekly-fayetteville', 'fayetteville', 'school', 'regular', 12, 64800, 'Fayetteville 3x Weekly', true, false, 1, '2026-01-01', NULL),
  ('school-alumni-10-fayetteville', 'fayetteville', 'school', 'alumni', 10, 32000, 'Alumni Fayetteville 10 Visits', false, false, 1, '2026-01-01', '2026-01-01'),
  ('single-day-school-fayetteville', 'fayetteville', 'school', 'regular', 1, 6000, 'Single Day School Day · Fayetteville', false, true, 1, '2026-01-01', NULL),
  ('daycare-10-fayetteville', 'fayetteville', 'daycare', 'regular', 10, 35000, 'Fayetteville Day Care Package', false, false, 1, '2026-01-01', NULL),
  ('single-day-daycare-fayetteville', 'fayetteville', 'daycare', 'regular', 1, 3500, 'Single Day Care Day · Fayetteville', false, true, 1, '2026-01-01', NULL),
  ('daycare-alumni-10-fayetteville', 'fayetteville', 'daycare', 'alumni', 10, 32000, 'Alumni Fayetteville Day Care 10 Visits', false, false, 1, '2026-01-01', NULL),
  ('school-2x-weekly-bentonville', 'bentonville', 'school', 'regular', 8, 45600, 'Bentonville 2x Weekly', false, false, 1, '2026-01-01', NULL),
  ('school-3x-weekly-bentonville', 'bentonville', 'school', 'regular', 12, 64800, 'Bentonville 3x Weekly', true, false, 1, '2026-01-01', NULL),
  ('school-5x-weekly-bentonville', 'bentonville', 'school', 'regular', 20, 102000, 'Bentonville 5x Weekly', false, false, 1, '2026-01-01', NULL),
  ('single-day-school-bentonville', 'bentonville', 'school', 'regular', 1, 6000, 'Single Day School Day · Bentonville', false, true, 1, '2026-01-01', NULL),
  ('daycare-10-bentonville', 'bentonville', 'daycare', 'regular', 10, 35000, 'Bentonville Day Care Package', false, false, 1, '2026-01-01', NULL),
  ('single-day-daycare-bentonville', 'bentonville', 'daycare', 'regular', 1, 3500, 'Single Day Care Day · Bentonville', false, true, 1, '2026-01-01', NULL),
  ('daycare-alumni-10-bentonville', 'bentonville', 'daycare', 'alumni', 10, 32000, 'Alumni Bentonville 10 Visits', false, false, 1, '2026-01-01', NULL)
ON CONFLICT (key, effective_from) DO NOTHING;

CREATE TABLE credit_ledger (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dog_id      uuid REFERENCES dogs(id) ON DELETE RESTRICT,  -- on a debit, the dog served; a grant names none
  mode        booking_mode NOT NULL,
  location    text NOT NULL REFERENCES locations(slug),  -- Δ 2026-06-04: which school these credits are for (per-location balances)
  delta       integer NOT NULL,                         -- + grant, - debit
  reason      ledger_reason NOT NULL,
  booking_id  uuid REFERENCES bookings(id),             -- set for booking-debit/refund
  package_id  uuid REFERENCES credit_packages(id),      -- Δ 2026-06-08: set for purchases; the exact priced version bought
  charge_id   uuid,                                     -- FK added after charges
  expires_at  timestamptz,                              -- lot expiry on a source row (delta>0, lot_id NULL)
  lot_id      uuid REFERENCES credit_ledger(id),        -- on a debit or a return, the source lot it draws from or goes back to
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  owner_id    uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,  -- M4.10
  tier        text NOT NULL DEFAULT 'regular' CHECK (tier IN ('regular', 'alumni')),  -- M4.10
  created_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,  -- M4.12: the staffer who wrote the row: a hand edit, a refund's removal (M5.10), a staff booking's debit (M5.40)
  -- M5.10: the refund a removal answers (its FK is added after `refunds`, below), and the
  -- one `booking-debit` a `settlement-return` reverses. `refund_id` has three writers, each
  -- an `adjustment` row naming its staffer (P22): the staff refund's removal at the mint
  -- (`POST /staff/refunds`, minus the count, on the charge's purchase lot), the withdrawn
  -- put-back (`POST /staff/refunds/:id/resolve-external`, outcome `withdrawn`: plus what the
  -- chain's rows still hold removed on each lot, naming the chain's first refund), and a
  -- hand removal that answers a refund (`POST /staff/owners/:id/credit-adjustments`, the
  -- remove arm's `refund_id`, any refund of the owner). None names a check-in event.
  refund_id           uuid,
  reverses_entry_id   uuid REFERENCES credit_ledger(id),
  -- M5.10 (P20 fix 1, designs/p20-event-ledger-link.md): the check-in event whose
  -- transaction wrote this row, a re-check-in's debit or a ticked check-out's or settling
  -- verb's return. NULL on every other row: a cancel's return, a booking-time debit.
  checkin_event_id    uuid,
  CONSTRAINT credit_ledger_lot_pool_key UNIQUE (id, owner_id, location, mode, tier),
  CONSTRAINT credit_ledger_adjustment_note_check CHECK (reason <> 'adjustment' OR note IS NOT NULL),  -- M4.12
  -- M4.09: the never-expiring class is retired. A grant carries a date, a debit names its
  -- lot, and a row that names its lot carries no date of its own.
  CONSTRAINT grant_has_expiry CHECK (delta <= 0 OR lot_id IS NOT NULL OR expires_at IS NOT NULL),
  CONSTRAINT debit_names_lot CHECK (delta >= 0 OR lot_id IS NOT NULL),
  CONSTRAINT one_expiry_copy CHECK (lot_id IS NULL OR expires_at IS NULL),
  -- M5.10: every return names the one debit it reverses (§2.4:2957-2960).
  CONSTRAINT credit_ledger_return_reverses_debit_check
    CHECK (reason <> 'settlement-return' OR reverses_entry_id IS NOT NULL),
  -- M5.10 (P20 fix 1): a row names its event together with that event's booking and dog,
  -- so it cannot name another dog's tap. NO ACTION: a CASCADE would pass M5.01's
  -- append-only trigger and delete a credit with its event, and SET NULL would unlink it
  -- unseen. A linked row is a debit or a return on a share, and the CHECK's IS NOT NULL is
  -- load-bearing: MATCH SIMPLE skips the FK when any of its columns is NULL.
  CONSTRAINT credit_ledger_checkin_event_fkey FOREIGN KEY (checkin_event_id, booking_id, dog_id)
    REFERENCES checkin_events (id, booking_id, dog_id),
  CONSTRAINT credit_ledger_checkin_event_check CHECK (checkin_event_id IS NULL OR
    (reason IN ('booking-debit', 'settlement-return') AND booking_id IS NOT NULL AND dog_id IS NOT NULL)),
  -- A row names its lot together with that lot's pool, so it cannot spend another's.
  -- MATCH SIMPLE: a grant, with no lot_id, is untouched.
  CONSTRAINT credit_ledger_lot_pool_fkey FOREIGN KEY (lot_id, owner_id, location, mode, tier)
    REFERENCES credit_ledger (id, owner_id, location, mode, tier)
);
CREATE INDEX credit_ledger_pool_idx ON credit_ledger (owner_id, location, mode, tier);
-- Lot selection: source lots of one pool, ordered by expiry.
CREATE INDEX credit_ledger_lot_fifo_idx
  ON credit_ledger (owner_id, location, mode, tier, expires_at)
  WHERE delta > 0 AND lot_id IS NULL;
-- Allocation roll-up: debits/refunds grouped by the source lot they touch.
CREATE INDEX credit_ledger_lot_id_idx ON credit_ledger (lot_id) WHERE lot_id IS NOT NULL;
-- M4.09: a charge grants once. A writer repeats the predicate in its ON CONFLICT.
CREATE UNIQUE INDEX credit_ledger_purchase_charge_uidx
  ON credit_ledger (charge_id) WHERE reason = 'purchase';
-- M5.10 (P20 fix 1): each board verb writes at most one ledger row, so one row per event.
CREATE UNIQUE INDEX credit_ledger_checkin_event_uidx ON credit_ledger (checkin_event_id)
  WHERE checkin_event_id IS NOT NULL;

-- M4.12: every hand move of a lot's date. The date lives on the grant row, so this history
-- is what makes a move visible; `credit_ledger` does not join the audit list.
CREATE TABLE credit_lot_expiry_edits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id          uuid NOT NULL REFERENCES credit_ledger(id),
  from_expires_at timestamptz NOT NULL,
  to_expires_at   timestamptz NOT NULL,
  staff_id        uuid REFERENCES staff(id) ON DELETE SET NULL,
  note            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credit_lot_expiry_edits_lot_idx ON credit_lot_expiry_edits (lot_id, created_at DESC);
REVOKE ALL ON credit_lot_expiry_edits FROM anon, authenticated;

-- M4.08: one liveness predicate, and one predicate for a date. lot_is_live answers
-- "does this lot count now"; lot_pays_date answers "can this lot pay that day", and
-- the picker and the shortfall count read nothing else. A lot pays a date while it
-- expires after that date's Chicago midnight, so the expiry day itself still counts.
-- Switching expiry off makes every stamped lot pay every date. Neither is inlined,
-- because each body holds a sub-select.
CREATE FUNCTION lot_is_live(expires_at timestamptz) RETURNS boolean
  LANGUAGE sql STABLE
AS $$
  SELECT (SELECT NOT expiry_enforced_enabled FROM credit_settings) OR expires_at > now()
$$;

CREATE FUNCTION lot_pays_date(expires_at timestamptz, d date) RETURNS boolean
  LANGUAGE sql STABLE
AS $$
  SELECT (SELECT NOT expiry_enforced_enabled
                 OR (expires_at > now()
                     AND (booking_outlives_lot_expiry_enabled
                          OR expires_at > (d::timestamp AT TIME ZONE 'America/Chicago')))
            FROM credit_settings)
$$;

REVOKE ALL ON FUNCTION lot_is_live(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION lot_pays_date(timestamptz, date) FROM PUBLIC, anon, authenticated;

-- Lot-aware balance, one row per pool (M4.10). A row counts unless it belongs to a
-- dead lot: an allocation (lot_id set) counts while its source lot is live, and a
-- source lot (delta>0, lot_id NULL) counts while it is. Dropping an expired lot whole
-- forfeits only its UNUSED remainder: its applied debits drop with it, netting to
-- exactly the unspent credits. `now()` = transaction start; the booking reads this
-- under the pool lock. Redis caches the display read.
CREATE VIEW owner_credit_balance AS
  SELECT cl.owner_id, cl.location, cl.mode, cl.tier, COALESCE(SUM(cl.delta), 0) AS balance
  FROM credit_ledger cl
  LEFT JOIN credit_ledger lot ON lot.id = cl.lot_id
  WHERE CASE
          WHEN cl.lot_id IS NOT NULL THEN lot_is_live(lot.expires_at)
          WHEN cl.delta > 0          THEN lot_is_live(cl.expires_at)
          ELSE true
        END
  GROUP BY cl.owner_id, cl.location, cl.mode, cl.tier;
REVOKE ALL ON owner_credit_balance FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- Payments (built day one; Stripe test keys dev/staging, live keys prod;
-- payments_enabled = operational kill switch, NOT a v1 deferral)
-- Append-only / retained: financial owner FKs are ON DELETE RESTRICT so a
-- stray delete can never destroy charge/invoice/ledger history.
-- ----------------------------------------------------------------------------
-- PCI: raw PAN/CVC never touch this DB. We store only the Stripe token + the
-- displayable bits Stripe returns. Stripe Secret Key lives in the Node env.
CREATE TABLE stripe_customers (
  owner_id            uuid PRIMARY KEY REFERENCES owners(id) ON DELETE RESTRICT,
  stripe_customer_id  text UNIQUE NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment_methods (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                 uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  stripe_payment_method_id text UNIQUE NOT NULL,
  brand                    text NOT NULL,               -- visa|mastercard|amex|discover|unknown
  last4                    text NOT NULL,
  exp_month                smallint NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year                 smallint NOT NULL,
  cardholder_name          text NOT NULL,
  is_default               boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now(),
  expired_at               timestamptz                  -- NULL = live; removing a card = expire (retain for charge history)
);
CREATE INDEX payment_methods_owner_idx ON payment_methods (owner_id);
-- At most one default *live* card per owner.
CREATE UNIQUE INDEX payment_methods_one_default
  ON payment_methods (owner_id) WHERE is_default AND expired_at IS NULL;

CREATE TABLE charges (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  stripe_payment_intent_id text UNIQUE,
  amount_cents            integer NOT NULL CHECK (amount_cents >= 0),
  currency                text NOT NULL DEFAULT 'usd',
  status                  charge_status NOT NULL DEFAULT 'requires_payment',
  purpose                 charge_purpose NOT NULL,
  -- Δ 2026-08-22 (ADDENDUM 3 §A3.17, amended by §A3.18): on a GROUP-CLASS
  -- charge this is the enrollment's ANCHOR — the earliest-scheduled booking row
  -- minted in the same tx/savepoint — NOT a booking-lane link. It is the
  -- enrollment's IDENTITY: a (cohort, dog) is not an enrollment (withdraw +
  -- re-enroll mints a second one under the same key), and without an anchor
  -- every money read fell through from one enrollment to the previous one's
  -- charge. Membership rule, in `src/lib/enrollmentIdentity.ts`: anchor ∈ the
  -- current live booking set, or — for LEGACY rows, which carry NULL —
  -- created_at >= the enrollment's birth, compared in DB microseconds.
  --
  -- **NULL means legacy — nearly.** §A3.17 left one live producer of fresh
  -- NULLs: the invoice lane resolved this column from the CURRENT live set at
  -- settle time. A late settle of a VOIDED invoice therefore filed a dead
  -- enrollment's money onto the live one — and NULL was no better, because a
  -- late settle post-dates the new enrollment's birth and the time rule claimed
  -- it anyway. §A3.18 D1 made group-class INVOICES carry their own anchor from
  -- mint time, with every invoice-lane charge copying it.
  --
  -- **That still left two doors (§A3.19 F2), both executed:** invoices minted
  -- BEFORE the stamp existed (draining over WEEKS on due_at horizons), and
  -- `invoices.booking_id`'s ON DELETE SET NULL silently orphaning an invoice
  -- when an ops script hard-deletes an anchor row. Both are closed at the mint
  -- by an exact same-transaction witness: bookings of (cohort_id, lead_dog_id)
  -- whose created_at EQUALS the invoice's issued_at, ANY status. So a
  -- post-deploy NULL here now means only that the witness found nothing — and
  -- that mint WARNs, naming the invoice. No backfill.
  --
  -- **FK edge, for ops:** this reference has no ON DELETE, so hard-deleting a
  -- booking row that an anchored charge points at raises 23503. Production
  -- soft-cancels (`status`/`expired_at`) and never hard-deletes, but scripts and
  -- test teardowns must drop charges BEFORE bookings. (`invoices.booking_id` is
  -- ON DELETE SET NULL, so the invoice side degrades instead of throwing.)
  booking_id              uuid REFERENCES bookings(id),
  -- Δ 2026-06-09: group-class enrollment is paid per-(cohort, dog) so a single
  -- dog can be unenrolled + refunded independently. Both NULL for non-enrollment
  -- charges (packages, B&T). The pay-later twin lives on invoices.
  cohort_id               uuid REFERENCES cohorts(id),
  dog_id                  uuid REFERENCES dogs(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- M3.02 (PAY-U04, PAY-U05). `order_id` set means the charge is the order
  -- engine's (`lib/confirmCharge.ts`), the order's one charge.
  --   stripe_idempotency_key: K0, the order-scoped key of the one create.
  --   attempt_count: confirms sent, committed before each call.
  --   blocker, last_stripe_error: the stored outcome of the last try.
  --   attempting_until: the lease. Past it, the sweeper owns the charge.
  --   next_sweep_at: `attempting_until` is the request's and `next_sweep_at` is the
  --     sweeper's. On a `requires_payment` charge, `next_sweep_at` set means the
  --     sweeper has claimed it, and the request may not write again. On a `failed`
  --     charge, set means its intent can still move and the sweeper looks again at
  --     this time; NULL means there is nothing left to look at.
  --   stripe_customer_id, stripe_payment_method_id: with amount_cents, the frozen
  --     create parameters, repeated byte for byte on a re-send under K0.
  --   payment_method_id: our card row, which the settle rebinds an invoice to.
  order_id                 uuid REFERENCES orders(id),
  stripe_idempotency_key   text,
  attempt_count            integer NOT NULL DEFAULT 0,
  blocker                  text,
  attempting_until         timestamptz,
  next_sweep_at            timestamptz,
  last_stripe_error        text,
  stripe_customer_id       text,
  stripe_payment_method_id text,
  payment_method_id        uuid REFERENCES payment_methods(id),
  -- M4.10: a package or top-up charge's frozen purchase, which every settler reads
  -- to grant exactly what was paid for. The metadata stays {order_id, charge_id}.
  package_id               uuid REFERENCES credit_packages(id),
  credits_count            integer,
  -- M5.41 (her item 81): the pack's or top-up's months, frozen at tx1 beside credits_count; NULL on charges
  -- written before it and on charges that buy no credits, where the settle reads the row's months.
  expiry_months            integer CHECK (expiry_months IS NULL OR expiry_months > 0)
);
CREATE INDEX charges_owner_idx ON charges (owner_id);
CREATE UNIQUE INDEX charges_order_id_uidx ON charges (order_id);
CREATE INDEX charges_attempting_idx ON charges (attempting_until)
  WHERE status = 'requires_payment' AND order_id IS NOT NULL;
CREATE INDEX charges_watch_idx ON charges (next_sweep_at)
  WHERE status = 'failed' AND next_sweep_at IS NOT NULL;
-- Δ 2026-08-22 (ADDENDUM 3 §A3.18 D6). `booking_id` stopped being a passive
-- back-reference when §A3.17 made it money-path IDENTITY: it is read by the
-- enrollment-membership rule on every withdraw, every reconciler tick and every
-- `payment_status` render, and it is scanned by the FK check behind every
-- bookings DELETE (`findSucceededForBooking` seq-scanned it). PARTIAL because
-- NULL dominates legacy populations and a NULL anchor answers no question worth
-- indexing. Additive; no behavioral surface.
CREATE INDEX charges_booking_id_idx ON charges (booking_id) WHERE booking_id IS NOT NULL;

ALTER TABLE credit_ledger
  ADD CONSTRAINT credit_ledger_charge_fk
  FOREIGN KEY (charge_id) REFERENCES charges(id);

-- ----------------------------------------------------------------------------
-- Invoices (locked 2026-05-19; PHASE-PLAN §651 + §260) — the "Pay later" path
-- for group-class enrollment and B&T approval. Distinct from `charges` (an
-- immediate Stripe PaymentIntent): an invoice is amount-owed-but-unpaid. When
-- later paid, a `charge` is created and the invoice flips to 'paid'. A B&T
-- request in `approved-awaiting-payment` resolves via either a charge (pay
-- now) or an open invoice (pay later) before it converts to a booking.
-- Retained financial record: status transitions only, never deleted.
-- ----------------------------------------------------------------------------
CREATE TABLE invoices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  amount_cents   integer NOT NULL CHECK (amount_cents >= 0),
  currency       text NOT NULL DEFAULT 'usd',
  status         invoice_status NOT NULL DEFAULT 'open',
  purpose        charge_purpose NOT NULL,
  booking_id     uuid REFERENCES bookings(id) ON DELETE SET NULL,
  cohort_id      uuid REFERENCES cohorts(id) ON DELETE SET NULL,
  dog_id         uuid REFERENCES dogs(id) ON DELETE SET NULL,   -- Δ 2026-06-09: per-dog group-class enrollment (pay-later twin of charges.dog_id)
  request_id     uuid REFERENCES pending_requests(id) ON DELETE SET NULL,
  -- Anti-scam (locked 2026-05-19): an invoice used to be auto-charged to its bound
  -- card at due_at, so a client could not defer-and-ghost the way Gingr allowed.
  -- That lane left at M4.04 (wire 5.0.0-lg4.1, PAY-U15): NO WORKER BILLS A CARD ON
  -- ITS OWN. An open invoice stays open until a person settles it: the owner through
  -- POST /invoices/:id/pay or in person, or staff charging the card on file through
  -- a custom invoice (PAY-41). So until P29 removes `pay_later` a class pay-later
  -- invoice can sit unpaid past its due date with nothing chasing it (DECISIONS
  -- 162(a), Blocked #16; test mode only). This column is the card the invoice is
  -- bound to, which the settle rebinds. NULL means no card: nothing writes one until
  -- P25.
  payment_method_id uuid REFERENCES payment_methods(id) ON DELETE RESTRICT,
  -- R3 (Allison sim-QA 2026-07-27): how the owner intends to settle. 'card' = by
  -- card through the app; 'in-person' = cash/check due at drop-off (POST
  -- /invoices/:id/pay-in-person flips it + schedules a payment-due reminder).
  -- Adjudicated "cash/check invoices due by drop-off"; the drop-off flagging is
  -- portal-side, later.
  payment_expected text NOT NULL DEFAULT 'card' CHECK (payment_expected IN ('card','in-person')),
  paid_charge_id uuid REFERENCES charges(id),
  issued_at      timestamptz NOT NULL DEFAULT now(),
  due_at         timestamptz NOT NULL,
  paid_at        timestamptz,
  external_ref   text,
  source         record_source NOT NULL DEFAULT 'app',
  -- M3.02: written only by a purchase's settle. An invoice an order PAYS is named
  -- by `orders.invoice_id`, not here.
  order_id       uuid REFERENCES orders(id),
  -- M4.10: what every `package` invoice carries from the first pack sold, in the same
  -- INSERT, so M6.03's CHECK validates against real rows.
  package_id     uuid REFERENCES credit_packages(id),
  location       text REFERENCES locations(slug),
  UNIQUE (source, external_ref),
  CHECK (status <> 'paid' OR paid_at IS NOT NULL)        -- #7: paid implies paid_at
);
CREATE INDEX invoices_owner_idx  ON invoices (owner_id);
CREATE INDEX invoices_open_idx   ON invoices (status) WHERE status = 'open';
-- Plain, not partial: NULLs never conflict, so it holds the invoices with no order,
-- and `ON CONFLICT (order_id)` infers it with no WHERE repeated. A partial index
-- answers 42P10 to that statement after Stripe has taken the money.
CREATE UNIQUE INDEX invoices_order_id_uidx ON invoices (order_id);

ALTER TABLE orders
  ADD CONSTRAINT orders_invoice_id_fkey
  FOREIGN KEY (invoice_id) REFERENCES invoices(id);

-- ----------------------------------------------------------------------------
-- Refunds (locked 2026-05-19) — a refund against a prior Stripe charge. Partial
-- refunds allowed (amount_cents <= the charge); the API, not the schema,
-- decides when cumulative refunds flip charges.status to 'refunded'. Append-
-- only / retained financial record (no expired_at), status transitions only,
-- mirroring charges. Returning CREDITS instead of money is a credit_ledger
-- 'settlement-return' entry (M5.03; 'cancel-refund' before LG5) — money-back vs
-- credits-back are deliberately distinct.
-- ----------------------------------------------------------------------------
CREATE TABLE refunds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  charge_id        uuid NOT NULL REFERENCES charges(id) ON DELETE RESTRICT,
  booking_id       uuid REFERENCES bookings(id),          -- cancellation-driven refund
  stripe_refund_id text UNIQUE,
  -- The EXACT Stripe idempotency key the post-commit createRefund will use /
  -- used, written in the same tx as the row (2026-08-19,
  -- `designs/client-keyed-refund-recovery.md` §1.2). NULL means the row
  -- predates this column OR is 'unroutable' (no Stripe call will ever be
  -- made): either way, no automatic retry may touch it. The retry sweep's
  -- claim reads this instead of reconstructing keys it cannot know — three of
  -- the four pending-refund writers key on the CLIENT's request
  -- Idempotency-Key, which exists only in that request's closure, so before
  -- this column their failed refunds could never be retried by anything.
  -- `stripe_idempotency_key IS NULL` IS the deploy boundary, true row by row,
  -- which is why this design needs no date constant of its own.
  stripe_idempotency_key text,
  amount_cents     integer NOT NULL CHECK (amount_cents > 0),
  reason           text,
  status           refund_status NOT NULL DEFAULT 'pending',
  -- The human's EVIDENCE for a 'resolved-external' row: "dashboard re_1abc",
  -- "check #1042", "credited to the account 2026-08-24" (2026-08-24,
  -- `designs/money-residue.md` §4.3). Required non-empty at the verb, NULL for
  -- every pre-existing row and for every row that never leaves the automatic
  -- machinery.
  resolution_note  text,
  -- WHO and WHEN attested it (MR-A1.1, 2026-08-24 — §4.8.5 REVERSED).
  --
  -- The design claimed "the audit log + `updated_at` already carry WHO and
  -- WHEN". They do not: this very file excludes `refunds` from audit_capture by
  -- name (see the trigger block below), which the attack lane executed —
  -- `markResolvedExternal` under `withActor` wrote ZERO audit_log rows. A wrong
  -- resolution is the one dangerous verb on this table, and the absent
  -- mitigation was the one that identifies the attester.
  --
  -- Nullable, no backfill. `resolved_by_staff_id` NULL means "resolved before
  -- the portal route existed" — the interim-ops era is SQL/script-mediated and
  -- the required `note` names the human by convention; the §4.6 route makes it
  -- REQUIRED (the principal's). `resolved_at` is stamped by the verb always,
  -- and is the WHEN of record — `updated_at` stays what it is, a touch column
  -- any later write moves.
  resolved_by_staff_id uuid REFERENCES staff(id),
  resolved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- M5.10 (S35's columns, landed with DAY-U34 at LG5; design §4 M5.10), written since the
  -- refund unit (P22, wire 6.0.0). `instrument`: how the money goes back, stated at every
  -- staff mint (`POST /staff/refunds`; `original_card` only until P24: cash and check are
  -- 422 `instrument_unavailable`), copied by a retry, and the default on every automatic
  -- row. `returned_instrument`: cash or check, written by resolve-external on `returned`.
  -- `issued_by_staff_id`: the staffer on every staff mint and every retry; NULL on an
  -- automatic row and an adopted dashboard refund. `retry_of_refund_id`: the row a
  -- `POST /staff/refunds/:id/retry` repeats; a row any later retry names is superseded
  -- (409 `refund_superseded` on both verbs). `resolved_outcome`: `returned` or `withdrawn`,
  -- written by `POST /staff/refunds/:id/resolve-external`, which also writes
  -- `resolved_by_staff_id` (the principal's, now required). Still written by nothing:
  -- `credits_settled_by_staff_id` and `credits_settled_at` (a dashboard refund's credits
  -- removed by hand: no route until End of day, P25) and `enrollment_id` (the enrolment it
  -- answers; `POST /staff/refunds` answers 422 `invalid_payload` for it until build 12.0.0,
  -- its FK at M7.08, when `enrollments` exists). No `account_credit`, no
  -- `issued_over_limit`.
  instrument       text NOT NULL DEFAULT 'original_card' CHECK (instrument IN ('original_card', 'cash', 'check')),
  returned_instrument text CHECK (returned_instrument IN ('cash', 'check')),
  issued_by_staff_id uuid REFERENCES staff(id),
  retry_of_refund_id uuid REFERENCES refunds(id),
  resolved_outcome text CHECK (resolved_outcome IN ('returned', 'withdrawn')),
  credits_settled_by_staff_id uuid REFERENCES staff(id),
  credits_settled_at timestamptz,
  enrollment_id    uuid
);
CREATE INDEX refunds_owner_idx  ON refunds (owner_id);
CREATE INDEX refunds_charge_idx ON refunds (charge_id);

-- M5.10: the removal at the mint, the withdrawn put-back and a hand removal that
-- answers a refund name it (P22; the writers are named at `credit_ledger.refund_id`).
ALTER TABLE credit_ledger
  ADD CONSTRAINT credit_ledger_refund_id_fkey FOREIGN KEY (refund_id) REFERENCES refunds(id);

-- ----------------------------------------------------------------------------
-- Stripe webhook event ledger (locked Day 15 2026-05-26). Dedupe key for
-- redelivered events: Stripe re-sends after timeouts/5xx, so the receiver
-- must idempotently process by `event.id` (evt_*). Distinct from
-- `idempotency_keys` (owner/endpoint-scoped, TTL-swept) — webhook events
-- are server-to-server, not owner-actor, and we retain history. Pattern:
-- (1) INSERT ON CONFLICT DO NOTHING to claim the slot; (2) dispatch the
-- handler; (3) on success UPDATE processed_at = now(); on failure DELETE
-- the row so Stripe's next retry re-enters the dispatch. Permanent table
-- (no expired_at, no TTL); admin operations only.
-- ----------------------------------------------------------------------------
CREATE TABLE stripe_events (
  event_id     text PRIMARY KEY,
  event_type   text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX stripe_events_type_received_idx
  ON stripe_events (event_type, received_at DESC);
CREATE INDEX stripe_events_unprocessed_idx
  ON stripe_events (received_at) WHERE processed_at IS NULL;

-- ----------------------------------------------------------------------------
-- Liability waivers / policy agreements (locked 2026-05-19). Same gate pattern
-- as the payment guarantee: a paid booking requires the owner to have signed
-- the CURRENT version of every required document that applies to the booking's
-- category. applies_to = '{}' (cardinality 0) = the document applies to ALL
-- categories (the general liability waiver); a non-empty array scopes it (e.g.
-- a boarding policy). The catalog is soft-expire; signatures are an append-only
-- legal fact — immutable: re-signing a new version is a NEW row, never an
-- edit/delete (so no expired_at, and excluded from the audit trigger).
-- ----------------------------------------------------------------------------
CREATE TABLE agreement_documents (
  key             text PRIMARY KEY,                       -- 'liability-waiver' | 'boarding-policy' | ...
  label           text NOT NULL,
  current_version integer NOT NULL CHECK (current_version > 0),
  required        boolean NOT NULL DEFAULT true,
  applies_to      service_category[] NOT NULL DEFAULT '{}'::service_category[],  -- '{}' = all categories
  body_url        text,                                   -- where the signed text lives (R2/media)
  expired_at      timestamptz                             -- NULL = live (retire a doc = expire)
);

CREATE TABLE agreement_signatures (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
  document_key text NOT NULL REFERENCES agreement_documents(key),
  version      integer NOT NULL CHECK (version > 0),      -- the version signed
  signed_at    timestamptz NOT NULL DEFAULT now(),
  ip           text,
  user_agent   text,
  external_ref text,
  source       record_source NOT NULL DEFAULT 'app',
  UNIQUE (owner_id, document_key, version)                 -- append-only: one signature per version
);
CREATE INDEX agreement_signatures_owner_idx
  ON agreement_signatures (owner_id, document_key);

-- ----------------------------------------------------------------------------
-- Effective-dated rate catalog (locked 2026-05-19). The price for a service at
-- a location is the row whose [effective_from, effective_to) window contains
-- the booking day (effective_to NULL = open-ended/current). Prices are never
-- edited or deleted: a change CLOSES the open row (set effective_to) and
-- INSERTs a new one, so historical bookings keep their as-charged rate.
-- location NULL = all locations. group_classes keeps its own per-class price
-- (separate pre-existing catalog, intentionally not migrated here — flagged in
-- DATA-CONTRACT). Window non-overlap is an API guarantee (a GiST exclusion
-- constraint is YAGNI for two locations × a handful of categories).
-- ----------------------------------------------------------------------------
CREATE TABLE service_rates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category       service_category NOT NULL,
  location       text REFERENCES locations(slug),         -- NULL = all locations
  amount_cents   integer NOT NULL CHECK (amount_cents >= 0),
  unit           rate_unit NOT NULL,
  effective_from date NOT NULL,
  effective_to   date,                                    -- NULL = current/open-ended
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Append-only money config (Δ 2026-06-20, staff rate editor): rows are NEVER
  -- value-overwritten — a price change closes the open row's effective_to and
  -- inserts a new one; a mistake/cancel sets voided_at (a soft-void excluded
  -- from "active"), never an UPDATE of amount/unit/note. created_by/voided_by
  -- stamp the actor for the change-history log (audit_log already captures the
  -- before-state on every effective_to close / void via current_setting actor).
  created_by_staff_id  uuid REFERENCES staff(id) ON DELETE SET NULL,
  voided_at            timestamptz,                       -- NULL = live; set = entry retracted (mistake / cancelled schedule)
  voided_by_staff_id   uuid REFERENCES staff(id) ON DELETE SET NULL,
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX service_rates_lookup_idx
  ON service_rates (category, location, effective_from DESC);
-- M3.05: the evaluation's one price store, 0 at each campus (eval.price_cents).
-- Fixed ids, the same as the step file, because the table has no other unique
-- key. Reference data, so the test volume carries it too; the fingerprint reads
-- no rows, so test/contracts/lg2-p12-steps.test.ts is what proves the two agree.
INSERT INTO service_rates (id, category, location, amount_cents, unit, effective_from, effective_to, note) VALUES
  ('e7a10000-0000-4000-8000-000000000001', 'evaluation', 'fayetteville', 0, 'per-session', '2025-01-01', NULL, 'Evaluation rate, Fayetteville: free (M3.05 seed)'),
  ('e7a10000-0000-4000-8000-000000000002', 'evaluation', 'bentonville', 0, 'per-session', '2025-01-01', NULL, 'Evaluation rate, Bentonville: free (M3.05 seed)')
ON CONFLICT (id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- Client-mutation idempotency (locked 2026-05-19). Mutating endpoints (book,
-- enroll, purchase, RSVP, sign) require an Idempotency-Key header (client
-- UUID). The API: SELECT by key — if a completed row exists, replay its stored
-- response; else INSERT 'in-flight', do the work, record the response.
-- request_hash guards against a key reused with a different body. This is the
-- ONE table EXEMPT from the never-delete rule — it is transport-layer dedupe,
-- not business state; a TTL sweep prunes rows past the retry-safety window. No
-- audit trigger, no expired_at, by design.
--
-- M3.02: an order-engine claim carries `order_id` and stays open (completed_at
-- NULL) until the order settles, so the sweep takes completed rows past 24h and
-- open ones past 7 days (`db/idempotency.ts`). That engine also stores one error:
-- the committed 402 `payment_failed`, as the envelope the API sends.
-- ----------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  key             text PRIMARY KEY,                       -- client-supplied UUID
  owner_id        uuid REFERENCES owners(id) ON DELETE CASCADE,
  endpoint        text NOT NULL,
  request_hash    text NOT NULL,
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,                             -- NULL = in-flight
  order_id        uuid REFERENCES orders(id)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
CREATE INDEX idempotency_keys_order_idx ON idempotency_keys (order_id) WHERE order_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Messaging (R3: thread.owner_id; polymorphic message sender owner|staff)
-- ----------------------------------------------------------------------------
CREATE TABLE threads (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  participant_staff_id uuid REFERENCES staff(id),       -- the "WITH" staffer
  category        thread_category NOT NULL,
  title           text NOT NULL,
  sub_text        text NOT NULL,
  last_message    text NOT NULL DEFAULT '',
  last_message_at timestamptz NOT NULL DEFAULT now(),
  external_ref    text,
  source          record_source NOT NULL DEFAULT 'app',
  created_at      timestamptz NOT NULL DEFAULT now(),
  expired_at      timestamptz,                          -- NULL = live (soft delete)
  -- M5.27 (P45; design §4 M8.04, MSG-U05): a family's conversation with the school, whose
  -- participant is the system row. One LIVE school thread per family and topic (the index
  -- below), so `POST /threads` continues it.
  addressed_to_school boolean NOT NULL DEFAULT false,
  -- M5.29 (P45; wire 9.2.0 `ThreadWire.last_seq`): the highest `seq` the thread has given out,
  -- expired messages counted; 0 before a first message. Written only by
  -- `messages_assign_thread_seq()`.
  last_seq        integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX threads_source_ref_uidx
  ON threads (source, external_ref) WHERE expired_at IS NULL;
CREATE INDEX threads_owner_idx ON threads (owner_id, last_message_at DESC);
-- Inferred by `ON CONFLICT (owner_id, category) WHERE addressed_to_school AND expired_at IS
-- NULL`, never named (a partial unique index is not a constraint).
CREATE UNIQUE INDEX threads_owner_school_topic_uidx ON threads (owner_id, category)
  WHERE addressed_to_school AND expired_at IS NULL;

CREATE TABLE thread_dogs (
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  dog_id    uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  expired_at timestamptz,                               -- NULL = live
  PRIMARY KEY (thread_id, dog_id)
);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id       uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender_kind     sender_kind NOT NULL,
  sender_owner_id uuid REFERENCES owners(id),
  sender_staff_id uuid REFERENCES staff(id),
  text            text NOT NULL,
  sent_at         timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz,                          -- NULL = unread (R5: no bool)
  expired_at      timestamptz,                          -- NULL = live; "unsend"/delete = expire (text retained in audit_log)
  -- M5.29 (P45; wire 9.2.0 `MessageWire.seq`): the message's number in its thread, from 1,
  -- strictly increasing in COMMIT order. Assigned by `messages_assign_thread_seq()` under the
  -- thread's row lock, on every insert, whatever the insert names. An expired message keeps
  -- its number. Both message lists are ordered by it, never by `sent_at` (the transaction's
  -- start).
  thread_seq      integer NOT NULL,
  -- M5.30 (P45; W2, A2 OL2): the sender's own id for one logical send, unique per sender
  -- (the two indexes below), so a retry after a lost 201 returns the stored message.
  client_message_id uuid,
  -- M5.30 (W3): the *Delivered* receipt — an open screen on the other side has it.
  delivered_at    timestamptz,
  CHECK (
    (sender_kind = 'owner' AND sender_owner_id IS NOT NULL AND sender_staff_id IS NULL)
    OR
    (sender_kind = 'staff' AND sender_staff_id IS NOT NULL AND sender_owner_id IS NULL)
  )
);
CREATE INDEX messages_thread_idx ON messages (thread_id, sent_at);
CREATE UNIQUE INDEX messages_thread_seq_uidx ON messages (thread_id, thread_seq);
CREATE UNIQUE INDEX messages_owner_client_message_uidx
  ON messages (sender_owner_id, client_message_id) WHERE client_message_id IS NOT NULL;
CREATE UNIQUE INDEX messages_staff_client_message_uidx
  ON messages (sender_staff_id, client_message_id) WHERE client_message_id IS NOT NULL;
-- unread_count is DERIVED (count of messages.read_at IS NULL not sent by owner,
-- expired_at IS NULL) — never a stored mutable column.

-- M5.29 (P45; design messaging-live-v1 §4 M8.07 (b), (e)): the permanent BEFORE INSERT
-- trigger behind `seq` (it takes the thread's row lock, so concurrent sends serialize and
-- `seq` follows commit order; it covers every insert site), and a thread's owner never
-- changes (the publish choke point reads `owner_id` from the committed row).
CREATE FUNCTION messages_assign_thread_seq() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE threads SET last_seq = last_seq + 1
   WHERE id = NEW.thread_id
  RETURNING last_seq INTO NEW.thread_seq;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messages_assign_thread_seq BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_assign_thread_seq();
REVOKE ALL ON FUNCTION messages_assign_thread_seq() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION threads_owner_id_immutable() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'threads.owner_id never changes: thread % keeps its owner', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER threads_owner_id_immutable BEFORE UPDATE OF owner_id ON threads
  FOR EACH ROW EXECUTE FUNCTION threads_owner_id_immutable();
REVOKE ALL ON FUNCTION threads_owner_id_immutable() FROM PUBLIC, anon, authenticated;

-- M5.28 (P45; design §4 M8.05, MSG-U17): read state per staffer per family message. Insert-only
-- and keyed by its pair, so out of `audit_capture` (no `row_pk` arm could name a row of it).
CREATE TABLE message_staff_reads (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  staff_id   uuid NOT NULL REFERENCES staff(id),
  read_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, staff_id)
);
CREATE INDEX message_staff_reads_staff_idx ON message_staff_reads (staff_id);
REVOKE ALL ON message_staff_reads FROM anon, authenticated;

-- M5.53 (O-PORTAL-BADGES, her #132; designs/o-portal-badges.md §5): when each staffer last looked at
-- a portal screen, per campus. `POST /staff/seen` moves the caller's own marks to the database's
-- now(), never back; the bell counts the bookings made since. No row: since the staffer's own
-- `created_at`. The one table the API overwrites in place (the header's named exception): a UI mark
-- with no history value, so out of `audit_capture`. `screen` mirrors the wire's `STAFF_SEEN_SCREENS`.
CREATE TABLE staff_seen (
  staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  screen   text NOT NULL CONSTRAINT staff_seen_screen_check
             CHECK (screen IN ('bookings', 'lodging', 'lessons')),
  location text NOT NULL REFERENCES locations(slug),
  seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, screen, location)
);
REVOKE ALL ON staff_seen FROM anon, authenticated;

-- Photo/video attachments on a message (post-Day-19e). The message wire was
-- text-only; owners attach media uploaded through the existing pipeline
-- (purpose='message-attachment'). One row per attachment; `position` orders
-- them within the bubble. Append-only + immutable by nature (an attachment is
-- never edited; "unsend" soft-expires the parent message), so — like
-- media_derivative_jobs — it is intentionally OUT of the audit_capture list,
-- and a hard message delete cascades the links away. media_assets are
-- soft-expired (never hard-deleted), so a plain FK on media_asset_id is safe.
CREATE TABLE message_attachments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  media_asset_id  uuid NOT NULL REFERENCES media_assets(id),
  position        integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX message_attachments_message_media_uidx
  ON message_attachments (message_id, media_asset_id);
CREATE INDEX message_attachments_message_idx ON message_attachments (message_id, position);

-- ----------------------------------------------------------------------------
-- Events + RSVPs (#5, locked 2026-05-19) — recurring events (Public Pups) are
-- an event_series + one `events` row per dated occurrence (each its own date +
-- that week's location). One-off events have series_id NULL. RSVPs attach to
-- the occurrence (event_rsvps.event_id) so per-week / past attendance is real
-- data, not derived from a single mutated row.
-- ----------------------------------------------------------------------------
CREATE TABLE event_series (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,                         -- "Public Pups"
  cadence          text NOT NULL,                         -- e.g. 'weekly-saturday' (scheduling/display hint)
  default_duration_minutes integer,
  description      text,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expired_at       timestamptz                            -- NULL = live (series ended = expire)
);

CREATE TABLE events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  starts_at        timestamptz NOT NULL,
  duration_minutes integer NOT NULL,
  loc_label        text NOT NULL,
  loc_address      text NOT NULL,
  loc_latitude     double precision NOT NULL,
  loc_longitude    double precision NOT NULL,
  description      text,
  is_recurring     boolean NOT NULL DEFAULT false,        -- display "always-show in This Week" flag
  series_id        uuid REFERENCES event_series(id),      -- #5: set for series occurrences; NULL = one-off
  -- Soft cap (locked 2026-05-19). NULL = uncapped. Enforced in the API for
  -- OWNER self-serve RSVPs only; staff (portal) may add attendees past it —
  -- deliberately NOT a DB CHECK (contrast cohorts.filled <= capacity, a hard
  -- cap). The yappy-hour capacity bar reflects this number.
  capacity         integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expired_at       timestamptz                          -- NULL = live (cancelled event = expire)
);

CREATE TABLE event_rsvps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  owner_id   uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  rsvpd_at   timestamptz NOT NULL DEFAULT now(),
  expired_at timestamptz                                -- NULL = live; un-RSVP = expire
);
-- One LIVE RSVP per (event, owner); partial so un-RSVP then RSVP-again works.
CREATE UNIQUE INDEX event_rsvps_uidx
  ON event_rsvps (event_id, owner_id) WHERE expired_at IS NULL;

CREATE TABLE event_rsvp_dogs (
  rsvp_id uuid NOT NULL REFERENCES event_rsvps(id) ON DELETE CASCADE,
  dog_id  uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  expired_at timestamptz,                               -- NULL = live
  PRIMARY KEY (rsvp_id, dog_id)
);

-- ----------------------------------------------------------------------------
-- Notifications + announcements + push tokens
-- ----------------------------------------------------------------------------
-- notifications is a delivered in-app feed. Content is immutable (a
-- notification was either delivered or it wasn't), but two state columns are
-- mutable: read_at (NULL = unread) and dismissed_at (NULL = live). Dismiss is
-- a soft-delete tombstone — the owner "deletes" a notification by hiding it;
-- the row is retained for audit (matching device_tokens.expired_at), never
-- destroyed. Feed reads and the unread count filter dismissed_at IS NULL.
CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  type            notification_type NOT NULL,
  title           text NOT NULL,
  body            text NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz,                          -- NULL = unread
  dismissed_at    timestamptz,                          -- NULL = live; soft-delete tombstone (owner dismiss)
  deep_link_path  text,                                 -- producer writes this
  deep_link_kind  text,                                 -- structured deep-link ref (decision 3, 2026-07-24): entity kind…
  deep_link_id    uuid,                                 -- …+ entity id; path derivation moves to wire.ts deepLinkToPath() in Phase 3
  sender_staff_id uuid REFERENCES staff(id),            -- message-received only
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_owner_idx ON notifications (owner_id, received_at DESC);

-- M5.30 (P45; design messaging-live-v1 A1.2, A2 FL3, FM2): the claim on a staff message's one
-- direct push. `INSERT … ON CONFLICT DO NOTHING RETURNING`, so a replay, a `client_message_id`
-- repeat, a second instance or a second post-commit call sends nothing more (at most once).
-- `notification_id` is the feed row the push announces; the ticket counts stay NULL until the
-- send settles, so a boot counts the claims a crash lost. Append-only and not a soft-expire
-- entity: out of `audit_capture`.
CREATE TABLE message_pushes (
  message_id      uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  notification_id uuid REFERENCES notifications(id) ON DELETE SET NULL,
  claimed_at      timestamptz NOT NULL DEFAULT now(),
  tickets_ok      integer,
  tickets_error   integer
);
REVOKE ALL ON message_pushes FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- Scheduled / outbound notifications (locked 2026-05-19; PHASE-PLAN §648-649 +
-- "wire the real push entry path"). `notifications` is the delivered in-app
-- feed; THIS is the queue of pushes to emit at/after a time. Worker pattern
-- (idempotent): atomically claim due rows —
--   UPDATE scheduled_notifications SET status='sent', sent_at=now()
--    WHERE id IN (SELECT id FROM scheduled_notifications
--                  WHERE status='pending' AND scheduled_for<=now()
--                  ORDER BY scheduled_for FOR UPDATE SKIP LOCKED LIMIT N)
--   RETURNING *;
-- then emit push + INSERT the notifications row. dedupe_key makes enqueue
-- idempotent (a trigger enqueuing "boarding-24h:<bookingId>" can't double-add).
-- Append-only by nature: no expired_at (cancel = status='cancelled').
-- ----------------------------------------------------------------------------
CREATE TABLE scheduled_notifications (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  type           notification_type NOT NULL,
  trigger        text NOT NULL,            -- 'boarding-profile-check' | 'booking-reminder' | 'report-published' | ...
  dedupe_key     text UNIQUE,              -- #8: idempotent enqueue (e.g. 'boarding-24h:<bookingId>')
  scheduled_for  timestamptz NOT NULL,
  status         scheduled_status NOT NULL DEFAULT 'pending',
  title          text NOT NULL,
  body           text NOT NULL,
  deep_link_path text,
  deep_link_kind text,                     -- deliverOne propagates both to the emitted feed row
  deep_link_id   uuid,
  booking_id     uuid REFERENCES bookings(id) ON DELETE CASCADE,
  report_id      uuid REFERENCES reports(id) ON DELETE CASCADE,
  dog_id         uuid REFERENCES dogs(id) ON DELETE CASCADE,
  emitted_notification_id uuid REFERENCES notifications(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  -- Poison-row isolation (2026-09-03, designs/phase-1-poison-row-isolation.md).
  -- One broken row used to take the whole batch down with it: the tick claimed
  -- twelve rows in one transaction, row 7 threw, everything rolled back, and
  -- the other eleven owners never got their reminder — every minute, forever.
  -- The worker now delivers each row inside its own SAVEPOINT and records the
  -- failure HERE instead of rolling back its batch-mates.
  -- FAILED delivery attempts spent on this row: a row delivered on its first
  -- try leaves this 0. An attempt is charged only when the row failed while its
  -- batch-mates SUCCEEDED — a batch of >= 2 that fails entirely is systemic (a
  -- DB or deploy fault) and spends nothing, so an outage cannot park the queue.
  attempts       integer NOT NULL DEFAULT 0,
  last_error     text,                        -- the last delivery failure's message (2000 chars)
  -- NULL = live; set = PARKED after MAX_DELIVERY_ATTEMPTS (= 3, ruled by Allison
  -- 2026-09-03; src/workers/scheduler.ts) failures, waiting on a human. A parked
  -- row deliberately stays status = 'pending': every cancel/revive/suppression
  -- predicate in the codebase branches on the three `scheduled_status` values and
  -- stays correct as written — cancel still reaches a parked row, and revive
  -- UN-PARKS it (a revive is a fresh intent). It simply drops out of the claim
  -- scan below until someone clears failed_at.
  failed_at      timestamptz
);
CREATE INDEX scheduled_notifications_due_idx
  ON scheduled_notifications (scheduled_for) WHERE status = 'pending' AND failed_at IS NULL;

CREATE TABLE notification_dogs (
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  dog_id          uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  PRIMARY KEY (notification_id, dog_id)
);

-- Announcements are school-wide (optionally city-targeted). Not owner-scoped.
CREATE TABLE announcements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category       announcement_category NOT NULL,
  title          text NOT NULL,
  body           text,
  published_at   timestamptz NOT NULL DEFAULT now(),
  deep_link_path text,                                  -- report → report-card (card-level legacy link)
  -- Recent-Updates detail CTA (Day 19e). A typed call-to-action the generic
  -- /announcement/[id] screen renders + dispatches. `cta_kind` discriminates the
  -- target: 'enroll' (target = group_class_key → in-app group-enroll flow),
  -- 'route' (target = allowlisted in-app path), 'external' (target = https URL →
  -- in-app browser). The FE parses (label, kind, target) into a typed union at
  -- the wire boundary. All-or-nothing: a CTA is fully present or fully absent.
  cta_label      text,
  cta_kind       text CHECK (cta_kind IN ('enroll','route','external')),
  cta_target     text,
  CONSTRAINT announcements_cta_all_or_none CHECK (
    (cta_label IS NULL AND cta_kind IS NULL AND cta_target IS NULL)
    OR (cta_label IS NOT NULL AND cta_kind IS NOT NULL AND cta_target IS NOT NULL)
  ),
  target_location text REFERENCES locations(slug),      -- NULL = all locations
  is_pinned      boolean NOT NULL DEFAULT false,        -- Public Pups always-show
  created_at     timestamptz NOT NULL DEFAULT now(),
  expired_at     timestamptz,                           -- NULL = live (unpublish = expire)
  -- M5.42 (her item 66, wire 9.3.0-pre.8; designs/o-announce-signup.md §2.6): a Class or Event
  -- announcement may take sign-ups. A list for staff: no money, no credits, no class seat.
  signup_state    text NOT NULL DEFAULT 'none',         -- 'none' | 'open' | 'closed'
  signup_capacity integer,                              -- dogs; NULL = no limit
  created_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,  -- who posted; NULL before M5.42
  CONSTRAINT announcements_signup_state_check
    CHECK (signup_state IN ('none', 'open', 'closed')),
  -- A capacity only on a sign-up; lowering it below the count is allowed (the routes refuse nothing).
  CONSTRAINT announcements_signup_capacity_check
    CHECK (signup_capacity IS NULL OR (signup_capacity BETWEEN 1 AND 500 AND signup_state <> 'none')),
  -- Class and Event only, and never on a deep-linked (seeded report-style) row.
  CONSTRAINT announcements_signup_kind_check
    CHECK (signup_state = 'none' OR (category IN ('class', 'event') AND deep_link_path IS NULL)),
  -- M5.46 (items 115-121, wire 9.3.0-pre.12; designs/o-announce-fixes.md §5.2): one action per
  -- announcement and the per-kind composer. The Type of a Class or Urgent post; its links (Event and
  -- General: the trimmed addresses the route checked; the server sets each one's kind at read); the
  -- classes it names (no FK: the route checks each at write, reads join and drop a run gone); its event
  -- (Event); its package (Offer at one campus; written from S2B). Each CHECK has a route 400 in front.
  subtype           text,                                 -- NULL = no Type
  links             jsonb NOT NULL DEFAULT '[]'::jsonb,   -- addresses, at most 3
  cohort_ids        uuid[] NOT NULL DEFAULT '{}',         -- cohorts(id), at most 10
  event_id          uuid REFERENCES events(id) ON DELETE SET NULL,
  offer_package_key text,                                 -- credit_packages(key); no FK (unique per window)
  CONSTRAINT announcements_subtype_check CHECK (subtype IS NULL
    OR (category = 'class'  AND subtype IN ('new-class', 'schedule-change', 'cancelled', 'general-update'))
    OR (category = 'urgent' AND subtype IN ('cancelled', 'closure', 'schedule-change', 'other'))),
  CONSTRAINT announcements_links_check CHECK (jsonb_typeof(links) = 'array'
    AND jsonb_array_length(links) <= 3
    AND (jsonb_array_length(links) = 0 OR category IN ('event', 'team'))),
  CONSTRAINT announcements_runs_check CHECK (cardinality(cohort_ids) <= 10
    AND (cardinality(cohort_ids) = 0 OR category IN ('class', 'urgent'))),
  CONSTRAINT announcements_event_check CHECK (event_id IS NULL OR category = 'event'),
  CONSTRAINT announcements_offer_check CHECK (offer_package_key IS NULL
    OR (category = 'promo' AND target_location IS NOT NULL)),
  -- A button, an event, a package and classes are exclusive, and an open sign-up sits beside none of
  -- the last three. A button beside an open sign-up is the route's rule alone: rows posted before
  -- M5.46 may hold both (designs/o-announce-signup.md D18), and they keep reading.
  CONSTRAINT announcements_one_action_check CHECK (
    num_nonnulls(cta_kind, event_id, offer_package_key,
                 CASE WHEN cardinality(cohort_ids) > 0 THEN true END) <= 1
    AND (signup_state <> 'open'
         OR (event_id IS NULL AND offer_package_key IS NULL AND cardinality(cohort_ids) = 0))),
  -- M5.51 (O-ANNOUNCE-FIXES S3, wire 9.3.0-pre.16; designs/o-announce-fixes.md §6, §6.3): the photo a post
  -- shows, on every kind (item 126; an 'announcement-image' media row, checked by the route); and an Event
  -- post's own date and start time (item 129, r3.10a · M1; NULL = none), never beside a linked event, whose
  -- own time shows. Each has a route 400 in front.
  image_media_id    uuid REFERENCES media_assets(id) ON DELETE SET NULL,
  starts_at         timestamptz,
  CONSTRAINT announcements_starts_check CHECK (starts_at IS NULL OR (category = 'event' AND event_id IS NULL)),
  -- M5.52 (O-ANNOUNCE-FIXES S7, wire 9.3.0-pre.17; designs/o-announce-fixes.md §6A): a place of the staff's own
  -- on a post (item 127, reading (A); NULL = none), on every kind. Words only: who is notified still comes from
  -- target_location. The route trims it, stores a blank one as NULL and refuses one past 60 characters with a
  -- 400 naming place; this CHECK is the floor.
  place             text,
  CONSTRAINT announcements_place_check CHECK (place IS NULL OR char_length(place) BETWEEN 1 AND 60)
);
-- M5.51: the family GET's EXISTS (`GET /media/:id`) and the FK's ON DELETE SET NULL read it.
CREATE INDEX announcements_image_media_idx ON announcements (image_media_id) WHERE image_media_id IS NOT NULL;

-- M5.42 (her item 66): one row per signed-up dog, so the capacity counts dogs and the partial
-- unique index stops one dog twice. A withdrawal, or a dog dropped from her sign-up, expires the
-- row. A row COUNTS only while it, its dog and its owner are live (`liveSignup`,
-- src/db/repositories/announcementSignupsRepository.ts): a dog or owner is soft-expired in the
-- product, so the CASCADEs below fire only on a hard delete (a test teardown), as on event_rsvps.
-- Announcements are never hard-deleted, so that FK has none.
CREATE TABLE announcement_signups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id uuid NOT NULL REFERENCES announcements(id),
  owner_id        uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  dog_id          uuid NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
  signed_up_at    timestamptz NOT NULL DEFAULT now(),  -- a kept dog keeps hers across a change
  expired_at      timestamptz                          -- NULL = live; withdraw = expire
);
REVOKE ALL ON announcement_signups FROM anon, authenticated;
CREATE UNIQUE INDEX announcement_signups_live_dog_uidx
  ON announcement_signups (announcement_id, dog_id) WHERE expired_at IS NULL;
CREATE INDEX announcement_signups_live_owner_idx
  ON announcement_signups (announcement_id, owner_id) WHERE expired_at IS NULL;

CREATE TABLE device_tokens (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  expo_push_token text NOT NULL,
  platform        text NOT NULL CHECK (platform IN ('ios','android')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expired_at      timestamptz                           -- NULL = live (token revoked = expire)
);
-- One LIVE token per (owner, device token); partial so a revoked token can be
-- re-registered (same device re-grants push) without a UNIQUE collision.
CREATE UNIQUE INDEX device_tokens_uidx
  ON device_tokens (owner_id, expo_push_token) WHERE expired_at IS NULL;
-- M5.30 (P45; A2 OH1, DISCREPANCIES NOTE-38): one LIVE row per token, whoever's, so one phone
-- that walks two families is never live for both and a staff reply to one can never reach
-- the other's lock screen. M5.30's last object; `/health` reads it (brief LR1).
CREATE UNIQUE INDEX device_tokens_live_token_uidx ON device_tokens (expo_push_token)
  WHERE expired_at IS NULL;

-- ----------------------------------------------------------------------------
-- Audit log (locked 2026-05-19) — the append-only history that makes "even
-- edits never lose data" true. One generic table + one trigger captures the
-- OLD row (as JSONB) on every UPDATE/DELETE of the soft-expire tables, so any
-- prior state — including a soft-expire — is fully recoverable. Actor is read
-- from `app.actor` (the API does `SET LOCAL app.actor = '<kind>:<id>'` per
-- request); NULL if unset. Never edited or pruned.
-- ----------------------------------------------------------------------------
CREATE TABLE audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name text NOT NULL,
  row_pk     text NOT NULL,            -- stringified PK of the affected row
  op         text NOT NULL,            -- 'UPDATE' | 'DELETE' | 'MIGRATION-DROP' (a step's snapshot of a row it drops)
  before     jsonb NOT NULL,           -- the OLD row
  actor      text,                     -- current_setting('app.actor', true)
  txid       bigint NOT NULL DEFAULT txid_current(),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_table_row_idx ON audit_log (table_name, row_pk, at DESC);

-- row_pk is the first arm that names the row. M1.18 (STAFF-U22) added the
-- key/scope arm (payment_settings) BEFORE the bare key arm, and the category
-- (cancellation_policy_settings), field_key (intake_field_settings) and location arms
-- AFTER date — a NULL location is the '<global>' row of a two-tier settings
-- table. A table none of the arms can name aborts every UPDATE (row_pk is NOT
-- NULL), so a new audited table needs a key one of them reads.
CREATE OR REPLACE FUNCTION audit_capture() RETURNS trigger AS $$
BEGIN
  INSERT INTO audit_log (table_name, row_pk, op, before, actor)
  VALUES (
    TG_TABLE_NAME,
    COALESCE((to_jsonb(OLD) ->> 'id'),
             CASE WHEN to_jsonb(OLD) ? 'scope'
                  THEN (to_jsonb(OLD) ->> 'key') || '/' || (to_jsonb(OLD) ->> 'scope') END,
             (to_jsonb(OLD) ->> 'key'),
             (to_jsonb(OLD) ->> 'dog_id'),
             (to_jsonb(OLD) ->> 'booking_id'),
             (to_jsonb(OLD) ->> 'request_id'),
             (to_jsonb(OLD) ->> 'thread_id'),
             (to_jsonb(OLD) ->> 'rsvp_id'),
             (to_jsonb(OLD) ->> 'notification_id'),
             (to_jsonb(OLD) ->> 'date'),
             (to_jsonb(OLD) ->> 'category'),
             (to_jsonb(OLD) ->> 'field_key'),
             CASE WHEN to_jsonb(OLD) ? 'location'
                  THEN COALESCE(to_jsonb(OLD) ->> 'location', '<global>') END),
    TG_OP,
    to_jsonb(OLD),
    current_setting('app.actor', true)
  );
  RETURN NULL;  -- AFTER trigger; return value ignored
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- updated_at touch trigger (tables that carry updated_at)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT unnest(ARRAY[
    'owners','dogs','vets','reports','bookings','pending_requests','charges','refunds',
    -- Day-17 §A amendment 2026-05-27: worker queue carries updated_at so
    -- the dashboard can surface stalled 'processing' rows.
    'media_derivative_jobs'
  ]) LOOP
    EXECUTE format(
      'CREATE TRIGGER %I_touch BEFORE UPDATE ON %I
       FOR EACH ROW EXECUTE FUNCTION touch_updated_at();', t, t);
  END LOOP;
END $$;

-- Attach audit_capture to every soft-expire entity + join table (AFTER
-- UPDATE OR DELETE). Append-only/immutable-by-nature tables are intentionally
-- excluded (credit_ledger, credit_lot_expiry_edits, charges, invoices, refunds, agreement_signatures,
-- scheduled_notifications, notifications, media_derivative_jobs, audit_log,
-- and from M5.28/M5.30 message_staff_reads and message_pushes) as
-- is idempotency_keys (transport dedupe, TTL-pruned) and staff_seen (M5.53: a
-- UI mark overwritten in place, with no history value). day_capacity is
-- included — it carries expired_at; its first write is an INSERT, which this
-- trigger does not see, so the row's own updated_by_staff_id names that author.
-- service_rates is included so closing an effective_to is audited.
--
-- Δ 2026-08-24 (MR-A1.1), one honest clause about `refunds` in that list: it is
-- NOT immutable — the webhook flips its status, `markUnroutable` flips it,
-- `markStripeId` stamps it. It stays excluded because its transitions are
-- FIRST-CLASS STATES written by constant system actors
-- ('system:stripe-webhook', 'system:scheduler'), so audit rows would carry no
-- fact the row does not already carry. The one HUMAN-attested transition —
-- 'resolved-external' — carries its own attribution columns instead
-- (`resolved_by_staff_id` / `resolved_at`), because a trigger keyed on
-- `app.actor` records nothing for the ops-mediated resolutions this era
-- actually performs (a psql session sets no actor).
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT unnest(ARRAY[
    'owners','staff','dogs','vets','dog_vaccines','required_vaccines','dog_medications',
    'dog_feeding','dog_completed_classes','group_classes','cohorts','reports',
    'media_assets','bookings','booking_dogs',
    'pending_requests','pending_request_dogs','pending_request_preferred_dates',
    'day_capacity','payment_methods','agreement_documents',
    'service_rates','threads','thread_dogs','messages','event_series','events',
    'event_rsvps','event_rsvp_dogs','announcements','device_tokens',
    -- M1.18 (STAFF-U22): every settings edit keeps the value it replaced —
    -- the four settings tables that predate LG1, and every table M1.01–M1.16
    -- creates (src/lib/settingsRegistry.ts AUDITED_SETTINGS_TABLES).
    'intake_field_settings',
    'dog_descriptors','account_settings','alumni_settings','cash_settings',
    'credit_settings','day_program_settings','dog_gate_settings',
    'evaluation_settings','migration_settings','messaging_settings',
    'notification_settings','payment_settings','reports_settings','vaccine_settings',
    -- M1.21 (P02): the staff domain's role lists and idle minutes.
    'staff_settings',
    -- M4.05: a money-class edit, and a same-day correction overwrites the only copy
    -- of the old value (DECISIONS 177(d)).
    'credit_packages',
    -- M5.07: the cxl tables, stored only but audited (design §3.8).
    'cancellation_policy_settings','cancellation_global_settings',
    -- M5.39: a save overwrites that week's words, and the log keeps the ones it replaced.
    'class_meetings',
    -- M5.42: a withdrawal or a dropped dog expires a sign-up row; the log keeps it.
    'announcement_signups'
  ]) LOOP
    EXECUTE format(
      'CREATE TRIGGER %I_audit AFTER UPDATE OR DELETE ON %I
       FOR EACH ROW EXECUTE FUNCTION audit_capture();', t, t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- Payment guarantee (locked 2026-05-19, anti-scam — NWA lost ~$1k/client on
-- Gingr because training proceeded with no card on file + no upfront pay). DB
-- backstop IN ADDITION to the API: a paid booking cannot be created unless the
-- owner has a live card on file. Staff-owned dogs (capacity_exempt) are exempt
-- — staff aren't billed. Full coverage (credits, a charge, or an open invoice) is
-- asserted in the booking txn (see notes below); this trigger is
-- the unconditional "no card, no booking" floor no code path can bypass.
-- Only real once Stripe is LIVE (v1 is test-mode/payments-gated) — built now,
-- protective at the prod launch when live keys land.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_payment_guarantee() RETURNS trigger AS $$
DECLARE lead_is_staff_dog boolean;
BEGIN
  SELECT (d.staff_owner_id IS NOT NULL) INTO lead_is_staff_dog
  FROM dogs d WHERE d.id = NEW.lead_dog_id;
  IF COALESCE(lead_is_staff_dog, false) THEN
    RETURN NEW;                               -- staff dogs: not billed, exempt
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM payment_methods pm
    WHERE pm.owner_id = NEW.owner_id AND pm.expired_at IS NULL
  ) THEN
    RAISE EXCEPTION
      'payment guarantee: owner % has no card on file — booking blocked (anti-scam)',
      NEW.owner_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bookings_payment_guarantee
  BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION assert_payment_guarantee();

-- ----------------------------------------------------------------------------
-- Vaccination gate (locked 2026-05-19, health rule). Same floor pattern as the
-- payment guarantee: a booking in a gated category cannot be created unless the
-- lead dog has a LIVE, non-expired record for every required_vaccines row that
-- gates that category. Staff-owned dogs are exempt. RULED 2026-05-19 (Allison):
-- the staff-dog exemption applies to ALL THREE gates incl. this health one —
-- the health-vs-billing distinction was raised and the uniform exemption was
-- chosen deliberately (staff self-manage their own dogs' vaccines out of band).
-- Do not re-flag. Expiry is compared in America/Chicago (business TZ invariant)
-- — never off raw UTC. The API enforces this across ALL booking dogs and
-- surfaces it earlier in the UX; this trigger is the unbypassable LEAD-dog floor.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_vaccines_current() RETURNS trigger AS $$
DECLARE
  lead_is_staff_dog boolean;
  missing            text;
  today_ct           date := (now() AT TIME ZONE 'America/Chicago')::date;
BEGIN
  SELECT (d.staff_owner_id IS NOT NULL) INTO lead_is_staff_dog
  FROM dogs d WHERE d.id = NEW.lead_dog_id;
  IF COALESCE(lead_is_staff_dog, false) THEN
    RETURN NEW;                               -- staff dogs exempt (consistent)
  END IF;
  SELECT string_agg(rv.label, ', ') INTO missing
  FROM required_vaccines rv
  WHERE rv.expired_at IS NULL
    AND NEW.category = ANY (rv.gates_categories)
    -- Shanthi 2026-07-14: class-key exemption — a group-class booking whose
    -- cohort's class is listed on the requirement skips it (puppy classes
    -- don't require rabies; puppies won't have it yet).
    AND NOT (NEW.category = 'group-class' AND EXISTS (
      SELECT 1 FROM cohorts c
      WHERE c.id = NEW.cohort_id
        AND c.class_key = ANY (rv.exempt_class_keys)
    ))
    AND NOT EXISTS (
      SELECT 1 FROM dog_vaccines dv
      WHERE dv.dog_id = NEW.lead_dog_id
        AND dv.requirement_key = rv.key
        AND dv.expired_at IS NULL
        AND dv.expires_at >= today_ct
    );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'vaccine gate: dog % missing/expired required vaccination(s): % (category %)',
      NEW.lead_dog_id, missing, NEW.category USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bookings_vaccine_guard
  BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION assert_vaccines_current();

-- ----------------------------------------------------------------------------
-- Agreement gate (locked 2026-05-19, legal). Same floor pattern: a booking
-- cannot be created unless the owner has signed the CURRENT version of every
-- required agreement_documents row applicable to the booking's category
-- (applies_to empty = all categories). Staff-owned dogs exempt. The API
-- surfaces the unsigned waiver earlier in the UX; this is the hard floor.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_agreements_signed() RETURNS trigger AS $$
DECLARE
  lead_is_staff_dog boolean;
  missing            text;
BEGIN
  SELECT (d.staff_owner_id IS NOT NULL) INTO lead_is_staff_dog
  FROM dogs d WHERE d.id = NEW.lead_dog_id;
  IF COALESCE(lead_is_staff_dog, false) THEN
    RETURN NEW;                               -- staff dogs exempt (consistent)
  END IF;
  SELECT string_agg(ad.label, ', ') INTO missing
  FROM agreement_documents ad
  WHERE ad.expired_at IS NULL
    AND ad.required
    AND (cardinality(ad.applies_to) = 0 OR NEW.category = ANY (ad.applies_to))
    AND NOT EXISTS (
      SELECT 1 FROM agreement_signatures s
      WHERE s.owner_id = NEW.owner_id
        AND s.document_key = ad.key
        AND s.version = ad.current_version
    );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'agreement gate: owner % has not signed current required agreement(s): % (category %)',
      NEW.owner_id, missing, NEW.category USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bookings_agreement_guard
  BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION assert_agreements_signed();

-- ----------------------------------------------------------------------------
-- Evaluation gate (added 2026-05-23 per Rachel; Day 12b). Dog-readiness floor:
-- Day School, Day Care, Board & Train and Boarding all require an in-school
-- evaluation before the dog can attend. Same floor pattern as the other three
-- BOOKING GATES: unbypassable BEFORE-INSERT, lead-dog check, staff-owned dogs
-- exempt (uniform-exemption ruling — staff self-manage out of band), API
-- pre-checks across all booking_dogs and surfaces the friendly typed error
-- before this trigger ever fires. The 'evaluation' category itself BYPASSES
-- the gate by construction (the booking that records the eval can't require
-- the eval to exist first). Free-text categories without a prereq (group-class
-- has its own R7 prereq system; private-lesson is staff-curated) are NOT
-- gated — the trigger's category whitelist enforces this so the bypass is
-- visible in one place.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_dog_evaluation_passed() RETURNS trigger AS $$
DECLARE
  lead_is_staff_dog boolean;
BEGIN
  -- 'evaluation' category is the dog's path TO passing — never gated.
  IF NEW.category = 'evaluation' THEN
    RETURN NEW;
  END IF;
  -- Only the three gated categories run the check; PL, B&T (M5.22, P49: Allison
  -- s21, a dog with no passed evaluation may book a Board & Train), group-class
  -- and any future free-text category fall through.
  IF NEW.category NOT IN ('day-school','day-care','boarding') THEN
    RETURN NEW;
  END IF;
  SELECT (d.staff_owner_id IS NOT NULL) INTO lead_is_staff_dog
  FROM dogs d WHERE d.id = NEW.lead_dog_id;
  IF COALESCE(lead_is_staff_dog, false) THEN
    RETURN NEW;                               -- staff dogs exempt (consistent)
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM dogs d
     WHERE d.id = NEW.lead_dog_id AND d.evaluation_status = 'passed'
  ) THEN
    RAISE EXCEPTION
      'evaluation gate: lead dog % must have evaluation_status = passed (category %)',
      NEW.lead_dog_id, NEW.category USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bookings_eval_gate_check
  BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION assert_dog_evaluation_passed();

-- =============================================================================
-- Transaction contract notes (enforced in the Node API service layer):
--
--  GLOBAL: the API never issues DELETE and never destructively overwrites.
--    "Delete"/"remove"/"unlink" = UPDATE ... SET expired_at = now(). Reads
--    filter `WHERE expired_at IS NULL`. RE-LINKING a previously soft-expired
--    join row (re-add the same dog, re-RSVP) = UPDATE ... SET expired_at=NULL
--    on the existing row, NOT a second INSERT — natural-key UNIQUEs are now
--    partial on `expired_at IS NULL` so either approach is collision-safe.
--    Account deletion = expire owner + NULL/scrub PII columns; financial rows
--    (charges/invoices/refunds/ledger) are RESTRICT-protected and
--    retained for legal/tax. The audit_log trigger preserves the prior state
--    of every UPDATE/DELETE.
--
--  IDEMPOTENCY: every mutating endpoint (book, enroll, purchase, RSVP, sign,
--    add-card) requires an Idempotency-Key header. The API, inside the txn:
--    SELECT idempotency_keys WHERE key=$1 — if completed_at IS NOT NULL and
--    request_hash matches, replay response_status/response_body; if it exists
--    in-flight, 409; else INSERT in-flight, do the work, set the response +
--    completed_at. A TTL sweep prunes keys past the retry window (the only
--    table exempt from never-delete).
--
--  enrollInGroupClass(cohort, dogIds): ONE transaction —
--    SELECT ... FROM cohorts WHERE id = $1 FOR NO KEY UPDATE; -- lock row
--    assert filled + len(non-staff dogIds) <= capacity;       -- gotcha #5
--    INSERT len(dogIds) * cohort.weeks booking rows
--      (+ booking_dogs, cohort_id, session_report_id when the cohort report
--       exists);
--    UPDATE cohorts SET filled = filled + len(non-staff dogIds);
--  Commit or roll back as a unit. (capacity_exempt dogs excluded from filled.)
--
--  approvePendingRequest(requestId, staffId): ONE transaction —
--    UPDATE pending_requests SET status='converted', approved_at=now(),
--      approved_by_staff_id=$staff;   (B&T: 'approved-awaiting-payment' first,
--      then 'converted' on confirm-payment)
--    INSERT bookings (+ booking_dogs) from the request's lead+dogs+preferred
--      date the staffer picked; set pending_requests.converted_booking_id;
--    enqueue a 'booking-confirmed' notification.
--
--  BOOKING GATES (4 BEFORE-INSERT trigger floors on bookings; all exempt
--    staff-owned dogs; all check the LEAD dog/owner — the API enforces the
--    full set across every booking_dogs row and surfaces them earlier in UX,
--    in priority order payment → evaluation → vaccine → agreement so the
--    user fixes the most-fundamental gap first):
--      1. PAYMENT GUARANTEE (anti-scam): owner has a live payment_methods row
--         AND coverage = sufficient credits OR a successful charge OR an open
--         invoice. All paid services (group/B&T/private/day-school/care).
--      2. EVALUATION GATE (dog readiness — added Day 12b): lead dog has
--         evaluation_status='passed'. Gates day-school, day-care,
--         board-and-train, boarding. 'evaluation' category bypasses by
--         construction; group-class + private-lesson are not eval-gated.
--      3. VACCINE GATE (health): lead dog has a live, in-date dog_vaccines
--         row for every required_vaccines that gates the category (date math
--         in America/Chicago).
--      4. AGREEMENT GATE (legal): owner has signed the current version of
--         every required agreement_documents applicable to the category.
--
--  bookSession (Day School/Care with credits): ONE transaction —
--    lock per dog, ascending: pg_advisory_xact_lock(hashtext('dog:'||dog_id)),
--      the id lowercased at the parse boundary;                -- no double-spend
--    lock per (location, date), ascending:
--      pg_advisory_xact_lock(hashtext('capacity:'||location||':'||date)), the
--      day-capacity analogue of the cohort row lock, which a staff cap edit
--      takes too, so the two serialise;
--    read the campus's settings under those locks; assert the cap (a live
--      day_capacity row, else the campus's rule) covers every live non-staff
--      dog on the date, day school and daycare together, plus the request's;
--    INSERT booking (+ booking_dogs);
--    INSERT credit_ledger (delta = -1, reason='booking-debit', booking_id)
--      per dog per mode; assert post-balance >= 0 OR a charge covers it.
--      (payments_enabled = runtime kill switch, not a deferral.)
--
--  cancelBooking(bookingId): ONE transaction (Day 13) —
--    1. lockById(tx, bookings) — row lock, serialize concurrent cancel
--       attempts on the same booking (a top-up day's charge lock first).
--       404 if not found, 409 `conflict` if already cancelled, 403 if
--       principal is neither owner nor staff. A pending row cancels its whole
--       order. A day-school or day-care row is then refused (CXL-U09,
--       6.0.0-lg5.1): 409 `session_ended` once Chicago now has reached the
--       campus's day.pickup_close_time on its date, then 409
--       `session_checked_in` while any dog still on it has folded past
--       `expected` on the check-in log (an undone check-in does not count).
--    2. UPDATE bookings SET status='cancelled', cancelled_at=now(),
--       cancel_forfeited = false. No cancel forfeits (6.0.0-lg5.2, P21;
--       CXL-U04, design §2.7:4115-4159): every cxl.* key is stored only and
--       no cancel window exists (M5.08 dropped cancel_window_settings), so a
--       deadline stamped on a row before P21 is read by nothing.
--    3. Credit the booking back, and move no money: each live booking-debit
--       (one no return names yet) → INSERT one +1 'settlement-return' naming
--       it in reverses_entry_id (M5.03, M5.10), to the lot it drew from, or a
--       fresh lot when that lot can pay no later date (the one return writer,
--       creditLedgerRepository.refundForBooking). Append-only; the balance
--       recomputes to its pre-booking value. A day row's live share with no
--       live debit is a 500 and one alarm, never a cancel that moves nothing
--       (design §2.3:2502-2505). No cancel mints a refunds row: there is no
--       card-paid session (design.md:4151-4154). A pending row's cancel
--       cancels its whole order, where the engine refunds a top-up that won
--       no seat (F4), the one automatic refund.
--    4. Capacity release:
--         - day_capacity is dynamic (assertCapacityWithinLock counts
--           non-cancelled rows). Flipping status='cancelled' IS the
--           release; no decrement needed.
--         - cohorts.filled is an explicit counter; for group-class
--           bookings, decrement by the non-staff dog count under the
--           same cohort row lock the enroll path uses. (This cancel refuses a
--           group-class booking, 422 "cohort withdraw", so the decrement is the
--           withdraw's, POST /enrollments/:cohortId/withdraw.)
--    5. Enqueue 'booking-cancelled' notification (deep-links to
--       /bookings/:id so the owner sees it in the bell popover).
--    Post-commit: invalidate caches for the booking list, dog credit
--    balance, capacity (avail:{location}:*), and dog profile.
--
--  cancelOneDog(bookingId, dogId): ONE transaction (6.0.0-lg5.1, s11, CXL-U09) —
--    the owner's POST /bookings/:id/dogs/:dogId/cancel and the staff's POST
--    /staff/bookings/:id/dogs/:dogId/cancel. The same locks in the same order as
--    cancelBooking. 404 → 422 (not a day program) → 409 per_dog_cancel_off (the
--    owner's, cancellation_global_settings.per_dog_cancel_enabled) → 409
--    session_cancelled (the session or her share) → 409 payment_pending → 409
--    session_ended → 409 session_checked_in (HER folded state). Then her share's
--    expired_at is stamped (her seat is free), her one live debit comes back as a
--    'settlement-return' naming it, and when she was the last dog still on it the
--    session flips 'cancelled' with its reminders torn down, her share kept. When
--    another dog stays and she was the one the queued booking-reminder names, the
--    reminder is re-pointed to the dog who now leads (P20 fix 1, Opus L1).
--    Always the credit: no window, no forfeit.
--
--  The board's verbs (6.0.0-lg5.1, DAY-U29, DAY-U33, DAY-U34): each one transaction —
--    lockById(bookings) FOR UPDATE → the dog row (no key update) for the
--    check-in's last_seen_on → the pool for a ledger write. Each appends one
--    checkin_events row; a ticked check-out writes one 'settlement-return' and a
--    re-check-in after it one 'booking-debit' back, in the event's transaction,
--    each naming its event in credit_ledger.checkin_event_id (M5.10, P20 fix 1):
--    what an event wrote is read by that link, never by equal created_at stamps.
--    The re-debit reverses its return: into the lot the return went to while that
--    lot still holds the credit, whatever its date (P20 fix 2, §10), else the
--    soonest-expiring lot live now that pays the session's date; with none, 422.
--    The settling verbs (turn-away, send-home, no-show) append the share's one
--    settling event (M5.02's index) and, in the same transaction, settleDayShare:
--    round(day.sent_home_{before,after}_training_return_fraction × 1) credits back
--    as one 'settlement-return' naming the share's live debit and the event; never
--    money. A turned-away share holds no seat (both capacity counts drop it).
-- =============================================================================

-- =============================================================================
-- Table descriptions (pg_description) — DataGrip right-click > Description shows
-- these instead of an auto-generated blurb. Keep one concise purpose sentence
-- per table; update alongside any structural change.
-- =============================================================================
COMMENT ON TABLE  owners                         IS 'Pet-owner accounts; the Supabase-Auth mirror row (keyed by supabase_uid). Ownership root for dogs, bookings and threads. Soft-expire only.';
COMMENT ON TABLE  staff                          IS 'NWA staff/trainers; Supabase-Auth mirror row with a role claim. Authors reports, approves requests, replies to threads, marks attendance. Staff are never clients.';
COMMENT ON TABLE  dogs                           IS 'A dog, owned by EITHER a client owner OR a staff member (XOR). Staff-owned dogs are capacity-exempt. Carries profile, evaluation gate, care sub-records.';
COMMENT ON TABLE  vets                           IS 'Dog''s primary vet / clinic contact (name, phone, email, address) so staff can call to confirm vaccines or ask health questions. One clinic = one row, many dogs.';
COMMENT ON COLUMN dogs.primary_vet_id            IS 'FK → vets.id; the dog''s primary veterinarian on file. NULL = none recorded. ON DELETE SET NULL.';
COMMENT ON TABLE  required_vaccines              IS 'Catalog of vaccines that GATE bookings; gates_categories is the data-driven rule the booking vaccine trigger reads (no hardcoded list).';
COMMENT ON TABLE  dog_vaccines                   IS 'Per-dog vaccination records with expiry; drives vaccine-due warnings. requirement_key set = satisfies a required_vaccines gate, NULL = display-only.';
COMMENT ON TABLE  dog_medications                IS 'Per-dog medication entries (name/dose/frequency) shown in Care Notes.';
COMMENT ON TABLE  dog_feeding                    IS 'Per-dog feeding instructions (1:1 with dogs).';
COMMENT ON TABLE  dog_completed_classes          IS 'Group classes a dog has completed; server-derived source for prerequisite eligibility (e.g. Manners-2 requires Manners-1).';
COMMENT ON TABLE  group_classes                  IS 'Catalog of group-class offerings (Puppy, Manners 1/2): price, capacity, enrollment type, prerequisite.';
COMMENT ON TABLE  cohorts                        IS 'A scheduled run of a group class (start date, weekly time, capacity, filled). Hard capacity ceiling enforced.';
COMMENT ON TABLE  class_meetings                 IS 'One weekly meeting of a group-class run (M5.39): when, at which campus, this week''s own place (place_label, NULL = the campus), and what staff posted for the whole class. revision goes up by one on every save. Audited.';
COMMENT ON TABLE  class_resources                IS 'Per-group-class resource links (handouts / info pages) shown on the dog-profile Group page; gated by completion — surfaced only once a dog has a live dog_completed_classes row for the class.';
COMMENT ON TABLE  reports                        IS 'Trainer report cards. Base row + program discriminator + JSONB results/content (curriculum, private-lesson, stay, cohort variants).';
COMMENT ON TABLE  media_assets                   IS 'Metadata + Cloudflare-R2 object key for every photo/video (dog, owner, report). Never stores the bytes themselves.';
COMMENT ON TABLE  media_derivative_jobs          IS 'Worker queue: one row per media_assets row needing derivative processing (sharp images / ffmpeg video). Append-only by nature; status flips pending → processing → done | failed.';
COMMENT ON TABLE  bookings                       IS 'A confirmed scheduled session of any service category; the unified booking record (all six categories read back here).';
COMMENT ON TABLE  booking_dogs                   IS 'Dogs on a booking (lead + additional), one share each; a share cancelled alone carries expired_at. A dog''s presence is the check-in log''s (checkin_events).';
COMMENT ON COLUMN booking_dogs.after_school      IS 'Her opt-in to that date''s after-school session at the campus (M5.04, DAY-U43): counted in dogs against day.after_school_capacity_count; never charged in v1.';
COMMENT ON TABLE  checkin_events                 IS 'The append-only check-in log: one row per board verb on one dog''s share of one session (M5.01). A dog''s state is folded from her live events in seq order; an undo names the event it removes. Never edited or deleted, except by a cascade from booking_dogs.';
COMMENT ON TABLE  pending_requests               IS 'Owner-submitted requests awaiting staff approval (private lesson, boarding, board-and-train) before they convert to bookings.';
COMMENT ON TABLE  pending_request_dogs           IS 'Dogs attached to a pending request (lead + additional), mirroring booking_dogs.';
COMMENT ON TABLE  pending_request_preferred_dates IS 'The owner ranked preferred date/time slots for a pending request.';
COMMENT ON TABLE  day_capacity                   IS 'Sparse per-(location, calendar-day) seat overrides for Day School and Day Care combined; a live row wins over the campus''s day.daily_capacity_dogs and day.open_weekdays_list, which the API applies when no row exists.';
COMMENT ON TABLE cancellation_policy_settings IS 'The cxl per-service cancellation policy (M5.07): one row per service category, every key seeded and stored only, read by nothing in v1 (money cut 3). Audited.';
COMMENT ON TABLE cancellation_global_settings IS 'The cxl global switches (M5.07; singleton, id = true): stored only, except per_dog_cancel_enabled, which the owner''s one-dog cancel reads (s11). Audited.';
COMMENT ON TABLE migrations_applied IS 'One row per migration step applied through npm run migrate:apply: the step id, who ran it, and the sha256 of the exact bytes sent. Written as the step''s last statement, in its transaction.';
COMMENT ON TABLE account_settings IS 'The acct settings domain (singleton, id = true): account lifecycle switches and the signup field requirement map. Audited (STAFF-74); edited through PATCH /staff/settings/acct.';
COMMENT ON TABLE alumni_settings IS 'The alum settings domain (singleton, id = true): the alumni re-check clock. Audited (STAFF-74); edited through PATCH /staff/settings/alum.';
COMMENT ON TABLE cash_settings IS 'The cash settings domain (singleton, id = true): cash and check policy, every key stored only in v1 (R2). Audited (STAFF-74).';
COMMENT ON TABLE credit_settings IS 'The cred settings domain (singleton, id = true): whether credits expire, the expiry notice leads, hand-grant and return expiry months. The one store of cred.expiry_warning_lead_days. Audited (STAFF-74).';
COMMENT ON TABLE day_program_settings IS 'The day settings domain: one global row (location NULL) and one row per campus, every day.* key a typed column on its tier, plus each campus''s offerings document (E03). Audited (STAFF-74); edited through PATCH /staff/settings/day/:location.';
COMMENT ON TABLE dog_gate_settings IS 'The dog settings domain (singleton, id = true): the booking gate switches, the card-for-evaluation rule and the spay/neuter policy. Audited (STAFF-74).';
COMMENT ON TABLE evaluation_settings IS 'The eval settings domain: one global row (location NULL: re-evaluation clock, failed-rebook wait) and one row per campus (daily evaluation cap). The evaluation price is its service_rates row, not a column here. Audited (STAFF-74).';
COMMENT ON TABLE migration_settings IS 'The mig settings domain (singleton, id = true): the Gingr pilot import''s limits and switches. Audited (STAFF-74).';
COMMENT ON TABLE messaging_settings IS 'The msg settings domain (singleton, id = true): message limits, the reply signature, and the default and backup responders (set by staff:provision). Audited (STAFF-74).';
COMMENT ON TABLE notification_settings IS 'The notif settings domain (singleton, id = true): send times, reminder and expiry-notice leads and channels, the email sender. Audited (STAFF-74).';
COMMENT ON TABLE payment_settings IS 'The pay settings domain: one row per (key, scope), value jsonb; scope ''global'' except charge_timing_mode, which is per service. Seeded whole at M1.13. Audited (STAFF-74); audit_log is the change history.';
COMMENT ON TABLE reports_settings IS 'The rpt settings domain (singleton, id = true): events and gallery switches and limits, the media upload cap. Audited (STAFF-74).';
COMMENT ON TABLE vaccine_settings IS 'The vax settings domain (singleton, id = true): accepted proof file types and the typical full-vaccination age. Audited (STAFF-74).';
COMMENT ON TABLE staff_settings IS 'The staff settings domain (singleton, id = true): the five role lists that gate the money verbs (refund, hand credit edits, desk sale, custom invoice, end-of-day totals) and the portal idle sign-out minutes. Every key is roles class (owner only); the owner role passes every list. Audited (STAFF-74).';
COMMENT ON TABLE  credit_packages                IS 'Effective-dated catalog of purchasable credit packages: each row names one campus, program and tier, and a key names one campus. Price, credits, key, campus, program, tier, single_day and effective_from are written once (trigger credit_packages_terms_fixed); a price or credit change is a new row selling 30 days on; a name, Popular or expiry_months edit opens a new row today or corrects today''s row in place; a stop closes effective_to. Rows are never deleted, with one exception: a scheduled row (effective_from after today) that is cancelled or replaced before its first day, which no purchase can reference; the audit trigger keeps it whole with its staffer.';
COMMENT ON TABLE  credit_ledger                  IS 'Append-only credit transactions, the owner''s: one pool per (owner, location, mode, tier), modeled as expiring LOTS. A source row (delta>0, lot_id NULL) carries expires_at; debits and returns name their lot, and dog_id on a debit is the dog served. Balance counts only live lots. Corrections are reversing entries.';
COMMENT ON TABLE  credit_lot_expiry_edits        IS 'Every hand move of a lot''s expiry (CRED-U15), from the locked read, so a lot''s dates chain. Append-only.';
COMMENT ON TABLE  stripe_customers               IS 'Maps an owner to their Stripe customer id (1:1).';
COMMENT ON TABLE  payment_methods                IS 'Owner saved Stripe payment methods (token + displayable brand/last4); raw PAN never stored. Removal = expire (retained for charge history).';
COMMENT ON TABLE  charges                        IS 'Stripe PaymentIntent records (package purchase, board-and-train, group-class). Retained financial record.';
COMMENT ON TABLE  invoices                       IS 'Money owed and unpaid: the pay-later twin of a charge, with a due_at. No worker bills an invoice on its own: it stays open until a person settles it, and it flips to paid when settled.';
COMMENT ON TABLE  refunds                        IS 'Refunds against a prior Stripe charge (partial allowed). Append-only retained financial record; money-back, distinct from a credit_ledger settlement-return.';
COMMENT ON TABLE  agreement_documents            IS 'Catalog of liability waivers / policy docs that gate bookings; applies_to empty = all categories. current_version drives the signature gate.';
COMMENT ON TABLE  agreement_signatures           IS 'Append-only legal fact: an owner signed document_key at version. Immutable — a new version is a new row, never edited/deleted.';
COMMENT ON TABLE  service_rates                  IS 'Effective-dated price catalog per (category, location). Append-only: never value-overwritten — a change closes the open row (effective_to) + inserts a new one; a mistake/cancel sets voided_at (soft-void, excluded from active, predecessor reopens). created_by/voided_by stamp the actor; the rows + audit_log are the change history.';
COMMENT ON TABLE  idempotency_keys               IS 'Client-mutation request dedupe (Idempotency-Key header). The ONE table exempt from never-delete: transport state, TTL-pruned by a sweep.';
COMMENT ON TABLE  threads                        IS 'Owner-to-staff message threads, organized by topic/category.';
COMMENT ON TABLE  thread_dogs                    IS 'Dogs a message thread is about (zero or more).';
COMMENT ON TABLE  messages                       IS 'Individual chat messages within a thread; polymorphic owner-or-staff sender. Unsend/delete = expire (text retained in audit_log).';
COMMENT ON TABLE  message_attachments            IS 'Photo/video attachments on a message → media_assets (purpose=message-attachment). Append-only; position orders within the bubble. Hard message delete cascades.';
COMMENT ON TABLE  event_series                   IS 'The recurring definition behind a repeating event (e.g. Public Pups, weekly). Each concrete week is its own events row via events.series_id.';
COMMENT ON TABLE  events                         IS 'A dated event occurrence (Public Pups week, Yappy Hour) with location; series_id NULL = one-off. Optional soft attendance cap (staff-overridable).';
COMMENT ON TABLE  event_rsvps                    IS 'An owner RSVP to an event; un-RSVP = expire.';
COMMENT ON TABLE  event_rsvp_dogs                IS 'Dogs included in an event RSVP.';
COMMENT ON TABLE  notifications                  IS 'Delivered in-app notification feed (bell popover); append-only, deep-link path is producer-written.';
COMMENT ON TABLE  scheduled_notifications        IS 'Worker queue of pushes/notifications to emit at or after a time (boarding 24h check, booking reminders, report-published). dedupe_key makes enqueue idempotent.';
COMMENT ON TABLE  notification_dogs              IS 'Dogs a notification is about; drives the stacked-avatar in the bell row.';
COMMENT ON TABLE  announcements                  IS 'School-wide (optionally city-targeted) home-screen announcements; is_pinned keeps recurring ones (Public Pups) always visible.';
COMMENT ON TABLE announcement_signups IS 'A family''s dog on an announcement''s sign-up list (M5.42, item 66): one live row per (announcement, dog); a withdrawal expires it. Counted only while the row, its dog and its owner are live. A list for staff: no money, no credits, no seat. Audited.';
COMMENT ON TABLE  device_tokens                  IS 'Registered Expo push tokens per owner/device for outbound push; revoked token = expire.';
COMMENT ON TABLE  audit_log                      IS 'Append-only history: the OLD row (JSONB) of every UPDATE/DELETE on soft-expire tables. Makes "nothing is ever lost, even edits" true. Never edited or pruned.';
COMMENT ON VIEW   owner_credit_balance           IS 'Derived per-(owner,location,mode,tier) credit balance over the append-only ledger; counts only LIVE lots (lot_is_live, M4.08).';
