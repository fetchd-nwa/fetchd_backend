# DATA-CONTRACT.md — Node API ⇄ FE wire contract + decision register

Locked 2026-05-18. The bridge between `.claude/backend/schema.sql` (the DB) and the FE
repository swap. **The Node API must emit JSON in exactly the shapes below so
the existing `src/repositories/*` `toX()` translators keep working unchanged.**
Read `BACKEND-ARCHITECTURE.md` first for system context.

The wire format is **snake_case, absolute ISO-8601 (`timestamptz`), UUID string
ids** — it mirrors today's mock JSON shape minus the mock-only quirks (no
anchor date-shift; no client-minted ids; structured fields instead of the
flat-string encodings). The FE branding (`as DogId` etc.) happens at the repo
boundary exactly as it does today; the FE does not change.

---

## A. Decision register — LOCKED rulings

These were ruled and committed by Allison this session. Rationale included so a
future reader doesn't relitigate.

| #      | Decision                                  | Ruling                                                                                                                                                                                                                                                                                                                                                 | Why                                                                                                                                                                               |
| ------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **R1** | `PendingRequest` single-dog vs. multi-dog | **Align to Booking's multi-dog shape** (lead dog + `additional_dog_ids`; DB uses a `pending_request_dogs` join table). Kill the N-rows-per-dog + `notes.joint` glue.                                                                                                                                                                                   | Approval becomes a structure-preserving request→booking transform, not a merge. Schema-defining.                                                                                  |
| **R2** | `Report` optional-soup vs. union          | **TS discriminated union on category/program; DB = base row + `program` discriminator + JSONB `content` (variant doc) + JSONB `results` (curriculum).**                                                                                                                                                                                                | Variant payloads are deep, document-shaped, read-mostly, authored as a unit by the portal. 4 detail tables would be schema overkill. This _is_ the portal's 4 author-form shapes. |
| **R3** | No entity carries an owner                | **Ownership root = `owners`; `dogs.owner_id`; `bookings`/`threads`/`pending_requests` carry a denormalized `owner_id`.** Authz flows owner→dog→everything.                                                                                                                                                                                             | The mock assumed one global user. Multi-tenant authz needs an ownership root; Node middleware enforces it (no RLS).                                                               |
| **R4** | Staff identity                            | **Real `staff` rows keyed to a Supabase UID + `role` claim** (same Supabase project). `lib/staff.ts` roster is the seed. Messages carry a polymorphic `owner                                                                                                                                                                                           | staff` sender.                                                                                                                                                                    | The staff portal needs real principals; one auth system, one JWT path. |
| **R5** | Dates / time                              | **Absolute `timestamptz` on the wire.** Anchor-relative shifting was a mock-only demo trick — stripped at the repo swap. Capacity day stays a calendar `date`, not an instant.                                                                                                                                                                         | Real timestamps are absolute; the day-shift mechanic does not exist server-side.                                                                                                  |
| **R6** | IDs + import seam                         | **Server UUID strings; FE brands at the boundary, unchanged.** Every migratable entity carries nullable `external_ref` + `source ('app'\|'gingr'\|'seed')` — `'seed'` added 2026-05-19 for curated preloads (e.g. starter vets), idempotent via the partial unique.                                                                                    | Clean-slate v1, but a _later_ Gingr import must be an additive backfill, never a contract/schema break.                                                                           |
| **R7** | `Dog.completed_class_keys`                | **Server-derived eligibility.** `dog_completed_classes` rows fed from completed group-class bookings; the API returns a computed `eligible` boolean per (dog, class). Client never gets raw history to judge.                                                                                                                                          | The mock field is explicitly flagged temporary; trusting a client flag for a paywall/prereq gate is wrong.                                                                        |
| **R8** | `focus_areas` flat strings                | **API emits the structured shape** (`staff_preference`, `descriptor_keys`); the `"staff:rachel"`/`"descriptor:high-energy"` string encoding was a mock-JSON authoring convenience, dropped. Δ 2026-06-17: the single `comfort_level` enum was replaced by a staff-defined, multi-select `descriptor_keys: string[]` (vocabulary in `dog_descriptors`). | No reason to keep a stringly-typed wire format once it's a real DB column; the comfort scale became an org-tunable trait list.                                                    |

Lifecycle consequence of R1+R3+R4: a `pending_request` has a real
`status: submitted → approved → converted | cancelled`, `approved_at`,
`approved_by_staff_id`, and `converted_booking_id`. The minimum staff portal
drives this — **not** auto-confirm (that workaround died when the portal entered
scope).

### Review status — 2026-05-18 (frozen)

The four flagged engineering deviations were walked with Allison and ruled:

- **R2 — Report storage = JSONB**: confirmed. Base columns + `program`
  discriminator + JSONB `results`/`content`. Future analytics path: query
  JSONB directly → generated columns for hot fields → projection/read-model
  table when serious BI lands. JSONB→relational is an easy SQL backfill and
  FE-invisible as long as the API contract shape holds (the API absorbs any
  re-nesting server-side). Prereq: validate report payloads with Zod at the
  Node write boundary.
- **Credits = append-only `credit_ledger` + balance view**: confirmed (not a
  mutable counter). Correct primitive once money is involved; built empty/cheap
  built day one (Stripe test mode in dev/staging — not deferred); credits expire via a **lot model** (Δ 2026-06-18, superseding the 2026-05-19 "never expire" decision — see the §B Credits entry); O(1) reads recovered via matview/Redis cache
  without losing the audit trail.
- **Dog age = `birthdate`, derive `age_months`**: confirmed (already in
  `schema.sql`; FE already collects DOB so zero FE work).
- **`toPendingRequest` adapter change**: acknowledged as a locked _consequence_
  of R1+R8, not a separate decision. One repo-layer translator, changes only
  when the backend lands.

The contract (this doc + `schema.sql` + `BACKEND-ARCHITECTURE.md`) is **frozen**.

**Amendment 2026-11-05 (wire 4.0.0, P16; R1, R2): credits are the only tender.**
`POST /bookings` carries a required `payment: {kind: 'credits', tier?, top_up?}`. The
strings `'credits'` and `'payg'`, a missing `payment`, `kind: 'payg'`, `kind: 'card'` and
a top-level `payment_method_id` are each 400 `bad_request`, and `payment` is `.strict()`
at both levels. A booking opens no invoice and touches no card, so `charge_purpose =
'payg'` is written by nothing: it survives on rows already written, which the auto-charge
lane reads until P17 deletes it. Short on credits answers 422 `insufficient_credits` with
`shortfall` and `short_dates` (one entry per missing credit, a dog's last dates, so their
length is `shortfall`) and `top_up_offer: null`. `top_up` is typed and refused: any body
carrying it gets that 422, past the gates and with the card unread, and with credits
enough that is `shortfall: 0`. `tier` is accepted and read by nothing; P18 makes both
live. `ChargeBlocker` gains `insufficient_funds` (Stripe's `decline_code` under
`card_declined`) and `expired_card`. Voiding a rate that began before today, when it
has a predecessor, is 409 `conflict` (PAY-U41). Every amendment below that describes
pay-as-you-go on a booking is a dated record, not the contract: `src/contracts/wire.ts`
is.

**Amendment 2026-05-19 (launch scope, not the register).** The v1
_payments-deferral_ is dropped. Payments are **built from day one** against
Stripe **test mode** (test keys in dev/staging — fully functional, fake
money); **live keys only at the real production launch** (env split:
test=dev/staging, live=prod — test mode never charges a real card, so
prod-to-real-clients MUST use live keys). `payments_enabled` survives only as
an operational kill switch (RUNBOOK incident use), never a launch-scoping or
deferral device. Register R1–R8 are unchanged — this is a launch-scope
change, not a contract decision, so the freeze still holds.

**Amendment 2026-05-19 (hardening bake, not the register).** Six additive
hardenings; register R1–R8 unchanged, freeze holds (these are integrity /
scope, not contract-shape decisions). (1) **Soft-expire ↔ natural-key fix:**
every natural-key UNIQUE/PK on a soft-expire table is now a _partial_ index
(`WHERE expired_at IS NULL`) so expiring a row frees its key for a fresh live
row; `dog_completed_classes` gained a surrogate `id`. (2) **Vaccine gate**
(health): `required_vaccines` catalog + `dog_vaccines.requirement_key`; a
`bookings` BEFORE-INSERT trigger blocks a gated category when the lead dog
lacks a current required vaccine (staff dogs exempt; America/Chicago date
math). (3) **Agreement gate** (legal): `agreement_documents` +
`agreement_signatures` (append-only); trigger blocks a booking until the owner
has signed the current required waiver for the category. (4) **Refunds +
cancellation window:** `refunds` table (partial allowed, append-only) +
`bookings.cancelled_at/cancellation_reason/cancel_deadline_at/cancel_forfeited`
(*Δ 6.0.0-lg5.2, P21: no cancel has a window, forfeits or moves money; nothing stamps
`cancel_deadline_at`. §T*).
(5) **Per-location capacity:** `bookings.location` + `day_capacity` re-keyed
`(location, date)`. (6) **Pricing + idempotency:** effective-dated
`service_rates` catalog; `idempotency_keys` for client-mutation dedupe (the
sole table exempt from never-delete — transport state, TTL-pruned). FE wire
impact: none beyond the additive `DayCapacity.location` / `Booking.location`
keys below; the three gates surface as typed 4xx errors the FE already
renders via the error abstraction.

**Amendment 2026-05-19 (vets, not the register).** Additive `vets` table +
`dogs.primary_vet_id` (single primary vet/clinic per dog so staff can call to
confirm vaccines / ask health questions; M2M `dog_vets` and per-shot
`dog_vaccines.issued_by_vet_id` deliberately deferred — YAGNI). Follows the
locked conventions (soft-expire, import seam, **partial** `(source,
external_ref)` unique per the hardening-bake fix — not a plain inline UNIQUE).
Dog wire shape gains optional `vet?` (resolved from `primary_vet_id`); the
current FE has no vet UI and ignores it. Register/freeze unchanged. Table
count 44 → 45.

Population/curation model: ~50 vets preloaded with `source='seed'` ('seed'
added to `record_source`, R6) + a stable `external_ref` slug → idempotent
re-seed via the partial unique. Owners pick from the list when creating a dog;
"not listed" → `POST /vets` with `source='app'`. **De-dup is a create-flow
concern** (search-existing-first typeahead, `GET /vets?q=`), never a DB
constraint — a fuzzy clinic name can't be UNIQUE. `PATCH/DELETE /vets`
**[staff]-only** (shared row); expiring a vet referenced by live dogs is
API-blocked. A `verified` flag + staff merge UI is **deferred to the admin
dashboard** (provenance `source='seed'` is the v1 trust signal — YAGNI until
that product exists).

**Amendment 2026-05-20 (Day 6a — OR-prereq, not the register).** The schema
freeze opened narrowly to fix a real business gap: a class can require ANY
ONE of multiple prereqs (the planned `public-manners` class will need
`manners-1` OR `manners-2`). The singular `group_classes.prereq_class_key`
FK couldn't express OR. Dropped that column; added a `class_prereq_options`
join table (M:N, soft-expire, surrogate `id` + partial-unique per the
hardening-bake fix). Multiple rows per `class_key` = OR alternatives;
zero rows = no prereqs. Pure OR-of-singles for now — if AND-chains arrive
(a class needing `manners-1` AND `puppy`), add `group_id smallint` to the
join and treat group_id as the AND-set, OR across groups (DNF). Register
R7 unchanged (eligibility is still server-derived). Table count 45 → 46.

**Clarification 2026-05-20 (Day 6b — `reports.results` JSONB envelope, doc-
only).** `reports.results` JSONB was internally contradictory: the block
comment said `Record<skillKey, SkillResult>` (skills grid only); the inline
column comment said "skill grid + practice + friends etc." The §B Report
wire has FOUR sibling curriculum keys (`results`, `practice_at_home?`,
`friends_today?`, `additional_skills_completed?`) but the table has only
two JSONB columns. Pinned: `reports.results` is an **envelope** holding all
four — `{ results: Record<skillKey, SkillResult>, practice_at_home?,
friends_today?, additional_skills_completed? }` (snake_case verbatim from
the mock JSON). The wire helper spreads the envelope to the four top-level
sibling keys per §B. No DDL change; both schema comments tightened. R2
unchanged. Day-12 (report mutation) pins the Zod validator against this
envelope shape.

**Clarification 2026-05-21 (Day 7b — `GET /notifications` cursor-pagination
shape, wire pin).** §C notifications listed `GET /notifications` without
specifying the page shape. Pinned at Day 7b:

- **Response envelope:** `{ items: NotificationWire[], next_cursor?: string }`.
  `items` is the page in DB order; `next_cursor` is omitted when no further
  page exists. Envelope over `Link`-header pagination because TanStack
  Query's `useInfiniteQuery` reads the cursor from the body cleanly and
  the FE doesn't carry header-parsing infrastructure.
- **Cursor:** base64url-encoded JSON `{ "r": "<received_at ISO-8601>",
"i": "<id UUID>" }`. Encodes the keyset values by value (not an opaque
  server-stored handle) so the API stays stateless and a debugger can
  inspect any cursor by hand.
- **Page boundary:** `(received_at, id) < (cursor.r, cursor.i)` ordered
  `received_at DESC, id DESC`. `id` is the deterministic tie-breaker for
  same-millisecond rows. The server fetches `limit + 1` rows and uses the
  `limit+1`-th row's anchor as `next_cursor` (omitted when ≤ `limit`).
- **Limit:** `?limit=` query param, default 50, max 200. Out-of-range
  values return 400 `bad_request`. Malformed cursor (bad base64, bad JSON,
  bad payload shape) returns 400 `bad_request` — never a silent fallback
  to page 1, which would mask client bugs.

**Amendment 2026-07-24 (Notifications Phase 1 — read/dismiss mutation verbs +
`dismissed_at` soft-tombstone).** The notifications feed gained three bodyless
mutation verbs (see §C) and a `notifications.dismissed_at timestamptz` column
(NULL = live), modeled on `device_tokens.expired_at`. No wire-shape or contract
change — all three verbs return **204 No Content** and `NotificationWire` is
unchanged (`dismissed_at` is server-internal, never emitted).

- **Read state** — `POST /notifications/:id/read` marks one row read
  (`read_at = COALESCE(read_at, now())`, idempotent); `POST /notifications/read-all`
  marks every unread row read. Both owner-only. A read row **stays in the feed**,
  now flagged `is_read: true`, and drops out of `unread-count`.
- **Dismiss = soft-tombstone** — `DELETE /notifications/:id` sets `dismissed_at`
  (idempotent via `COALESCE`); the row is **retained for audit** but filtered out
  of both `GET /notifications` and `GET /notifications/unread-count`
  (`dismissed_at IS NULL` on both reads). Dismiss ≠ read: a read row still shows,
  a dismissed one does not. No undo, no trash UI (Apple-style swipe-away),
  consistent across the owner's devices.
- **Anti-enumeration** — `owner_id` is in the UPDATE `WHERE`; 0 matched rows
  (missing, dismissed-already-is-fine via COALESCE, or another owner's) → 404,
  no separate ownership SELECT. Staff principals → 404 on `:id/read` / `DELETE`
  (read-all is a 204 no-op, matching the soft-empty-feed convention of the GETs).

**Amendment 2026-07-24 (Notifications Phase 2 — structured entity ref
(`deep_link_kind`/`deep_link_id`) + producer `deep_link_path` corrections +
cancel-time schedule teardown).** Companion to the Phase-1 amendment above; all
backend-side and wire-invisible this phase — no `WIRE_CONTRACT_VERSION` bump. The
two new columns stay server-internal until the Phase-3 contract bump derives the
path from them.

- **Structured entity ref (decision 3).** `notifications` and
  `scheduled_notifications` each gained `deep_link_kind text` + `deep_link_id
  uuid` (both nullable) — the entity a tap targets, carried as a (kind, id) pair
  instead of only a hand-written `deep_link_path` string. `NotificationWire` is
  UNCHANGED (neither column is emitted yet); producers still hand-write the path
  this phase. Phase 3 (landed 2026-07-25, amendment below) bumps the contract to
  move the notification wire SHAPES into `wire.ts` and derive the path from the
  structured (kind, id) pair via a shared `deepLinkToPath()` helper — the two
  columns stay server-internal, NOT emitted on `NotificationWire` — correct-by-
  construction, which kills the mis-parse class below at the root.

- **Producer `deep_link_path` corrections.** Six of the twelve producers were
  emitting a path with no matching FE route (dead-ended on Unmatched) or the
  wrong segment binding. Canonical (kind, id, path) for all twelve as of this
  phase:

  | type | kind | id | canonical path |
  | --- | --- | --- | --- |
  | booking-confirmed | `booking` | bookingId | `/bookings/:bookingId` |
  | booking-cancelled | `booking` | bookingId | `/bookings/:bookingId` |
  | booking-reminder | `booking` | bookingId | `/bookings/:bookingId` |
  | boarding-profile-check | `dog-manage` | leadDogId | `/dog-manage/:leadDogId` ← |
  | report-published | `report` | reportId | `/report-card/:dogId?reportId=:reportId` ← |
  | message-received | `thread` | threadId | `/chat/:threadId` ← |
  | payment-succeeded | `invoice` | invoiceId | `/account/invoices` ← |
  | payment-failed | `invoice` | invoiceId | `/account/invoices` ← |
  | membership-ended | `membership` | membershipId | `/account/memberships` |
  | credits-expiring | `dog-profile` | lot.dogId | `/dog-profile/:dogId` ← |
  | alumni-attendance | `dog-profile` | dogId | `/dog-profile/:dogId` |
  | spay-neuter-reminder | `dog-manage` | dogId | `/dog-manage/:dogId` |

  `←` marks the six changed this phase. WHY each moved:
  - **boarding-profile-check** `/bookings/:id` → `/dog-manage/:leadDogId`
    (decision 5) — the old alias opened booking detail, but the CTA is the
    pre-stay profile/vaccine/feeding intake, which lives on the dog-manage edit
    form. Producer resolves booking → lead dog.
  - **report-published** `/reports/:reportId` →
    `/report-card/:dogId?reportId=:reportId` — the old path dead-ended: the RN
    route `app/reports/[dogId]` binds the segment as `dogId`, so a report id fed
    there resolved no dog + an empty list. Producer now threads `body.dog_id`
    (the report id rides the query string).
  - **message-received** `/messages/:threadId` → `/chat/:threadId` — no
    `/messages/:id` route exists (the thread screen is `app/chat/[threadId]`);
    the old path landed on Unmatched.
  - **payment-succeeded / payment-failed** `/account/billing` →
    `/account/invoices` — no `/account/billing` route exists (`app/account`
    carries only `invoices` + `memberships`); both dead-ended. payment-failed is
    the only action-required push, so this one is high-impact.
  - **credits-expiring** `/credits` → `/dog-profile/:dogId` (decision 4) — no
    `/credits` route exists anywhere; the credit balance lives on the dog
    profile. Producer resolves lot → dog (`lot.dogId`); one notification per
    expiring lot.

  Reserved kinds with no producer yet: `credits`, `announcement`.

- **D4 — cancel-time schedule teardown.** Booking cancel now cancels the
  booking's pending `scheduled_notifications` — the `booking-reminder:<bookingId>`
  row (all categories) and, for boarding / board-and-train, the
  `boarding-24h:<bookingId>` row — in the SAME transaction as the cancel, so a
  cancelled booking never fires a stale reminder or profile-check. (The enqueue
  side is the §A Day-16 amendment; this closes the loop on cancel.)

**Amendment 2026-07-28 (Notifications Phase 4d — ledger settle detail +
per-card membership-ended highlight, wire 1.3.0 → 1.4.0).** Allison's third
sim-QA round; additive only (`CHANGELOG.md` [1.4.0]). No DDL — both surfaces
read from existing columns.

- **R1 — settle detail on a PAID ledger entry.** `GET /invoices` (the
  hand-mirrored `LedgerEntryWire` in `src/lib/ledgerWire.ts`, NOT in wire.ts)
  additively emits three fields on charge-sourced PAID entries, all
  omitted-on-null and absent on open/refunded rows: `settled_method`
  (`'card'|'cash'|'check'`) — `'card'` for every settled charge today
  (`'cash'`/`'check'` are reserved for a FUTURE staff mark-paid flow, none
  exists yet, so they are never emitted — no fabricated data); `settled_card?`
  (`{ brand, last4 }`) — the settling card, recovered ONLY when the paid charge
  back-references an invoice carrying a live payment_method
  (`invoices.paid_charge_id` → `invoices.payment_method_id` → `payment_methods`,
  a new left-join in `ledgerRepository.listForOwner`); a DIRECT package/membership
  charge has no invoice link and therefore no card chip (renders none rather than
  a fabricated one); `settled_at?` (full ISO, WITH time) — the precise settle
  instant, `invoices.paid_at` when invoice-linked else the charge's own
  `created_at`. The client shows the settling card + day for a card settlement,
  and day + exact time for a future cash/check one.
- **R4 — per-card membership-ended highlight.** `deepLinkToPath` `membership`
  arm: the `params.dogId`-present branch now emits
  `/dog-subscriptions/:dogId?highlight=:membershipId` (the `?highlight` value is
  `link.id`, the ending membership; `membershipRoll` already passes it — no
  producer change) so the owner app one-shot flashes the SPECIFIC ended
  subscription card. Absent `dogId` still routes to `/account/memberships`.
  Backward-compat: historical rows persist the query-less
  `/dog-subscriptions/:dogId` (and `/account/memberships`); both client parsers
  keep accepting the highlight-less form, so the query is purely opt-in.

**Amendment 2026-07-27/28 (Notifications Phase 4c — cancel attribution,
pay-in-person + payment-due, wire 1.2.0 → 1.3.0).** Per Allison's second
sim-QA round: (1) `bookings` gains `cancelled_by` (`'owner'|'staff'`, CHECK) +
`cancel_reason` (text, staff-supplied, optional) — every `cancelBookingInTx`
caller passes the actor; the staff cancel body accepts an optional trimmed
1–500-char `reason` (folded into the idempotency hash); `BookingWire`
additively emits both (omit-on-null, cancelled bookings only). (2) `invoices`
gains `payment_expected` (`'card'|'in-person'`, NOT NULL default `'card'`);
new **`POST /invoices/:id/pay-in-person`** (owner-only, idempotent, bodyless
204) flips it and, in the same tx, enqueues the new **`payment-due`** scheduled
notification (14th `notification_type` arm; dedupe `payment-due:<invoiceId>`;
`scheduled_for` = linked booking's drop-off else `due_at`, minus 1h, past-due
clamped to now; category `urgent-updates`). Charges NOTHING — the checkout
hard-stop remains portal-side per the adjudications. `GET /invoices` ledger
additively exposes `payment_expected` on open entries (an in-person invoice
renders non-payable in the app — card-paying it would double-bill drop-off).
Receipt copy helpers unified in `src/lib/invoiceReceiptCopy.ts`
(settle + auto-charge + pay-in-person all import; private copies deleted).

**Amendment 2026-07-27 (Notifications Phase 4b — entity-specific deep-link
destinations, wire 1.1.0 → 1.2.0).** Per Allison's sim-QA rulings: (1) the
`deepLinkToPath` `invoice` arm now emits `/account/invoices?invoiceId=:id` so a
payment notification opens the SPECIFIC invoice (client renders a detail modal;
paid = green Paid, open = outstanding + pay CTA); (2) the `membership` arm is
params-driven — `params.dogId` → `/dog-subscriptions/:dogId` (new owner-app
page), absent → `/account/memberships`; `membershipRoll` decides AT SEND TIME:
an owner with MULTIPLE memberships completing in the same tick gets the
overview target, a lone completion gets the dog's page. Old persisted paths
remain valid (client parser accepts both). Supporting additive reads, neither
in wire.ts (both are hand-mirrored surfaces): `LedgerEntryWire.invoice_id?` —
paid ledger entries are charge-keyed, so `GET /invoices` now exposes the
settled invoice via the `invoices.paid_charge_id` back-reference (the client's
match key for notification taps); `MembershipWire.payment_method?` `{ brand,
last4 }` — the §J.1 pinned billing card, joined live-only, omitted when the
bound card is no longer live.

**Amendment 2026-07-31 (the owner picks the card at settle time; wire 1.6.1 →
1.7.0).** Allison: _"fix the contract properly."_ Additive
(`CHANGELOG.md` [1.7.0]); **no DDL**.

The defect. `PayInvoiceModal` renders the owner's real cards and lets them
select one, and the selection then stopped at the mobile repository boundary —
`payInvoice` discarded it and POSTed a bodyless request, so the server charged
`invoices.payment_method_id`. An owner tapped "Mastercard ••8203" and their Visa
was charged. Live, on the invoices tab that had just become reachable when
`isManuallyPayable` stopped excluding PAYG and in-person invoices.

**The reason it could hide: `POST /invoices/:id/pay` was not in the contract at
all.** `InvoicePayWire` was declared in `src/routes/invoices.ts`; there was no
request type; `LedgerEntryWire` still lives in `src/lib/ledgerWire.ts`. A picker
that sends nothing and a server that ignores what it doesn't receive agree
perfectly as long as nothing writes the contract down, so `check:contracts` had
nothing to compare. Fixing the instance without fixing that would keep the class.

- **`InvoicePayRequest`** (new) — `{ payment_method_id?: string }`. Optional, and
  a bodyless POST is still the pre-1.7.0 call. The server prefers it over the
  bound card, verifies it via `loadStripePaymentContext` →
  `paymentMethodsRepository.findLiveByIdForOwner` (**404** for another owner's or
  a soft-expired card — tenancy-miss-collapses-to-404 per §G, no second
  ownership check to drift), and **repoints `invoices.payment_method_id`** at it
  inside the settle tx.
- **The repoint is not bookkeeping.** `charges` carries no `payment_method_id`
  (§B / ledger note), so `LedgerEntryWire.settled_card` is derived from
  `invoices.payment_method_id`. Without it the receipt names a card that was
  never charged. Same lever, same reason as the 2026-07-29 expired-card
  auto-charge fallback. It fires **only** on a clean succeeded settle: not on the
  lost-race branch (another path settled it; its bound card must keep naming
  whatever THAT charged, and this charge is being refunded), and not on the 3DS
  branch (nothing captured, invoice still open — repointing would silently
  rewrite the auto-charge target from an abandoned 3DS prompt).
- **Idempotency.** `requestHash` is now `hashRequestBody({ id, ...payBody })`,
  parsed BEFORE the peek so peek and `withMutation` agree (§ R7 ordering
  preserved). Canonical JSON drops `undefined` keys, so an omitted card hashes
  **byte-identically** to the old `{ id }` and no in-flight `Idempotency-Key`
  breaks. Two calls naming DIFFERENT cards now hash differently — under
  `hashRequestBody({ id })` they collided and the second replayed the first's
  stored 201, reporting a charge on a card Stripe was never asked about.
- **`InvoicePayWire`** relocated into `wire.ts` unchanged, and **`ChargeStatus`**
  moved there from `chargesRepository` (which re-exports it) because the response
  reports it; pinned against the `charge_status` pgEnum in `conformance.ts`.
- **Reminder copy** now names the day it will actually be
  (`dropOffPhrase`): "…drop off tomorrow" when it fires the day before,
  "…drop off today" when the 24h lead clamped to now — which is the COMMON case,
  since most invoices are flagged in-person less than a day before the drop-off
  they bill. A hardcoded "tomorrow" would be wrong for exactly those.

Still outside the contract and flagged, not fixed: **`LedgerEntryWire`**
(`src/lib/ledgerWire.ts`) — `GET /invoices` remains unguarded by
`check:contracts`. Bringing it in is its own contract-first change.

**Amendment 2026-08-03 (an abandoned PaymentIntent is always cancelled; wire
1.7.0 → 1.7.1).** From the three-round adversarial review of the amendment
above (finding 3, never refuted). Doc-only on the wire (`CHANGELOG.md`
[1.7.1]) — no shape change, **no DDL** — but it changes the documented
*semantics* of `InvoicePayWire.client_secret`.

**The rule, for the class.** Any path that confirms an off-session
PaymentIntent and observes a **non-succeeded** status must **best-effort
cancel** it before returning, unless a client-side completion flow for that
intent exists — and none does anywhere in this system. Left live, such an
intent can auto-succeed later while the owner's next attempt captures on a
fresh one: two succeeded charges against one invoice, and
`settleInvoiceCharge`'s duplicate refund only fires inside a settle, so
neither reverses. The auto-charge worker has always done this
(`invoiceAutoCharge.ts`, R15); `POST /memberships` and the group-class enroll
unwind do too. The two that did not now do: **`POST /invoices/:id/pay`** and
**`POST /credit-packages/:key/purchase`**.

- **Shape:** `try` / `cancel` / `catch` → `request.log.warn`, never throwing.
  An intent Stripe refuses to cancel (a rare `processing`) is covered by
  Stripe's changed-params rejection on the next same-key attempt.
- **Placement is PRE-TX**, immediately after `chargeStatus` is computed —
  §F forbids a Stripe call inside a DB transaction, and both routes' writes
  happen inside `withMutation`.
- **`client_secret` on the non-succeeded arm now names a CANCELLED intent.**
  It is returned for logging and support lookup only; a client that feeds it to
  a 3DS completion flow is building on a dead reference. Documented on the field
  in `wire.ts`. When a 3DS-completion design lands it must revisit this rule for
  on-session routes — completion needs a LIVE intent — and re-document the field
  in the same change.
- **Nothing else changes on that arm, deliberately.** The invoice stays `open`,
  `payment_method_id` unmoved, `next_attempt_at` untouched, so the worker's
  schedule and the owner's next manual attempt proceed as if the attempt never
  happened. The inserted `charges` row parks at its non-succeeded status:
  `payment_intent.canceled` is an unhandled webhook event, and R32 keeps
  non-succeeded charges out of the owner ledger, so the row is audit trail, not
  UI. For credit packages the same holds — `credits_granted: 0` on that arm,
  nothing to unwind.
- **The R36 caveat shrinks but does not vanish:** the webhook still doesn't
  re-settle a 3DS pay-later invoice, and with the intent dead that now bites
  only for the uncancellable `processing` case, which can flip to succeeded via
  webhook with the invoice left open. Out of scope; on the record.

**The gap this amendment flagged as unfixed —
`POST /requests/:id/confirm-payment` — is closed by the 1.8.0 amendment
below.** The design question it named ("the same rule, or different
semantics?") was answered: neither. It is a *grant*-creating site, so it
REFUSES rather than cancels-and-returns.

**Amendment 2026-08-03 (`charge_blocker`, and the B&T pay-now refusal; wire
1.7.1 → 1.8.0).** Additive on the wire, **no DDL**. Two independent pieces in
one bump.

**1. `ChargeBlocker` — WHY a confirm stopped, on the wire.** New union
`'authentication_required' | 'declined' | 'processing'`, carried as
`InvoicePayWire.charge_blocker?` and `CreditPurchaseWire.charge_blocker?`,
emitted **iff** the response reports a non-succeeded confirm and omitted on
every settled arm (omit-on-null). `ChargeStatus` cannot carry it: it is pinned
to the `charge_status` pgEnum by `conformance.ts`, and
`stripeIntentStatusToChargeStatus` collapses `requires_payment_method` /
`requires_confirmation` / `requires_action` / `processing` /
`requires_capture` into the single value `requires_payment` — which is exactly
the distinction the owner-facing copy depends on. Widening the enum would be
DDL; the blocker is a **sibling field, not a widening**.

- **Derivation** is one pure helper beside the collapse it compensates for —
  `stripeIntentStatusToChargeBlocker` (`src/lib/stripe.ts`), an exhaustive
  switch on the RAW Stripe status so a future one is a `tsc` error rather than
  a silent fallback: `requires_action` → `authentication_required`;
  `requires_payment_method` → `declined`; `processing` → `processing`;
  `canceled` → `declined`; and two anomalous-after-`confirm:true` statuses that
  additionally `log.warn` — `requires_confirmation` →
  `authentication_required`, `requires_capture` → `processing` (money possibly
  authorized and in flight, so "declined" would be flatly false).
- **Not persisted.** No new column: the blocker is transient advice about a
  synchronous response, not accounting state. R32 keeps non-succeeded charges
  out of every ledger read, so no read path wants it later, and support rides
  `stripe_payment_intent_id` into the Stripe dashboard.
- **Absent ≠ succeeded.** Stored idempotency replays of pre-1.8.0 responses
  carry no field. Clients derive pessimistically when it is missing.
- **`CreditPurchaseWire` relocated** from `routes/creditPackages.ts:64-70` into
  `wire.ts`, shape otherwise byte-identical — a second money response that had
  been sitting outside the versioned contract with nothing for any client's
  `check:contracts` to guard. Same move `InvoicePayWire` made at 1.7.0, same
  lesson, applied before it bit a third time.

**2. `POST /requests/:id/confirm-payment` pay-now REFUSES on a non-succeeded
confirm.** New `ApiErrorCode` **`payment_failed` → HTTP 402** (error envelope
only — error codes do not ride `wire.ts` shapes, so no wire delta from this
half), with `details: { kind: 'payment_failed', charge_blocker }` reusing the
same union so a client renders one taxonomy from either channel.

- **Why refuse rather than cancel-and-return.** The two site *classes* are
  distinct. A **settle-an-existing-obligation** site (`/invoices/:id/pay`,
  `/credit-packages/:key/purchase`) correctly 201s with the obligation still
  open, because a standing invoice exists for the money to settle against
  later. A **grant-creating** site has no such thing: `POST /memberships`
  (R28) and `POST /enrollments` (R34) both refuse, and B&T — the highest-ticket
  charge in the system — was the missing third instance, not a third pattern.
  Before this it created the booking, stamped `dropoff_at`/`pickup_at`,
  enqueued reminders, wrote the `charges` row at `requires_payment`, converted
  the request and pushed "Board & Train confirmed!" — all on money that never
  moved, with no invoice behind the charge for anything to re-settle.
- **Placement is PRE-TX** (§F forbids Stripe calls inside a transaction, and
  nothing has been written yet): best-effort `cancelPaymentIntent` per the
  1.7.1 class rule above, then throw. No booking, no reminder rows, no charges
  row, no conversion, no push — and no `idempotency_keys` row either, since the
  throw beats `withMutation`, so the request stays
  `approved-awaiting-payment` and a retry is clean.
- **The other half of the same guard: a SUCCEEDED confirm whose transaction
  then rolls back is refunded.** The capture happens pre-tx, so a concurrent
  different-key confirm that converts the request first makes this one 409 at
  the in-tx state check with money captured, no charges row and nothing to find
  it by. The route now wraps `withMutation` in the enroll-unwind shape:
  best-effort `createRefund` under `` `{key}:confirm-unwind` ``, logged loudly
  on failure, **original** error rethrown.
- **…except `idempotency_inflight`, at BOTH unwind sites (2026-08-03).** The
  capture is keyed off the client's `Idempotency-Key`
  (`` `{key}:payment-intent` `` here, `` `{key}:dog:{dogId}` `` at
  `POST /enrollments`), so Stripe's own idempotency hands a request that LOSES
  the claim race the in-flight request's already-captured PaymentIntent.
  Unwinding there refunds money the winner is about to write its charges row
  and grant against — charged, granted, **and** refunded. Both catch blocks now
  skip the unwind for that one code (`isIdempotencyInflight`, `lib/errors.ts` —
  read off `ApiError.code`, never the message, because `conflict` is a 409 too
  and must still refund) and simply return the 409; if the winner fails
  instead, its own catch unwinds its own capture. **Every other error still
  unwinds**, unchanged. This closes one interleaving, **not** the
  capture-before-tx class: the standing residual on
  `unwindCapturedIntents` — a same-key retry after a transient failure
  re-confirming an already-refunded intent — is untouched, and manual-capture
  (authorize pre-tx, capture in `postCommit`, cancel on rollback) remains the
  real fix.
- **Reachability:** no client calls this route today
  (`requests-approval.md:201`, drift #10 — the product flow dead-ends at
  approval), so this hardens the route before its payment UI ships. Zero
  regression surface now.
- **Not done here:** `POST /enrollments` keeps its existing
  `payment_required` code for the same meaning — cosmetic alignment to
  `payment_failed`, named and deferred.

**Correction 2026-07-31 (drift in the 1.5.0 amendment below).** That entry names
the third new `notification_type` arm `waitlist-accepted`. The arm that shipped —
in `wire.ts`, the pgEnum, `pushPreferences` and the QA seed — is
**`waitlist-spot-open`**. The name here was never the real one; read every
`waitlist-accepted` below as `waitlist-spot-open`.

**Amendment 2026-07-29 (Notification sweep — Apple-rule routing + 3 new types,
wire 1.4.0 → 1.5.0).** Allison asked for the notification system to be judged
against "what would Apple do." The modal-first rework scoped in the prior
session was DROPPED — Apple takes you straight to the content; the notification
row already IS the summary, so an in-app modal restating it is a toll booth. The
governing rule, now the standard for any new type:

> **Tapping a notification opens the thing.** A sheet where the thing is
> naturally a sheet (invoice, booking); navigate where it's a screen. No
> interstitials.

Additive only (`CHANGELOG.md` [1.5.0]). One DDL change, applied via ALTER on
BOTH running DBs (dev :5432 + test :5433) and mirrored in `schema.sql` + the
hand-patched Drizzle `src/db/schema/schema.ts`:

- **`notification_type` gains three arms** (14 → 17): `invoice-overdue`,
  `card-expiring`, `waitlist-accepted`. The `conformance.ts` `Equal<>` pin
  against the wire union holds.
- **`invoice-overdue`** — the safety net beneath the auto-charge lane. Fires
  once per invoice (`invoice-overdue:<invoiceId>`) when an invoice is still open
  `INVOICE_OVERDUE_GRACE_DAYS` (3) past `due_at`. Two suppressions are
  load-bearing and deliberate: **card-only** (`payment_expected='card'` — an
  in-person invoice stays open until a human marks it paid and NO staff
  mark-paid flow exists, so every one would false-alarm about cash already
  handed over; widen when that verb ships) and **not already flagged** (no
  `payment-failed:<invoiceId>` in `scheduled_notifications` — a terminally
  parked invoice already produced an action-required notification naming it).
  What survives is the real gap: past due and nothing has told the owner.
  Scheduler phase 7; `enqueueInvoiceOverdueWarnings`.
- **`card-expiring`** — the DEFAULT live card only (a lapsing secondary card
  charges nothing, so warning about it is noise). Fires at most twice per card,
  on distinct dedupe keys `card-expiring:<pmId>:warn|lapsed`:
  `CARD_EXPIRY_WARNING_DAYS` (7) before expiry, then on the first tick at or
  after it. Expiry = start of the month AFTER `exp_month/exp_year`, evaluated in
  America/Chicago (matching the vaccine gate + alumni roll). Replacing the
  default soft-expires the old row, which drops it from the scan before the
  second fire. Scheduler phase 8; `enqueueCardExpiryWarnings`.
- **`waitlist-accepted`** — enum arm + QA row only; the waitlist feature is NOT
  built, so nothing emits it yet.
- Both new push-capable arms sit under `urgent-updates` in
  `pushPreferences.PUSH_TYPE_CATEGORY` (money is about to stop moving and only
  the owner can fix it).

Deep-link grammar (`deepLinkToPath`), both "point at the row, not the page":

- **New kind `payment-method`** → `/payment-methods?highlight=<paymentMethodId>`.
- **Changed emission, `credits`** → `/dog-profile/:dogId?highlight=credits` (was
  the bare `/dog-profile/:dogId`). `highlight=credits` is a SENTINEL, not an id —
  the credits card is a singular surface on that page. `enqueueCreditExpiryWarnings`
  now emits `kind: 'credits'`; through 1.4.0 it emitted `dog-profile`, which left
  the `credits` arm dead code. Pre-1.5.0 persisted paths still parse
  (backward-compat rule); three pinning tests were updated for the deliberate change.

QA reproducibility: `scripts/seed-notifications-qa.ts` (`npm run
db:dev:seed:notifs`) seeds ONE notification per `notification_type` with deep
links derived through `deepLinkToPath`, and **fails the run** if the live pgEnum
grows an arm it doesn't cover.

**Amendment 2026-07-27 (Notifications Phase 4c — pay-in-person + cancel
attribution, wire 1.2.0 → 1.3.0).** Allison's second sim-QA round (R1–R6);
additive only (`CHANGELOG.md` [1.3.0]). Three DDL adds, applied via ALTER on
BOTH running DBs (dev :5432 + test :5433) and mirrored in `schema.sql` + the
hand-patched Drizzle `src/db/schema/schema.ts`:

- **R5 — WHO/WHY on a cancelled booking.** `bookings.cancelled_by text CHECK
  ('owner'|'staff')` + `bookings.cancel_reason text` (both nullable; NULL on
  legacy/not-cancelled rows; distinct from the still-unused
  `cancellation_reason`). Stamped by `bookingsRepository.markCancelled` — owner
  self-cancel (`POST /bookings/:id/cancel`, group-class withdraw) → `'owner'`,
  staff cancel (`POST /staff/bookings/:id/cancel`) → `'staff'` + the optional
  reason. That staff route now accepts a body `{ reason?: string }` (trimmed,
  1–500 chars, strict; reason rides the idempotency request hash so a replay
  with a different reason 422s as a mismatch). Wire: `BookingWire.cancelled_by?
  ('owner'|'staff')` + `cancel_reason? (string)` — emitted only on a cancelled
  booking, omit-on-null like `cancelled_at`. Owner app renders "You cancelled
  this on …" / "The school cancelled this on …" + the reason line in the
  booking modal's cancelled banner.
- **R3 — cash/check ("in person") pay is real.** `invoices.payment_expected
  text NOT NULL DEFAULT 'card' CHECK ('card'|'in-person')`. New verb **`POST
  /invoices/:id/pay-in-person`** `[auth, owner]` — Idempotency-Key required,
  bodyless **204**; charges NOTHING. Flips `payment_expected → 'in-person'`
  (filtered on `status='open' AND payment_expected='card'`, so a repeat call
  under a new key — or a paid/void target — 409s; same-key replay returns the
  stored 204 via the peek-first pattern) and, in the same tx, enqueues a
  **`payment-due`** scheduled notification (dedupe `payment-due:<invoiceId>`,
  one per invoice) anchored **~1h before the linked booking's drop-off**
  (`dropoff_at`, falling back to `scheduled_at` for non-stay categories) or ~1h
  before the invoice's `due_at` when no booking is linked; a past anchor clamps
  to now. Deep-links `invoice`/`/account/invoices?invoiceId=:id`; tags the
  booking's lead dog (else the invoice's `dog_id`). `notification_type` pgEnum
  += `'payment-due'` (**14 arms**, `NotificationType` pinned in
  `conformance.ts`); push-capable under the `urgent-updates` category. Copy
  helpers (`formatDollars`/`purposeLabel`) extracted to
  `src/lib/invoiceReceiptCopy.ts`, shared with the `payment-succeeded` receipt.
  Known deferrals, documented in-code: the auto-charge worker is NOT yet
  stopped for in-person invoices (`next_attempt_at` untouched), and
  `LedgerEntryWire` does not yet carry `payment_expected` (the client's
  in-person state is optimistic until it lands on the wire).

**Amendment 2026-07-25 (Notifications Phase 3 — notification surface enters the
contract (wire 1.1.0) + D3 push-preference enforcement + producer path
derivation).** Companion to the Phase-1/Phase-2 amendments above and the first
`WIRE_CONTRACT_VERSION` bump of the notifications work — **1.0.0 → 1.1.0**
(additive; `CHANGELOG.md` [1.1.0]). Fulfills the Phase-2 promise that the
structured deep-link ref "migrates in Phase 3": the wire SHAPES move into
`src/contracts/wire.ts`, and every producer Phase 2 touched now DERIVES
`deep_link_path` instead of hand-writing it. The persisted `deep_link_path`
VALUES are byte-identical to Phase 2 — the existing tests pin them, and that
identity is the proof the derive is equivalence-preserving, not a behavior
change. The notification surface is no longer hand-mirrored per-repo: it is
contract-guarded and generated verbatim into both clients.

1. **Notification wire surface now lives in `wire.ts` (contract-guarded).** Nine
   additive additions, no removals or retypes:
   - `NotificationType` — 13-arm union mirroring the `notification_type` pgEnum
     (`src/db/schema/schema.ts`), pinned by `Expect<Equal<NotificationType,
DrizzleEnum<typeof notificationType>>>` in `conformance.ts` (following the
     existing enum-conformance rows) so the wire union and the DB enum can never
     drift.
   - `NotificationWire` `{ id, type, title, body, received_at, is_read,
deep_link_path?, dog_ids?, sender_staff_id? }` — **moved** from
     `src/lib/notificationWire.ts`, which now RE-EXPORTS it (plus
     `NotificationType` + `NotificationDeepLinkKind`) so every
     `../lib/notificationWire.js` importer is untouched; that module keeps only
     its backend-only pieces (`NotificationRowForWire` projection +
     `toNotificationWire` shaper). Its Phase-2 local `NotificationDeepLinkKind`
     pin (the "migrates in Phase 3" comment) is deleted — now fulfilled.
   - `NotificationListResponse` `{ items, next_cursor? }` + `UnreadCountResponse`
     `{ unread_count }` — **moved** from the inline shapes in
     `src/routes/notifications.ts` (the Day-7b cursor envelope, now typed by the
     contract); the route consumes the contract envelopes instead of its locals.
   - `NotificationPushData` `{ type, deep_link_path?, notification_id }` — pins
     the snake_case Expo push `data` keys IN the contract, next to the wire the FE
     reads on tap, so the D2 push/wire key mismatch (`deep_link_path` sent vs
     `deepLinkPath` read) can never recur.
   - `NotificationDeepLinkKind` (9-arm union) + `NOTIFICATION_DEEP_LINK_KINDS`
     readonly value tuple, `NotificationDeepLink` `{ kind, id, params? }`, and the
     pure helper `deepLinkToPath(link)`.
   - The Phase-2 `notifications` / `scheduled_notifications` `deep_link_kind` /
     `deep_link_id` columns STAY server-internal — they are NOT emitted on
     `NotificationWire`. The wire still carries only the derived `deep_link_path`;
     the structured (kind, id) pair is the producer's INPUT to `deepLinkToPath`,
     not an FE-visible field. (This is the correction to the Phase-2 forward
     reference above, which had said Phase 3 would "emit the structured ref": it
     doesn't — it contracts the shapes and derives the path.)

2. **`deepLinkToPath` is the single path grammar (decision 8).** Every emit site
   Phase 2 touched now computes `deep_link_path = deepLinkToPath({ kind, id,
params? })` from the contract instead of hand-writing a string. The grammar,
   in one place, correct-by-construction over the whole 9-arm kind vocabulary:
   `booking` → `/bookings/:id`; `report` →
   `/report-card/:params.dogId?reportId=:id` (**throws** `Error` when
   `params.dogId` is missing/empty — fails loud at emit time, never ships a
   dead-end path); `thread` → `/chat/:id`; `invoice` → `/account/invoices`;
   `membership` → `/account/memberships`; `dog-profile` → `/dog-profile/:id`;
   `dog-manage` → `/dog-manage/:id`; `credits` → `/dog-profile/:id` (alias of
   `dog-profile`, decision 4); `announcement` → `/announcement/:id`. `credits` +
   `announcement` stay reserved (no producer today). The Phase-2 canonical (type,
   kind, id, path) table above is unchanged — this amendment moves WHERE the path
   is computed, not WHAT it resolves to.

3. **D3 — push-preference enforcement (`src/lib/pushPreferences.ts:shouldSkipPush`,
   consulted in `src/workers/scheduler.ts:deliverOne`).** The feed INSERT ALWAYS
   happens — the DB is the source of truth, and `deliverOne` writes the
   `notifications` row before it looks at any preference. The PUSH is then skipped
   (zero Expo messages, feed entry intact) when EITHER:
   - `owners.push_notifications_enabled = false` — the master switch mutes every
     push; OR
   - `push_notification_categories[category] === false` for this notification's
     category.
     MISSING key = enabled: the `push_notification_categories` jsonb defaults to
     `'{}'`, so ONLY an explicit boolean `false` opts out (a missing key, a
     non-boolean, or `true` all fall through to "send"). Only six scheduled types
     ever reach the push channel today, so the type→category map is written TOTAL
     over exactly those six (`Record<PushCapableType, PushCategoryKey>`):

   | notification type | push category |
   | --- | --- |
   | booking-reminder | booking-reminders |
   | boarding-profile-check | booking-reminders |
   | alumni-attendance | booking-reminders |
   | payment-failed | urgent-updates |
   | credits-expiring | urgent-updates |
   | spay-neuter-reminder | urgent-updates |

   The two category keys (`booking-reminders`, `urgent-updates`) are the mobile
   `NotificationCategoryKey` values (`mobile/src/types/user.ts`, the account-screen
   `NotificationCategoryPanel` toggles). The map is backend-local (NOT in
   `wire.ts`) — it is an enforcement detail, not a wire shape. Every other
   `NotificationType` arm is feed-only (or never enqueued to
   `scheduled_notifications`), so no per-category toggle governs it.

**Amendment 2026-05-22 (Day 9d — VaccineWire grows `id` + `requirement_key?`).**
The §B Dog `vaccines:[{name,expires_at}]` sub-shape was forced open by
Day-9d's `PATCH /dogs/:id/vaccines/:vid` and `DELETE
/dogs/:id/vaccines/:vid` — the URL needs the vaccine row id, which the
wire hadn't carried. Additive amendment so the FE (Day-18 swap) ignores
the new keys until it consumes them; no breaking change.

- **`id: string`** — required, always emitted. The `dog_vaccines.id` PK.
  Matches the existing MedicationWire convention (medications already
  carry `id`).
- **`requirement_key?: string`** — optional, omitted when null. The
  `dog_vaccines.requirement_key` FK to `required_vaccines.key` (text).
  Surfaces an existing DB column that wasn't on the wire; lets the FE
  link a vaccine row to its gating-catalog entry without re-doing the
  name-match (Day-10 booking-gate UX benefits; today display-only).
  POST/PATCH bodies accept the same field — round-trip consistent.
  New §B VaccineWire: `{ id, name, expires_at, requirement_key? }`.
  Server normalizes empty-string `requirement_key` to `null` (omit-on-null
  convention). FK validation: PATCH/POST reject 422 `invalid_payload` if
  `requirement_key` references a non-live `required_vaccines` row.

Day-12+ may extend the same cursor shape to other DESC-by-timestamp lists
(messages, charges); reuse when the keyset is `(timestamptz, id)`.

**Amendment 2026-05-22 (Day 10 — POST /bookings body + typed gate errors +
cancel-deadline policy + DST fix + pattern-wipe seam).** Day-10 opens the
booking-write surface (day-school / day-care, credit-debited, multi-date).
Six pieces ship together; all are additive or doc-only (no R1-R8 change).

1. **POST /bookings body — pinned from §C's `dates[]` placeholder.**
   `{ category: 'day-school'|'day-care', lead_dog_id, additional_dog_ids?,
dates: 'YYYY-MM-DD'[], location: 'fayetteville'|'bentonville', notes?, payment }`,
   `payment` required since wire 4.0.0 (the amendment at the head of these).
   Returns 201 + `PostBookingsResponse {order, sessions}` (wire 4.0.0-lg3.2:
   one order per Confirm, credits-only included; `sessions` one per date, ASC).
   No arrival time is asked (wire 4.0.0-lg3.1): each session starts at the campus's
   `day.dropoff_open_time`. Limits: `dates.length ∈ [1, 30]`, all distinct,
   all today-or-future in America/Chicago, none past the booking horizon
   (`day.booking_horizon_months` calendar months, 422
   `beyond_booking_horizon`). At most `day.max_dogs_per_booking_count` dogs
   per booking. Idempotency-Key required (per the GLOBAL IDEMPOTENCY rule). A
   refusal that reads a clock or a setting runs after the idempotency claim, so
   a replay gets its stored 201. Other service
   categories use different endpoints — group-class via POST /enrollments
   (Day 11), B&T/boarding/private-lesson/evaluation via the
   pending-request flow (Day 12).

2. **§B Booking wire — unchanged.** The read side reads back the §B shape
   verbatim; no fields added or removed by Day-10.

3. **Error envelope grows an optional typed `details` payload.**
   `{ error: { code, message, details?: { kind, ... } } }`. The
   `details.kind` discriminator equals the error `code` for the typed
   gate errors; absent on every pre-Day-10 error path (existing routes
   unchanged on the wire). FE branches on `code` for recovery copy +
   on `details.{missing,gaps,...}` for deep-link recovery. Day 11+
   extends the union — cohort-full, request-already-converted,
   cancel-forfeited each add a `kind` arm.

4. **New `ApiErrorCode` values (all 422, all carry typed `details`):**
   - `payment_required` — owner has no live `payment_methods` row.
     `details: { kind: 'payment_required' }`.
   - `vaccine_missing` — at least one booking_dog lacks a current
     required vaccine for the category. `details: { kind, missing:
{ dog_id, requirement_key, label }[] }`.
   - `agreement_unsigned` — owner has not signed every required
     agreement at the current version for the category. `details: { kind,
missing: { document_key, label }[] }`.
   - `insufficient_credits` — at least one (dog, mode) would go
     negative. `details: { kind, gaps: { dog_id, mode, balance,
required }[] }`.
   - `insufficient_capacity` — `(location, date)` day-program capacity,
     one cap across day school and daycare, is exhausted for the
     requested count. `details: { kind, location, date,
  openings_remaining, requested }`.
     Gates fire in priority order (payment → vaccine → agreement); first
     failure aborts with full WITHIN-gate detail. Multi-gate consolidation
     (one error carrying multiple `kind` arms) is a deferred refinement;
     the single-gate-at-a-time shape ships today.

5. **`bookings.cancel_deadline_at` set at creation, per-category rule in
   `src/lib/cancelWindow.ts`.** §I lock honored ("cancel_deadline_at
   is set at creation"). Per-category hours-before-scheduled-at:
   - day-school / day-care / private-lesson / evaluation → 24h
   - group-class → 48h (cohort capacity reserved)
   - boarding → 72h (multi-night)
   - board-and-train → 168h / 7 days (multi-week)
     Math is pure UTC offset (`scheduledAt - hours * 3_600_000`); no
     wall-clock subtraction, so DST never silently shifts a "24h" promise
     to 23h or 25h. Numbers are TUNABLE — Shanthi to confirm pre-launch.
     Day-13's cancel route reads this same module; Day-13 may add a
     per-cohort override path (analogous to day_capacity overrides over
     the default rule).
   *Superseded at 6.0.0-lg5.2 (P21; M5.08): no route stamps
   `cancel_deadline_at`; `src/lib/cancelWindow.ts`, its constants and
   `cancel_window_settings` are deleted. §T.*

6. **`scheduled_at` composition for day programs lives in
   `src/lib/bookingSchedule.ts`** — the campus's `day.dropoff_open_time` on
   the date, through `chicagoWallTimeToUtc`, so the create-side date math
   matches the read-side bucket math (`lib/bookingBucket.sessionEndTime`)
   exactly. `scheduled_at` for day-school / day-care is when the campus opens,
   never an owner's arrival time (§B Booking Δ 2026-11-04).

**DST fix in `chicagoWallTimeToUtc` (latent Day-3b bug, surfaced by
Day-10's drop-off window).** The prior two-probe Math.max heuristic
returned the WRONG UTC for spring-forward day wall times in the
post-jump-but-pre-naive-UTC-catch-up window (~03:00-07:59 wall), which
holds the seeded day start, 07:30.
Replaced with fixed-point iteration on the offset Chicago has at the
candidate UTC; converges in 1-2 iterations on every normal day,
oscillates on the spring-forward gap (resolved by Math.max as a
fallback, preserving IANA fold=0 "skip the gap forward"). All prior
DST tests pass unchanged; a new regression-lock test exercises every
wall hour in the bad window. Wire shape: none — pure backend
correctness fix.

**Cache-invalidation seam grew `patternsToInvalidate?`.** `withMutation`
already supported `keysToInvalidate?` (exact-key wipes); Day-10 needs
`avail:{location}:*` pattern wipes per the §3 cache map. Added
`patternsToInvalidate?: (body: T) => string[] | Promise<string[]>`
alongside `keysToInvalidate`. Same post-commit, non-replay-only,
swallow-and-log lifecycle; calls `lib/cache.invalidatePattern` (SCAN +
batched UNLINK). The §3 mirror in `lib/cache.ts` is the
documentation-as-contract for which pattern wipes on which mutation —
Day-12 mutations touching soft-expire entities use this seam.

**Amendment 2026-06-20 (staff per-location service-rate editor — LANDED;
hardened to append-only / void / no-trap).** The write side of the price
catalog. Owner-facing pricing stays read-only at `GET /rates`; staff manage it.
Real NWA per-location PAYG pricing is TBD + differs by location. `service_rates`
gained `created_by_staff_id`, `voided_at`, `voided_by_staff_id` (additive);
values (`amount_cents`/`unit`/`note`) are **never UPDATEd** after insert — only
`effective_to` (window mgmt) + the void columns change. It's already in the
`audit_log` trigger list, so every close/void is captured with the staff actor.

1. **`GET /staff/rates` `[staff]`** → `StaffRateWire[]` — non-voided rows active
   or scheduled at today (expired + voided excluded), ordered category → location
   (nulls last) → effective_from. `StaffRateWire = { id, category, location:
   LocationKey|null, amount_cents, unit, effective_from, effective_to:
   string|null, note: string|null, created_by_staff_id: string|null }` — unlike
   the owner `RateWire` it carries `id` + `effective_to` + `created_by` and always
   emits `note`/`location`. Owner → 403.

2. **`GET /staff/rates/history?category=&location=` `[staff]`** →
   `StaffRateHistoryWire[]` — the full change log for one track (every row incl.
   expired + voided), newest first (by `created_at`). Adds `created_at`,
   `voided_at`, `voided_by_staff_id` to `StaffRateWire`. The append-only rows ARE
   the history; `audit_log` additionally holds the before-state + actor of each
   close/void.

3. **`POST /staff/rates` `[staff]` `[idempotent]`** → 200 `StaffRateWire`. Body
   `{ category, location, amount_cents, unit, effective_from?, note? }`.
   **Effective-dated supersede, append-only:**
   - row starting ON `effective_from` (same-day) → **void it** + INSERT the
     replacement (never an in-place overwrite).
   - else the predecessor spanning `effective_from` → close it (`effective_to =
     effective_from`); the new row ends at the soonest scheduled successor (or
     stays open) — a scheduled future rate is **slotted in before**, NEVER
     blocked (no 409 conflict path exists).
   Validation: `amount_cents ∈ [1, 1_000_000]`; `effective_from` defaults to today
   (Chicago), must be **≥ today** (else 422); **day-school / day-care must be
   `unit: 'per-day'`** (else 422). `created_by_staff_id` stamped.

4. **`POST /staff/rates/:id/void` `[staff]` `[idempotent]`** → 200 `StaffRateWire`
   (the voided row). Soft-voids the entry + **reopens its predecessor** (the row
   that ended at this row's `effective_from` → its `effective_to` extends to this
   row's) so cancelling a scheduled change leaves no pricing gap. Voiding the
   only/first row leaves the track unset (legit "no rate"). 404 unknown/
   already-voided; owner → 403.

**No-trap guarantee:** every row (current or scheduled) is voidable; voiding
reopens the predecessor; setting a rate never conflicts. Any state is reachable
and recoverable. **One exception since wire 4.0.0 (PAY-U41, PAY-74):** a row that
began before today in America/Chicago, with a predecessor, is 409 `conflict`,
because reopening would hand past dates back to the old price. All writes run
under `withServiceRateLock` (per-track advisory lock). The PAYG charger's
`unit ≠ 'per-day'` refusal left with the charger at wire 4.0.0. Code: `serviceRatesRepository` (supersedeRate/voidRate/findHistoryForTrack/
findTrackById), `routes/staffRates.ts`, `routes/bookings.ts`; tests
`staff-rates.test.ts`. **Still deferred:** the portal real Supabase auth (the
portal milestone — until then the editor rides the API dev-bypass).

**Amendment 2026-06-19 (PAYG for day-school / day-care — mobile signal +
backend branch LANDED). SUPERSEDED at wire 4.0.0: this writer, its route fields and
`resolvePaygPlan` are gone and `booking-payg.test.ts` is deleted. The reader of an old
row stays until P17: `invoicesRepository.findOpenForBooking` and the cancel's void.
Kept as the record.** Day programs can be paid pay-as-you-go instead of
from a credit balance — the over-credits sheet already offers it. The FE wire
signal shipped first; **the backend PAYG branch then landed** (POST /bookings
schedules a `'payg'` invoice instead of debiting; cancel voids it within the
window). A real-mode PAYG booking now books + schedules the auto-charge; before
the branch it 422'd `insufficient_credits`.

1. **POST /bookings body grows two optional fields (additive, backward-
   compatible).** `payment?: 'credits'|'payg'` (omitted = `'credits'`) and
   `payment_method_id?` (required when `payment: 'payg'` — the card to
   auto-charge). Per request = per (lead_dog, mode, location) group, so one
   submit can mix a credits group and a PAYG group.

2. **Backend behavior when `payment: 'payg'` (LANDED 2026-06-19).** SKIPs the
   Day-10 credit pre-check + the `credit_ledger` `booking-debit` for that group;
   inserts the booking as usual; instead schedules a PAYG auto-charge — reuses
   `charge_purpose='payg'` + `invoices` / the auto-charge worker (Day-14/16),
   due 1h before `scheduled_at` (drop-off), card = `payment_method_id`. **Amount
   per booking date = the active day-program `service_rates` row's `amount_cents`
   × the roster size** (lead + additional dogs) — one combined charge per date
   (one statement line, one Stripe fee), mirroring the credits path's
   one-debit-per-dog total. day-school / day-care are seeded `per-day` (not
   `per-session`). The rate is **locked at booking time** (resolved once against
   today's Chicago date), so a later catalog change never re-prices an existing
   booking — same "pay today's price" semantics as credits. 404 `not_found` if
   no active rate for (category, location). The card is validated owned + live
   in-tx (404 collapse). Cancel-within-window VOIDs the open invoice (worker
   skips voided rows); past-window forfeits (it charges per policy). The
   cancel-void is safe by construction: `cancel_window_settings.hours_before > 0`
   (DB CHECK, integer ⇒ ≥ 1h) guarantees the free-cancel deadline ≤ the due time.
   Idempotency-keyed; the invoice schedule rolls back with the booking on any
   in-txn failure, and a replay returns the stored 201 without re-scheduling.
   `insufficient_credits` MUST NOT fire for a PAYG group (a `'credits'` group is
   byte-unchanged: pre-check + debit + 422 when short). **Owner push on the
   auto-charge succeeding / declining is deferred to credit-expiry Phase 3** (the
   auto-charge worker is shared across PAYG / B&T / group-class invoices, so that
   notification is designed there across all purposes, not PAYG-only).
   Code: `routes/bookings.ts` (`resolvePaygPlan`), `cancelBookingService.ts`,
   `invoicesRepository.findOpenForBooking`; tests `booking-payg.test.ts`.

3. **Mobile side (landed 2026-06-19).** `BookSessionsInput` +
   `BookSessionsBody` carry `payment` / `payment_method_id`; `useBookingFlow`
   tracks PAYG selections per (dog, location, mode) from the over-credits
   sheet and tags those requests; the mock books a PAYG group without
   debiting. Inert until the backend branch lands.

**Amendment 2026-05-23 (Day 11 — POST /enrollments + cohort capacity +
R7 in-txn + two new typed gate errors).** Day-11 opens the cohort-
enrollment write surface. The wire shape was _already_ described in §C
(line 495) and §C.1 Model 2 (line 552-560); this amendment pins the
body shape, adds the two new typed error arms to the Day-10
discriminated union, and locks one composition decision.

1. **POST /enrollments body — pinned from §C's high-level prose.**
   `{ cohort_id: uuid, dog_ids: uuid[] }`. Returns 201 + `BookingWire[]`
   length = `|dog_ids| × cohort.weeks` (one booking per dog per week),
   ASC by `scheduled_at` primary + `dog_id` secondary (deterministic
   across runs). `dog_ids` ∈ [1, 5], all distinct, all owner-owned
   (404 if not). Idempotency-Key required. **No `lead_dog_id` /
   `additional_dog_ids[]` split** — group-class enrollments produce
   N×W single-dog bookings (each dog becomes a lead in its own
   per-week bookings), not one multi-dog booking. This is structurally
   different from POST /bookings (Day 10) and matches §C.1 Model 2
   "Never POST /bookings".

2. **`bookings` columns stamped at enrollment.** Per row:
   `category = 'group-class'`, `status = 'upcoming'`,
   `cohort_id = $cohort_id`, `lead_dog_id = $dog`, `location =
cohort.location`, `cancel_deadline_at = scheduled_at − 48h` (*NULL since
   6.0.0-lg5.2, P21: both enrolment sites stamp none; §T*),
   `notes = NULL`, `session_report_id = NULL`. The shared per-(cohort,
   dog) report does not exist at enrollment time; Day-19 staff "author
   report" verb creates the report row and back-links every weekly
   booking for the (cohort, dog) via `bookings.session_report_id`.

3. **Two new `ApiErrorCode` values (422, typed `details`).**
   - `cohort_full` — `cohort.filled + |dog_ids| > cohort.capacity`
     against the LOCKED cohort row. `details: { kind: 'cohort_full',
cohort_id, capacity, filled, requested }`.
   - `eligibility_missing` — at least one dog lacks any of the
     cohort's class's OR-prereqs (R7). `details: { kind:
  'eligibility_missing', gaps: { dog_id, missing_alternatives:
  GroupClassKey[] }[] }`.
     Both extend the Day-10 discriminated union by adding `kind` arms
     without changing existing arms (Day-10's amendment §3 explicitly
     reserved the union for this growth).

4. **Soft-expired cohort surfaces as 404 not_found** (no new code).
   The `lockCohort` primitive intentionally doesn't filter
   `live(cohorts)`; the route checks `expiredAt !== null` on the
   locked row and returns 404 (the cohort "doesn't exist" for
   enrollment purposes). Same response as an id that never existed;
   ids don't enumerate across soft-expire boundaries.

5. **Weekly cadence preserves Chicago wall time across DST.** New
   helper `src/lib/cohortSchedule.ts:computeCohortSessionDates`
   reads the cohort's `start_date` as Chicago wall parts (via new
   `chicagoWallPartsAt` paired with the Day-10 DST-fixed
   `chicagoWallTimeToUtc`), advances the calendar date by `k × 7`
   days, and recomposes. A cohort that meets "Tuesday at 6 PM" stays
   at 6 PM Chicago after spring-forward / fall-back. Pure UTC +
   `7×24h` would silently shift the wall clock by an hour twice a
   year. Wire shape unchanged — DST math is backend-internal.

6. **NO credit_ledger debit on enrollment.** Group-class is paid
   per-purchase (Day 14 Stripe charge), NOT per-credit;
   `credit_ledger.mode` enum is ('school', 'daycare') only.
   `bookings_payment_guarantee` trigger still fires (must have a live
   `payment_methods` row); the route pre-checks this above the
   trigger floor for the typical case.

**Amendment 2026-06-09 (group-class enrollment payments + per-dog withdraw).**
Day-11 left group-class enrollment free at the DB level (item 6 above:
"paid per-purchase later" stub). This wires the money model, per (cohort,
dog) so a single dog can be pulled + refunded independently.

1. **POST /enrollments body += payment.** Now `{ cohort_id, dog_ids,
payment_method_id: uuid, pay_later?: boolean }` (default pay-now). Amount
   is server-authoritative (`group_classes.price_per_dog_cents` per dog), never
   client-passed. **Pay-now:** one Stripe PaymentIntent confirmed per dog
   BEFORE the enroll txn (a declined card blocks enrollment), then a succeeded
   `charges` row per dog (`purpose='group-class'`, `cohort_id`+`dog_id`). **Pay-
   later:** a card-backed open `invoices` row per dog, `due_at = cohort_start −
24h` — the existing invoice auto-charge worker bills it then. Multi-dog
   pay-now = one PI per dog (per-dog refunds). Wire RESPONSE unchanged (still
   `BookingWire[]`).
2. **NEW `POST /enrollments/:cohortId/withdraw` `[auth, $]` — body
   `{ dog_id }`.** Returns 200 `{ withdrawn: true, refunded_cents: integer }`.
   Under the cohort lock: 409 `conflict` if the dog isn't enrolled or the first
   session has already started (self-serve withdraw closes at class start;
   staff can still cancel via the portal). Otherwise soft-cancels that dog's
   weekly bookings, decrements `cohorts.filled`, and settles money — VOIDs an
   unpaid pay-later invoice (`refunded_cents=0`, never charged) or REFUNDs a
   succeeded charge (`refunds` row at 'pending' + post-commit Stripe refund,
   mirroring the booking-cancel money-back branch).
   **AMENDED 2026-08-21 (wire 1.12.0) — see the withdraw-settlement amendment
   below.** The two-arm settlement described here (void OR refund) was written
   for automatic capture and is no longer the whole table: under manual capture
   a `'requires_payment'` group-class charge is a LIVE AUTHORIZATION, and the
   response now names which of five things happened to the money.
3. **NEW `GET /enrollments` `[auth]`** → `Enrollment[]` (§B), the owner's
   current per-(cohort, dog) enrollments for the mobile "Currently enrolled"
   section. Owner-only.
4. **§A schema (additive).** `charges` += `cohort_id`/`dog_id` (nullable; set
   for a group-class enrollment charge) and `invoices` += `dog_id` (the pay-
   later twin; `cohort_id` already existed). The invoice→charge settlement
   (worker + manual pay) propagates both onto the charge so a withdraw after
   the auto-charge fires still finds + refunds the dog's payment. `credit_ledger`
   is untouched — group-class is money-paid, not credit-paid (item 6 holds).

**Amendment 2026-06-09 (group-class resources, completion-gated).** The
dog-profile Group page's "Resources" section moves from hardcoded link cards
to data. **NEW `class_resources`** table (§A, additive): per-class link cards
(`class_key` FK → `group_classes`, `title`, `subtitle?`, `deep_link_path`,
`position`, soft-expire), mirroring `class_prereq_options`. **The gate is
completion**, not a stored flag: a resource is shown only once the dog has a
live `dog_completed_classes` row for that `class_key` — the same R7 completion
source that gates prerequisites. No schema change to `dog_completed_classes`;
it already IS the gate. Read shape (when the endpoint lands): resources for a
dog = live `class_resources` WHERE `class_key` ∈ that dog's completed classes,
ordered by `(class_key, position)`. Gating granularity is **per-dog** (the
section lives on a per-dog page); an owner-level "any of my dogs completed it"
read would be a query change only, not a schema change. Endpoint + mobile
wiring are a follow-up — this amendment lands the table only.

**Amendment 2026-06-10 (boarding access — staff-granted, per dog).** Boarding
isn't offered to everyone. **NEW `dogs.boarding_enabled boolean NOT NULL DEFAULT
false`** (§A, additive). Surfaced on `DogWire.boarding_enabled` so owner-facing
clients hide boarding (the dog-profile boarding tile + the boarding booking-flow
dog picker) for dogs where it's false. It is **NOT** a server booking-gate
trigger like `evaluation_status` (no DB CHECK/trigger) and is **NOT** owner-
settable — deliberately absent from the owner `PATCH /dogs/:id` so owners can't
self-grant. Staff control it; the staff write path (a `[staff]` route) + the
staff-portal toggle are the paired follow-up. Default false = hidden until
granted; seed grants Waffles only.

**Amendment 2026-06-09 (private-lesson billing — charge AFTER, never before).**
Locked invariant, no code today: a private lesson is **never charged at
booking or staff-approval time** — the owner's card is charged only **after the
lesson happens**. There is no upfront private-lesson charge in the system now
(booking is request → staff-approve, no `charges` row; `charge_purpose` has no
`private-lesson` value, and private-lesson is not credit-backed — see
`lib/bookingMode.ts`), so this locks the rule before any billing path is built,
not a behavior change. When private-lesson billing IS implemented, the charge
must fire on a post-completion trigger (staff marks the lesson done → charge),
mirroring the "settle on completion" shape — not at intake. Cancelling an
upcoming lesson therefore never needs a refund (nothing was charged).

**Amendment 2026-05-23 (Day 12b — evaluation gate, 4th booking gate).**
Rachel (NWA Fayetteville staff) confirmed: board-and-train and boarding
also require an in-school evaluation before booking. The existing FE
prototype gates day-school/day-care at the picker via
`dog.evaluation_status` (`booking-flow/day-school.tsx` opens
`<EvaluationGateModal>` with the "Book free evaluation" CTA when a not-
passed dog is selected); B&T + boarding had no such gate. This
amendment promotes evaluation to a server-enforced 4th BOOKING GATE
alongside payment/vaccine/agreement (§H pattern), widens it to all four
gated categories (day-school, day-care, board-and-train, boarding), and
adds a typed error code. Register R1-R8 unchanged — integrity hardening,
not a contract-shape decision; freeze still holds.

1. **Gated categories.** `day-school`, `day-care`, `board-and-train`,
   `boarding`. The `evaluation` category itself bypasses the gate
   (chicken-and-egg — the booking that PASSES the eval can't require
   the eval to exist first). `group-class` and `private-lesson` do NOT
   gate (group classes have their own prereq system via R7;
   private-lesson is staff-curated).

2. **Schema floor (Day 12b — new trigger).** New BEFORE-INSERT trigger
   `bookings_eval_gate_check` on `bookings` (mirrors the
   payment/vaccine/agreement triggers' shape — `check_violation` raise
   with structured ERRCODE the API maps to a typed 422). Rejects when
   `category ∈ ('day-school','day-care','board-and-train','boarding')`
   AND the lead dog OR any `booking_dogs` dog has
   `dogs.evaluation_status <> 'passed'`. **Staff-owned dogs exempt**
   (uniform exemption — same ruling logged in §H for the other three
   gates; staff self-manage their own dogs' eval out of band). API
   pre-checks above the floor for the friendly typed error.

3. **New `ApiErrorCode` (422, joins the §A.5 Day-10 union):**
   `evaluation_required`. `details: { kind: 'evaluation_required',
missing: { dog_id, evaluation_status: 'not-evaluated' | 'pending'
| 'failed' }[] }`. The FE branches on `kind` to render the
   "Free evaluation needed" / "Evaluation in progress" / "Evaluation
   needs to be repeated" copy variants (the existing modal already
   distinguishes `'pending'` from `'not-evaluated'`; `'failed'` is a
   new copy variant — staff-mediated retry path).

4. **Gate priority order (updated):** payment → **evaluation** →
   vaccine → agreement. Evaluation is the dog-readiness floor before
   health/legal which assume the dog is approved to attend. Pre-Day-12b
   `details.kind` discriminator union is `payment_required |
vaccine_missing | agreement_unsigned | insufficient_credits |
insufficient_capacity`; Day-12b adds `evaluation_required` to the
   union (additive; existing routes unchanged on the wire).

5. **API surface (Day 12).** `POST /requests` for `board-and-train`
   and `boarding` pre-checks the lead dog's `evaluation_status` and
   returns `evaluation_required` at the request boundary — owners
   can't submit a B&T/boarding request for an un-evaluated dog (saves
   staff a round-trip; the staff portal's approve verb would have to
   bounce it back otherwise). `POST /bookings` (Day School/Care, Day 10) gains the same pre-check; the existing FE picker gate becomes
   the cosmetic layer above the typed-error fallback. The booking
   trigger remains the unbypassable floor in case any future endpoint
   forgets to pre-check.

6. **FE impact (scheduled Day 12b for prototype mock-wire; Day 18 for
   real API).** Two FE changes the next prototype-touching day owns:
   (a) **dog-profile program tile gate** — tapping a school /
   boardtrain / boarding tile on `app/dog-profile/[dogId]/index.tsx`
   when the dog's `evaluationStatus !== 'passed'` opens
   `<EvaluationGateModal>` (extracted from `booking-flow/day-school.tsx`
   for reuse) BEFORE navigation. Primary CTA `Book free evaluation` →
   `router.push('/booking-flow/evaluation?dogId=${dogId}')` (the same
   route already wired from the day-school picker and the home-page
   "needs eval" reminder); secondary `Maybe later` dismisses without
   navigating into the locked program. (b) **booking-flow picker
   parity** — `booking-flow/boardtrain.tsx` and
   `booking-flow/boarding.tsx` adopt the same `<DogSelectorRow>`
   `isLocked = dog.evaluationStatus !== 'passed'` treatment that
   day-school already uses, and the same modal opens on a locked tap.
   Component extraction: lift the inline `<EvaluationGateModal>` from
   `booking-flow/day-school.tsx` (lines ~270-355) into
   `mobile/src/components/EvaluationGateModal.tsx` per the rule-of-two
   (was 1 site, becomes 4: day-school picker, boardtrain picker,
   boarding picker, dog-profile program tile).

**Amendment 2026-05-24 (Day 12 — POST/PATCH/cancel /requests + approve/deny
portal verbs + rule-of-three extractions).** Day-12 opens the
request-and-approval surface (Model 3 in §C.1) — 5 endpoints, no new wire
shapes added (the §B `PendingRequest` shape was already pinned at Day 6a).
Register R1–R8 unchanged; freeze still holds.

1. **POST /requests body — pinned per-category.**
   `{ category: 'private-lesson' | 'board-and-train' | 'boarding', lead_dog_id,
additional_dog_ids?, preferred_dates: ISO[1..3], notes?:{per_dog?,joint?},
focus?:{staff_preference?,descriptor_keys?}, length_weeks? }`. Returns 201 +
   `PendingRequestWire`. Per-category invariants enforced server-side:
   - **board-and-train:** `additional_dog_ids` MUST be omitted (single-dog
     only per §C.1 Model 3); `length_weeks` REQUIRED.
   - **private-lesson + boarding:** `length_weeks` MUST be omitted (B&T-only
     field per §B).
   - All categories: dogs distinct (lead not in additionals); preferred_dates
     1-3 distinct ISO timestamps, future, none past the booking horizon (422
     `beyond_booking_horizon`, the POST /bookings rule). The service must be
     offered at the family's home campus (422 `service_not_offered`).
     Idempotency-Key required. Empty-string scalars normalize to null at the
     trust boundary (omit-on-null wire round-trip).

2. **PATCH /requests/:id body — pinned partial-update shape.**
   `{ preferred_dates?, notes? | null, focus? | null, length_weeks? | null }`.
   Identity fields (category / lead_dog_id / additional_dog_ids) — 422
   `invalid_payload` if present (owner re-submits a new request if identity
   changes). `null` on a scalar means CLEAR; `undefined` means LEAVE
   UNCHANGED. State-machine guard: only `status='submitted'` is editable;
   converted/cancelled → 409 `conflict`. Preferred-dates replacement uses
   UPSERT-by-ordinal + leftover soft-expire (the schema's `(request_id,
ordinal)` PK is NOT partial-on-expired — surfaced + worked around at
   Day-12; a future hardening pass may amend the PK).

3. **POST /requests/:id/cancel — owner self-withdrawal.** Empty body.
   `status` → `'cancelled'`, `approved_by_staff_id` stays NULL (the actor
   discriminator distinguishing owner self-cancel from staff deny). Allowed
   from `'submitted'` AND `'approved-awaiting-payment'` (B&T pre-payment
   change of mind); `'converted'`/`'cancelled'` → 409 `conflict`.

4. **POST /staff/requests/:id/approve body — pinned per-category.**
   `{ scheduled_at?: ISO, pickup_at?: ISO, location?: location_key, notes? }`.
   Per-category requirements (validated against the LOCKED request row's
   category, not the body — body shape isn't known until the lock acquires):
   - **board-and-train:** body MAY be empty. NO booking inserted; status →
     `'approved-awaiting-payment'`; approved_at + approved_by_staff_id
     stamped. The Day-14 confirm-payment verb will create the booking + flip
     to `'converted'`.
   - **private-lesson:** `scheduled_at` + `location` REQUIRED. Status →
     `'converted'`; gate pre-check fires (payment → vaccine → agreement),
     booking inserted, `converted_booking_id` stamped, `'booking-confirmed'`
     notification enqueued with `deep_link_path: '/bookings/:id'`.
   - **boarding:** same as PL plus `pickup_at` REQUIRED (must be strictly
     after `scheduled_at`); post-insert UPDATE sets the booking's
     `dropoff_at` + `pickup_at` (schema CHECK constrains those columns to
     stay categories only).
     Returns 200 + the UPDATED `PendingRequestWire` (NOT the BookingWire — the
     created booking is a side effect; FE follows `converted_booking_id` if
     needed). Idempotency replay returns the same body byte-identically + does
     not double-insert. Concurrent approves on the same request serialize on
     the `pending_requests` row lock → exactly one 200, the rest 409 `conflict`.

5. **POST /staff/requests/:id/deny — staff portal denial.** Empty body
   (reason field reserved for future use). Status → `'cancelled'` with
   `approved_by_staff_id` stamped (the discriminator vs owner self-cancel).
   **Documented schema gap:** the `request_status` enum has no `'denied'`
   state; Day-12 maps to `'cancelled'` + actor-id rather than open the
   freeze. A future §A amendment OR Day-19 staff-portal pickup may add
   `'denied'` to the enum; FE branches on `approved_by_staff_id IS NOT NULL`
   to render "Denied by [staff]" vs "Cancelled by you" copy in the meantime.

6. **Rule-of-three extractions (Day-10 + Day-11 + Day-12 all reuse).** Two
   new pure helpers landed:
   - `src/lib/insertBookingWithGateMapping.ts` — the try/catch wrapper
     mapping trigger `check_violation` to typed `ApiError`. `routes/bookings.ts`
     - `routes/enrollments.ts` retrofitted to use it; `routes/staffRequests.ts`
       consumes it for PL/boarding approves.
   - `src/lib/bookingGatePreCheck.ts` — the `payment → vaccine
  (per-dog accumulate) → agreement` sequence above the trigger floor.
     Same retrofit. Day-12b's `evaluation_required` gate will slot in
     between payment and vaccine via a single-file edit when it lands.
     No new typed `ApiErrorCode` values added — `conflict` (409, Day-9b
     origin) covers all state-machine rejects (already-approved /
     already-converted / already-cancelled / edit-on-non-submitted).

7. **Repository extensions (additive, no wire impact).** `requestsRepository`
   gained 8 mutation methods + polymorphic-runner conversions on
   `findDogsByRequestIds` + `findPreferredDatesByRequestIds` so mutation
   routes read uncommitted writes via the tx. `notificationsRepository`
   gained `enqueue(tx, {ownerId, type, title, body, deepLinkPath, dogIds,
senderStaffId})` as the first write path (was read-only); generic shape
   ready for Day-13 (`'booking-cancelled'`) + Day-16 (scheduler-driven).

**Amendment 2026-05-25 (Day 12b1 — evaluation gate backend ship; spec
already pinned at Amendment 2026-05-23).** Day-12b1 lands the 4th BOOKING
GATE end-to-end on the backend: schema trigger, typed error code, gate
pre-check helper update, and the lead-only request-boundary pre-check.
No wire-shape surprises — every shape was already pinned in the Day-12b
spec amendment above. Register R1–R8 unchanged; freeze still holds. FE
deltas remain pending as **Day 12b2** (Claude-owned next thread).

1. **Schema (`schema.sql`):** new `assert_dog_evaluation_passed()`
   function + `bookings_eval_gate_check` BEFORE-INSERT trigger on
   `bookings`. Mirrors the existing payment/vaccine/agreement triggers
   exactly: LEAD-dog floor, staff-owned dogs exempt (uniform-exemption
   policy per §H), `RAISE EXCEPTION` with structured prefix
   `'evaluation gate:'` + `ERRCODE = 'check_violation'`. The
   `'evaluation'` category bypasses by construction (chicken-and-egg);
   only `day-school`, `day-care`, `board-and-train`, `boarding` are
   gated. BOOKING GATES transaction-contract comment block renumbered
   to 4 floors with priority-order narration
   (`payment → evaluation → vaccine → agreement`).

2. **Typed error code (`src/lib/errors.ts`):** `ApiErrorCode` union
   gains `'evaluation_required'` (422). Additive to the Day-10
   gate-error family.

3. **Typed details (`src/lib/bookingErrors.ts`):**
   `EvaluationGap = { dog_id, evaluation_status }` joins the
   discriminated `details` union as
   `{ kind: 'evaluation_required', missing: EvaluationGap[] }`.
   `UnpassedEvaluationStatus = 'not-evaluated' | 'pending' | 'failed'`
   narrows the gap by construction (`'passed'` is excluded).
   `evaluationRequiredError(missing)` is the public constructor.
   `gateTriggerErrorToApiError` extends with the
   `text.startsWith('evaluation gate:')` branch (race-window fallback).

4. **Gate priority order (`src/lib/bookingGatePreCheck.ts`):**
   `payment → evaluation → vaccine → agreement`. The eval gate slots
   between payment and vaccine; only fires when
   `category ∈ EVAL_GATED_CATEGORIES` (the same set the trigger
   predicate uses). `private-lesson` + `group-class` + `'evaluation'`
   skip by category whitelist. Per-dog accumulate via
   `dogsRepository.findEvaluationStatusInTx(tx, dogIds)` so a multi-dog
   booking_dogs surface yields the complete picture in one round-trip
   (same shape as the vaccine gate's per-dog accumulate).

5. **Request boundary (`src/routes/requests.ts`):** `POST /requests`
   for `category ∈ ('board-and-train','boarding')` adds a LEAD-only
   eval pre-check between the ownership gate (step 2) and the
   `requestsRepository.create` (step 4). Per §A Amendment 2026-05-23
   step 5. PL bypasses at this boundary (staff-curated); additional
   boarding dogs are caught at staff approve time via the shared
   `checkBookingGates` helper.

6. **Repository extension (`dogsRepository.findEvaluationStatusInTx`).**
   Batched lookup with polymorphic-runner shape (Day-9c precedent);
   returns `{dogId, evaluationStatus}[]` for live dogs in the input
   set.

7. **Fixture + snapshot adjustments.** Lola's
   `evaluationStatus` bumped from `'not-evaluated'` → `'passed'` in
   `_fixture.ts` so the existing booking2 (Lola lead, day-care) +
   booking5 (Lola lead, boarding) seed cleanly under the new trigger.
   Tests that need a non-passed dog flip her per-test with
   finally-restore. `snapshots/dogs.json` updated to match (now emits
   `evaluation_date` for Lola — additive).

8. **Test coverage (`test/contracts/evaluation-gate.test.ts`).** 13
   new contract tests cover: pre-check at POST /bookings (single-dog
   - multi-dog accumulation), pre-check at POST /requests (B&T +
     boarding), POST /staff/requests/:id/approve race for boarding;
     bypass arms for PL submit + PL approve + group-class enrollment;
     schema trigger floor (direct INSERT day-school + un-passed →
     `'evaluation gate:'` check_violation, 'evaluation' category
     bypass, staff-owned dog bypass); gate priority (payment beats
     eval); unit test for `gateTriggerErrorToApiError` mapping.
     **445/445 total tests green** (432 prior + 13 new).

**Amendment 2026-07-14 (Shanthi rulings via text — 3-month re-evaluation
staleness gate, puppy-class vaccine exemption, spay/neuter profile field).
BUILT same day — see the "AS BUILT" block at the end of this amendment for
the resolved decisions + wire deltas; owner-authoritative (validation model:
Shanthi's domain corrections are the source of truth).**

> **Superseded in part at wire 3.0.0 (P12; DOG-U08, PAY-U19).** Ruling 1's
> day-program lane and every line below about it are history, kept for the
> record. `POST /bookings` has one outcome: 201 `PostBookingsResponse` or a
> refusal (`BookingWire[]` until 4.0.0-lg3.2).
> `POST /bookings/preview` and `DivertedBookingWire` are gone. `POST
> /staff/requests/:id/approve` has no day-program arm: a surviving `day-school`
> or `day-care` row answers 409 `conflict`, moves nothing, stays `submitted`,
> and can still be denied. `pending_requests` lost `location`, `payment`,
> `payment_method_id` and `divert_reasons` (M2.17), and `PendingRequestWire`
> lost the wire three. `dogs.last_seen_on` (M2.16) is on `DogWire`, omitted
> while null; P20's check-in stamps it, and no gate, clock or client acts on it.
> The re-evaluation clock is S14's and dated; the spay/neuter refusal is S11's.
> Rulings 2 and 3's vaccine exemption and spay/neuter profile fields stand, and
> the fields' reminder lifecycle with them.

Context: Allison asked whether every enrollment request should be staff-
approved, or only privates / B&T / boarding (today's request-approve set).
Shanthi's first answer was "each reservation type," but her stated REASON
was catching dogs "without a previous evaluation or an evaluation that
happened too long ago." Allison counter-proposed automating exactly that
gap — force staff approval only when the dog hasn't been in recently —
and Shanthi accepted it as the mechanism: "That would absolutely work but
make it 3 months if you can. We require pups to be reevaluated if we
haven't seen them in over 3 months unless they're super alumni. I think
that's perfect." Three rulings fall out:

1. **3-month staleness gate (new booking rule; replaces the blanket
   approve-everything idea).** A dog NWA hasn't seen in over **3 months**
   must go through staff approval (re-evaluation semantics) before an
   otherwise-instant booking confirms; fresh dogs keep instant booking.
   **Alumni are exempt** — Shanthi's "super alumni" maps onto the §J.3
   derived alumni (5 live `dog_completed_programs` rows), the same
   population whose credits never expire. Open decisions to pin at build
   time: (a) "seen" should mean the dog's last ATTENDED visit (any
   category), not last booking created — attendance rows / completed
   bookings are the signal; (b) mechanism — either divert day-school /
   day-care into the existing pending-request lane when stale, or a typed
   422 (`reevaluation_required`, §H-style) with a staff override; the
   request-lane divert matches Shanthi's mental model ("force that to get
   approved"); (c) B&T / boarding / private already pass through staff
   approval — no second gate needed there, but the staff queue should
   surface a "last seen {date} / needs re-eval" badge so approvers see
   staleness without checking Gingr-style history by hand.

2. **Puppy-class vaccine exemption.** "We don't require full vaccines for
   puppy classes since they won't have their rabies yet." Today's vaccine
   gate is per-CATEGORY (`required_vaccines.gates_categories
   service_category[]`), but puppy is a CLASS KEY (`'puppy'`) inside
   `group-class` — finer granularity than the catalog can express. Build
   options when `required_vaccines` gets seeded for real: an
   `exempt_class_keys text[]` column on `required_vaccines`, or class-key
   scoping for the group-class arm of the gate. Dev seed currently ships
   zero `required_vaccines` rows (gate vacuous), so nothing regresses
   before this is designed.

3. **Spay/neuter is a PROFILE QUESTION, not a gate.** Required by policy
   after age 1, with explicit exceptions for dogs that need to reach a
   target weight first — and Shanthi ruled it must NOT block
   reservations: "just something they should answer in their profiles."
   Build: a spay/neuter status field on `dogs` + the Dog wire + the one
   shared `<DogForm>` (all three FE surfaces inherit it). Three states,
   not a boolean (the weight-wait exception is a real state). No trigger,
   no gate arm, ever — re-confirm with Shanthi before anyone promotes it.

**AS BUILT (same day; Allison rulings resolved the open decisions —
api 825/825, mobile jest 260/260). Each bullet tagged DELETED below left the
code at wire 3.0.0:**

- **DELETED. Mechanism = server-side divert into the pending-request lane** (Allison:
  "we want them to approve the pending request"). `POST /bookings` runs
  `lib/bookingApprovalDivert.resolveApprovalDivert` after the ownership gate;
  any reason ⇒ gates + PAYG card/rate are still validated (staff never
  approve into a guaranteed bounce), then a `pending_requests` row is created
  (status `submitted`) and the route answers **202 `DivertedBookingWire`**
  `{ diverted: true, divert_reasons, request }`. 201 `BookingWire[]` is
  unchanged for fresh dogs. Duplicate open request per (dog, category) →
  the existing 422 `already_requested`; the divert branch runs under the
  same (dog, mode) advisory locks as the booking core, so two concurrent
  submissions for the same dog can't race the duplicate guard into two
  open requests (Δ same day, test-verified).
- **DELETED. "Seen" = last ATTENDED day-school / day-care session ONLY** (Allison
  narrowed it: group classes and private lessons do NOT reset the 3-month
  clock; `booking_dogs.attendance = 'attended'` is the signal). A dog with
  no attended day program EVER is stale — its first booking gets staff eyes.
  Approval alone does NOT freshen; attending the approved session does
  (staff attendance verb writes the row the rule reads). Alumni exempt
  (§J.3 derived); staff-owned dogs exempt (uniform gate exemption). This is
  a WORKFLOW rule, deliberately NOT a trigger floor — staff paths (approve
  conversion, staff on-behalf booking) are the legitimate override.
- **DELETED. Intact divert (Allison extension):** `dogs.spayed_neutered = FALSE`
  diverts too — even a too-young intact dog ("that is ok but should still
  go automatically into pending request"). NULL (unanswered — every
  pre-existing dog) never diverts. Reasons: `'reevaluation-stale'` |
  `'not-spayed-neutered'`, both possible on one request.
- **DELETED. Approve conversion:** `POST /staff/requests/:id/approve` gained a
  day-program arm — no body fields; the request carries location / payment
  ('credits' | 'payg' + payment_method_id) / exact session instants
  (`pending_request_preferred_dates`), and the conversion runs the SAME
  creation core as the direct path (`lib/createDayProgramBookings.ts`,
  extracted from POST /bookings): gates, credit debits or PAYG open
  invoice, capacity, overlap guard, reminders, then `markConverted`
  (first booking id) + a `booking-confirmed` notification. A bounce
  (credits spent meanwhile / capacity gone) is a typed 422 to the portal;
  the request stays `submitted`.
- **Schema:** `dogs.spayed_neutered boolean` + `dogs.spay_neuter_planned_on
  date` (+ CHECK planned⇒not-true); `pending_requests.location / payment /
  payment_method_id / divert_reasons` (DELETED, M2.17); `required_vaccines.exempt_class_keys
  group_class_key[]` + the vaccine trigger's group-class exemption clause;
  `notification_type` += `'spay-neuter-reminder'`. Applied to both local DBs.
- **Wire:** `PendingRequestWire` += optional `location` / `payment` /
  `divert_reasons` (DELETED, 3.0.0); `DogWire` += optional `spayed_neutered` /
  `spay_neuter_planned_on`; new `DivertedBookingWire` (DELETED, 3.0.0).
- **Spay/neuter surface:** POST/PATCH `/dogs` accept the pair (planned date
  requires an explicit `spayed_neutered: false` in the same body — 422
  otherwise; answering "fixed" auto-clears the date). A planned date
  schedules a `spay-neuter-reminder` push for 9:00 AM Chicago that day
  (`lib/enqueueSpayNeuterReminder.ts`; dedupe `spay-neuter:<dogId>:<date>`,
  cancelled + re-enqueued/revived when the date moves or the answer flips).
- **Vaccine exemption:** trigger + `dogVaccinesRepository.findMissingForCategory`
  both honor `exempt_class_keys` (enrollments thread the cohort's class key
  through `checkBookingGates.groupClassKey`). Rabies-for-puppy is DATA, not
  code — staff seed it when `required_vaccines` gets populated for real.
- **Seed / fixture:** dev seed + contract fixture now plant recently-ATTENDED
  day programs per dog and `spayed_neutered: true` on seed dogs. Since wire
  3.0.0 those are ordinary past bookings; no booking path reads them. Seed also
  STOPPED planting fake `cus_seed_*` stripe_customers (they 500'd the
  add-card flow; the route lazily provisions real test-mode customers).
- **FE (DELETED at wire 3.0.0, the owner app's whole pending-approval phase):**
  ~~minimal this round: the 202 rides the gate lane into a
  `<BookingGateModal>` "Sent to the school for approval" arm~~ **(SUPERSEDED
  — full pending-approval phase BUILT 2026-07-16 later round.** The flow now
  catches `BookingDivertedToApprovalError` BEFORE gate parsing and enters a
  first-class `'diverted'` phase (`SentRequestView`, navy/gold by mode,
  mixed-outcome aware: "your other N sessions are booked"); the
  `approval_pending` gate arm was deleted. Mobile now CONSUMES the wire's
  optional `location` / `payment` / `divert_reasons` (`PendingRequest`
  domain fields) and the 202 body's `request.id`. New read-only detail
  route `/request-detail/day-program` (reasons card, session list,
  location/payment meta, owner withdraw via POST /requests/:id/cancel);
  pending filter chips grew day-school/day-care; new `/bookings/[id]`
  route ALIASES the API's notification `deep_link_path` convention onto
  the Bookings tab's `openBooking` quick-info lane — previously every
  real-mode booking-confirmed/reminder/cancel tap dead-ended unmatched.)
  Still open FE work: ~~the DogForm spay/neuter question + planned-date
  input~~ (BUILT 2026-07-16: the form question already existed —
  `FixedChipRow` — and is now WIRED end-to-end on the manage path: `Dog` +
  `RawDog` + `DogPatch` carry the pair, `fixedFromDog`/`spayPatchFrom` are
  the two mapping directions, jest-covered; the SIGNUP path still persists
  nothing — that's go-live blocker #5, POST /dogs unwired, and the form
  values are ready for it), and the portal queue's divert-reason badge
  (other repo).
- **Tests (that suite is DELETED at wire 3.0.0; its survivors moved to
  `requiredVaccines.test.ts` and `dogs-spay-neuter.test.ts`, and
  `booking-no-divert.test.ts` pins the one outcome):**
  `booking-approval-divert.test.ts` (17) — divert/instant/alumni/
  intact/both-reasons/dup-guard, approve conversion incl. PAYG + the full
  divert→approve→attend→instant loop, bounce-stays-submitted (credits spent /
  capacity filled / same-day overlap created between divert and approval —
  each a typed 422, request stays `submitted`), the concurrent double-submit
  race (exactly one open request), trigger-level vaccine exemption, spay
  wire + reminder lifecycle (move/fixed/revive). `credit-purchase.test.ts`
  gained quantity edges: declined/unactioned card ⇒ zero credits, no lot;
  same-key replay ⇒ one charge + one lot (Stripe re-called by design under
  the same idempotency key).

**Amendment 2026-07-16 (Allison rulings via selector round — §J.1 membership
edge cases). BUILT same day — verified finals api 844/844, mobile jest
269/269 (full suite, post-merge with the same-day sim-feedback round).**

1. **Roll-while-parked: an unpaid month FREEZES the subscription instead of
   stacking debt.** The roll scan (`membershipsRepository.lockDueForRoll`)
   now skips any membership with an OPEN invoice — mid-dunning or parked
   (`next_attempt_at IS NULL`) — so month N+1 never opens while month N is
   unpaid. Auto-resume is settlement itself: paying the invoice clears the
   skip, and a LATE settle (billed period already over — the same predicate
   as the grant's late-settle floor) also re-aligns the membership clock
   onto the freshly-granted floor month (`alignPeriodAfterLateSettle`:
   current period ← [settle-now, now + 1 clamped month), `ends_at` shifted
   by the same delta) so the frozen gap is NEVER catch-up-billed. The align
   verb self-filters to active + un-paused — a completed/canceled clock
   stays frozen (the grant still lands; the owner paid), a staff-paused one
   belongs to resume's gap-shift. Term exhaustion stays COUNT-based and
   therefore exact through any park. Known edge (documented in the roll):
   no staff verb VOIDS a membership invoice today; if one lands it must
   re-align the clock the same way. Tests:
   `membership-roll-parked.test.ts` (2, composed scheduler ticks:
   freeze → late pay → aligned resume → count-exact hard stop; canceled
   clock never moves).

2. **Membership uniqueness: one ACTIVE membership per (dog, mode).**
   Allison: "a dog could have a membership for day school and a membership
   for daycare, but they can't have 2 memberships for day school" —
   MODE-keyed, not package-keyed (a second same-mode package 409s too).
   Three layers: (a) POST /memberships pre-Stripe probe → 409 `conflict`
   before any money moves; (b) in-tx re-check under the new
   `membership:<dogId>:<mode>` advisory lock (`withMembershipCreateLock`) —
   a concurrent subscribe that won during THIS request's Stripe round-trip
   makes this charge a duplicate: recorded, pending-refunded in-tx,
   Stripe-refunded post-commit (settle-lost-race pattern), response 201
   carrying the WINNER's membership + the new wire field
   `MembershipCreateWire.charge_refunded: true` (with `credits_granted: 0`);
   (c) DDL floor: partial unique index
   `memberships_one_active_per_dog_mode ON memberships (dog_id, mode)
   WHERE status = 'active'` (schema.sql §J block; applied to both local
   DBs after a duplicate-active pre-clean — 0 rows needed it). PAUSED
   memberships still block (status stays 'active'); canceled/completed
   free the slot. FE: the CreditsSheet subscription step disables
   "Subscribe monthly" with an explanatory note when the dog already holds
   an active same-mode membership (reads the shared memberships query; the
   409 backstops a stale cache). Tests: `membership-uniqueness.test.ts`
   (6, incl. a deterministic lost-race simulation via a stripe-stub side
   effect, and the index floor).

3. **Dual-location subscribe: SKIPPED (deliberate §J.1 deviation).** The
   strict §J.1 reading ("every package the picker offers") would put a
   subscription option on DualLocationBody; Allison ruled it off — the
   single-location flow and the Dog Profile buy path cover subscribing,
   and a membership is per-dog, not per-booking. Revisit only if a real
   owner asks.

4. **Same-day small rounds:** (a) `GET /dogs/:id/credits` wire +=
   `warning_lead_days` (required) — the resolved per-location staff-tuned
   lead, so the app's "expiring soon" chip (`CreditBalanceCard`) warns in
   lockstep with the credits-expiring push (closes the "no client consumer"
   note; mobile falls back to its 60-day default in mock mode; snapshots
   updated). (b) FE idempotency hardening: `useIdempotencyKeySeries`
   (signature-keyed attempt-series) now keys the CreditsSheet one-time
   purchase, the §J subscribe (replacing the sheet-open ref, which 422'd a
   retry whose inputs had changed), and DualLocationBody's per-location
   loop — where a fresh key per tap could double-charge an already-bought
   location on retry. (c) Spay/neuter FE wiring — see the struck-through
   note in the 2026-07-14 AS-BUILT above.

**Amendment 2026-07-16 (sim-feedback round — subscription-credits-first
debit, private-lesson `lesson_setting`, private trainer preference goes
live). BUILT same day — api 844/844, mobile jest 269/269.**

1. **Debit ordering: subscription credits spend FIRST (Allison ruling).**
   `creditLedgerRepository.findNextDebitLot` (new; `debitForBooking` now
   uses it instead of taking `findLiveExpiringLots`' first row):
   `membership-grant` lots before everything — soonest-expiry first within
   the bucket, an alumni NULL-expiry membership lot after that dog's
   expiring ones but still ahead of every purchase lot — then other live
   lots soonest-expiry first, never-expiring pool last; `created_at ASC`
   breaks ties. Supersedes pure expiry-order (under which a
   near-expiry purchase lot beat a fresh membership grant, and an alumni
   dog's membership credits were spent LAST). `findLiveExpiringLots` is
   unchanged and still feeds the `GET /credits` expiring-lots display +
   warning scan — NULL-expiry membership lots deliberately don't surface
   as "expiring". Known tradeoff (flagged to Allison): a purchased lot can
   now expire while subscription credits burn first. Tests: 2 new in
   `credit-expiry-lots.test.ts`.

2. **`lesson_setting` — where a private lesson happens ('home' | 'public').**
   New enum + nullable column on BOTH `pending_requests` and `bookings`
   (private-lesson only; NULL elsewhere; guarded 422 on other categories at
   POST and PATCH). Owner picks at request time (required by the FE's
   submit gate); the staff approve conversion copies it request → booking;
   `PendingRequestWire` + `BookingWire` gain omit-on-null `lesson_setting`.
   The bookings card labels it "At your home" / "Public spot" — and now
   also labels day-school / day-care / group-class cards with the school
   (`location` was already on the wire for every booking; the FE finally
   consumes it). Seed: Lola's lesson `'home'`, Waffles' pending request
   `'public'`. Tests: 2 new in `requests-mutations.test.ts`. Staff-portal
   display of the setting in the approve queue is the known-open half
   (other repo).

3. **Private-lesson trainer preference is now user-facing.** No contract
   change — `pending_requests.staff_preference` / `focus.staff_preference`
   existed end-to-end since R8 but the private FE never populated it. The
   private intake now carries the B&T `StaffPickerRow` ("First available" +
   the five trainers) and resubmit preserves the tag instead of silently
   dropping it.
invoice + dunning surface lands).** Day-15 ships the async-settlement
half Day-14 staged: a signed `POST /webhooks/stripe` receiver that
reconciles charges/refunds/payment-methods on terminal Stripe events,
a `POST /invoices/:id/pay` settlement endpoint, an invoice auto-charge
worker with backoff, and `POST /requests/:id/confirm-payment` (B&T
pay-now or pay-later). One additive schema amendment; the rest is
endpoint shape + repo extensions.

1. **Schema (`schema.sql`):** new `stripe_events` table — webhook
   dedupe ledger keyed on Stripe's `event.id` (`evt_*`). PK + two
   indexes (`(event_type, received_at DESC)` for ops queries;
   partial on `processed_at IS NULL` for the unprocessed-watch).
   Permanent (no soft-expire / TTL — audit history is the point).
   Distinct from `idempotency_keys` (owner/endpoint-scoped, TTL-swept,
   has `request_hash` — none of those semantics fit webhook events).
   Tables 47 → 48.

2. **Receiver dedupe lifecycle.** `stripeEventsRepository.claim(eventId,
eventType)` inserts on-conflict-do-nothing; returns `'claimed'` or
   `'duplicate'`. On `'claimed'`, handler runs in `withActor('system:
stripe-webhook', tx)` (Day-2 system-actor precedent). Success →
   `markProcessed` (stamp `processed_at`). Failure → `release` (DELETE
   so Stripe's retry re-enters dispatch). Process crash leaves row at
   `processed_at IS NULL` — admin replay surface lands Day-19 / Day-20.

3. **Narrow `StripeWebhookEvent` type (`src/lib/stripe.ts`).** Five
   arms: `payment_intent.succeeded` / `payment_intent.payment_failed` /
   `setup_intent.succeeded` / `charge.refund.updated` / `unhandled`.
   The seam's `constructWebhookEvent` returns this narrow union;
   `projectStripeEvent` does the wide→narrow projection. Insulates
   app code from Stripe's `Stripe.Event` SDK type — the dispatch loop
   never imports Stripe types directly. The `unhandled` arm carries
   `rawType` for logging; future event types arrive as new arms
   without breaking the receiver.

4. **`POST /invoices/:id/pay` `[auth, $]`.** Owner pays an open invoice
   via the bound `payment_method_id`. Shape mirrors Day-14 credit-
   purchase: pre-validate (404 / 409) → pre-tx Stripe call (idempotency-
   keyed) → `withMutation` INSERT charges + `invoices.markPaid` (atomic
   `paid_charge_id` + `paid_at` flip). Returns `{ charge_id,
charge_status, stripe_payment_intent_id, client_secret,
invoice_status }`. 3DS / requires_action: charges at 'requires_payment',
   invoice stays 'open' (known caveat — no `charges.invoice_id` link
   today so the webhook can't re-settle the invoice; next attempt
   completes). **Superseded at 4.0.0-lg3.2: §P.**

5. **`POST /requests/:id/confirm-payment` `[auth, $]`.** B&T conversion
   verb. Body: `{ payment_method_id, scheduled_at, dropoff_at,
pickup_at, location, notes?, pay_later?, due_at? }`. Pay-now
   branch: Stripe call → INSERT charges + `insertBookingWithGateMapping`
   (B&T category) + stamp `dropoff_at`/`pickup_at` + `markConverted`
   - `notifications.enqueue` (booking-confirmed). Pay-later branch:
     same booking insert + `invoicesRepository.createOpen` (status='open',
     `payment_method_id` required by §G card-backing invariant) +
     `markConverted`. **Server-side B&T price authority** in
     `lib/boardTrainPricing.ts` (currently single SKU: 2-week = $2,000).
     The FE NEVER passes the amount — anti-scam parity with §G ("payment
     guarantee").

6. **Invoice auto-charge worker (`src/workers/invoiceAutoCharge.ts`).**
   `runInvoiceAutoChargeOnce(opts)` claims a due batch via
   `invoicesRepository.lockDueOpenForUpdate` (`FOR UPDATE SKIP LOCKED`).
   Per-invoice: Stripe `paymentIntents.create+confirm` (idempotency-
   keyed on `auto-charge:{invoice.id}:{attempts}` so a retry of THIS
   attempt re-uses Stripe's PI; a fresh attempt mints new). Succeeded →
   `markPaid`. Failed / async → `recordFailedAttempt(nextAttemptAt =
now()+backoff(attempts))`. **Backoff schedule**: 1m / 1h / 24h / 72h
   then park (`nextAttemptAt = null`); `MAX_AUTO_CHARGE_ATTEMPTS = 4`.
   Day-16 wires the scheduler trigger; today the function is one-shot
   (CLI / test hook).

7. **`peekCompletedIdempotency` helper (`src/db/idempotency.ts`).**
   New pool-level peek for completed idempotency records. The
   state-mutating-route pattern: routes whose pre-validation checks a
   field the mutation writes (invoice.status open → paid) call this
   FIRST and replay on hit. Without it, a legitimate replay would 409
   on the post-mutation pre-validation before `withIdempotency` could
   replay the original 201. Throws `idempotency_mismatch` 422 on key
   collision with a different body — same boundary semantic as
   `withIdempotency`'s mismatch path.

8. **Day-14 latent gap closed.** Cancel-route postCommit now also
   persists `stripe_refund_id` on the refunds row after Stripe returns
   (`refundsRepository.markStripeId`), so the `charge.refund.updated`
   webhook matches by id deterministically. Race-recovery fallback
   exists (`findUnmatchedPendingForCharge` matches by `(charge_id,
amount, status='pending', stripe_refund_id IS NULL)`) for the rare
   webhook-arrives-before-postCommit window.

9. **`stripeCustomersRepository.findByStripeCustomerId`** — reverse
   lookup (Stripe `cus_*` → our owner_id) used by `setup_intent.
succeeded` handler to find which owner the new card belongs to.
   Polymorphic-runner shape (Tx | typeof db).

10. **Test coverage (`test/contracts/`).** 25 new contract tests
    bringing the suite to **520/520 green** (495 prior + 25):
    `stripe-webhook.test.ts` (12: signature 400 / duplicate dedupe /
    succeeded flip + ledger write / idempotent re-process / failed
    flip / setup_intent first-card default / setup_intent idempotent
    skip / refund cumulative flip / refund race-recovery /
    not-yet-recorded fallback / unhandled noop),
    `invoice-pay.test.ts` (6: succeeded + paid / requires_action +
    stays open / 404 / 409 / 403 / replay idempotent),
    `invoice-auto-charge-worker.test.ts` (4: succeeded marks paid /
    soft-expired pm parks / scheduleNextAttempt parks at MAX /
    empty queue), `request-confirm-payment.test.ts` (5: pay-now charges
    - booking + converted / pay-later invoice + booking + converted /
      wrong state 409 / staff 403 / unknown 404). **Live Stripe CLI smoke**
      against test-mode passed end-to-end for all 4 trigger families;
      signature verifier + dispatch round-trip proven.

**Amendment 2026-05-26 (Day 16 — `notification_type` enum extension;
scheduler worker + booking-reminder triggers land).** Day-16 ships the
outbound notification surface the Day-15 invoice worker shares cadence
with: an exactly-once `scheduled_notifications` claim/dispatch worker,
booking-reminder + boarding-profile-check triggers wired into all four
booking-creation paths, and the `idempotency_keys` TTL sweep that was
deferred from Day-3a. One additive enum amendment; otherwise endpoint
shape + repo extensions + a new signed HTTP entrypoint.

1. **Schema (`schema.sql`):** `notification_type` enum extended with
   `'booking-reminder'` and `'boarding-profile-check'`. Both the
   delivered feed (`notifications.type`) and the outbound queue
   (`scheduled_notifications.type`) use the same enum — adding the
   arms here lets the FE render a reminder distinctly from a fresh
   confirmation without inferring intent from the title. Additive
   only; tables count unchanged (48).

2. **Scheduler worker (`src/workers/scheduler.ts`).**
   `runSchedulerTickOnce(opts) → SchedulerTickResult` composes three
   phases under `withActor('system:scheduler', tx)`: (a)
   `scheduled_notifications` claim + INSERT `notifications` +
   markSent with `emitted_notification_id` link; (b) compose
   `runInvoiceAutoChargeOnce` (Day-15) so one cron firing handles
   both outbound notifications AND invoice dunning; (c)
   `sweepExpiredIdempotencyKeys` (24h cutoff). Push attempts happen
   post-commit, best-effort — DB is source of truth; transport
   failures are logged-and-swallowed, in-app feed entry still lands.

3. **`scheduled_notifications` claim shape.** `FOR UPDATE SKIP LOCKED`
   on `(status='pending', scheduled_for <= now())` so concurrent
   ticks divide the queue without blocking. `dedupe_key UNIQUE`
   makes re-enqueue idempotent — an Idempotency-Key replay of a
   booking-creation tx ON CONFLICT DO NOTHING's the schedule rows.
   **Amended 2026-09-03 (poison-row isolation,
   `designs/phase-1-poison-row-isolation.md`):** the claim also filters
   `failed_at IS NULL`, and the partial index
   `scheduled_notifications_due_idx` carries the same predicate.

3-bis. **Parking a poison row (2026-09-03).** Three additive columns on
   `scheduled_notifications`: `attempts integer NOT NULL DEFAULT 0`,
   `last_error text`, `failed_at timestamptz`. The worker now delivers each
   claimed row inside its own SAVEPOINT (a nested drizzle `.transaction()`,
   the `routes/enrollments.ts` per-dog precedent) rather than sharing one
   all-or-nothing batch transaction, so **one broken row fails alone and its
   batch-mates still commit**. On a row's failure the batch tx records the
   attempt (`recordAttemptFailure`, itself inside a savepoint) and raises one
   ERROR-level alarm naming `scheduledId` + `dedupeKey` — the attempt COUNT
   rides the sentence, never the merge object, because every scalar there is an
   un-normalised part of the pager fingerprint. On the
   `MAX_DELIVERY_ATTEMPTS`-th failure (**3 — ruled by Allison 2026-09-03; was 5
   as the design default** — `src/workers/scheduler.ts`) `failed_at` is stamped
   and the row PARKS: it stops being claimed and a distinct "PARKED … needs a
   human" sentence pages once.

   **Isolation is not blame, stated once:** an attempt is spent only on a row
   that failed while its batch-mates SUCCEEDED. A claimed batch of **two or more
   that fails ENTIRELY is systemic** — a schema drift one table over, a
   statement-timeout episode — so nothing is recorded, nothing parks, the rows
   stay `pending` untouched, and one phase-level alarm names the count and the
   first error in its SENTENCE — the merge object carries NOTHING that varies:
   no row ids, and (A2.2) not `batchSize` either, because every scalar there is
   rendered un-normalised and a batch growing 2 → 10 during one outage minted a
   fresh first-ever page on every tick (executed: nine ticks, nine pages,
   against three). So a continuing outage is one condition rather than a page
   per row per tick. The
   queue then heals itself the moment the cause is fixed. A batch of ONE that
   fails takes the poison path: one row and one failure are genuinely ambiguous,
   and the alternative is a row that can never park.

   **The parking rule, stated once:** a parked row is still
   `status = 'pending'`. That is deliberate — every cancel / revive /
   suppression predicate branches on the three `scheduled_status` values and
   stays correct as written: **`cancelPendingByDedupePrefix` still reaches a
   parked row, and `revivePendingByDedupeKey` UN-PARKS it** (`failed_at = NULL,
   attempts = 0` — a revive is a fresh intent, so a re-armed reminder gets its
   three tries again; decision 3-bis). Parking is expressed only by `failed_at`,
   which the claim filters on. A human un-parks with `unparkByDedupeKey`
   (guarded on `failed_at IS NOT NULL`, so 0 means "nothing was parked under
   that key") or with the SQL file's bulk verb — no route, no auto-unpark.

   **What stays visible after the one page.**
   `ScheduledNotificationsTickResult` gains `failed`, `parked` and
   `parkedTotal`; `POST /workers/tick`'s completion line gains
   `scheduledFailed`, `scheduledParked` and `scheduledParkedTotal` (EVERY leaf,
   D20-A7.2). `parkedTotal` is the STANDING count
   (`failed_at IS NOT NULL AND status = 'pending'`), read once per tick on the
   pool after the batch commits, and `null` when the tick could not count it.
   The tick publishes it to Redis `scheduler:parked_total` (SETEX 24h, the
   heartbeat's 1s race-with-timeout shape) right after the heartbeat, and only
   when it is a real number — a tick that never looked must not overwrite a true
   alarm with 0. `GET /health/watchdog` reads it with the same guarantees and
   adds the 503 reason `parked scheduled notifications: N — a human must un-park
   or cancel them (see scripts/db in the umbrella)` when N > 0; its body gains
   `parked_total: number | null`. Absent / unparseable / unreadable add NO
   reason. Absent is normal before a deployment's first tick. For the other two
   the honest justification is narrower than the one this document carried until
   A2.3: it is **not** that "the heartbeat read already reports it" — these are
   different keys read by different functions, so a fresh heartbeat beside a
   corrupt parked key answers **200 with `reasons: []`**, which the tree's own
   test pins. It is that this endpoint would otherwise have to say "there are
   parked rows" about rows it cannot see. **Named cost:** this signal fails
   OPEN, and a corrupt key can silently lose a standing parked alarm.

   **What this did NOT cover, and A2.1 does (2026-09-03).** As built before
   A2.1, a SYSTEMIC / all-fail outage never reached the uptime monitor at all:
   nothing parks, so `parked_total` stays 0; the tick answers 200, so the
   heartbeat stays fresh; and the phase-1 boundary — which is right, and which
   replaced the 500 that used to starve the heartbeat and go red by accident —
   also answers 200. A schema drift on `notifications`, a statement-timeout
   episode or a bad deploy was therefore **pager-only for as long as it lasted**,
   on the instrument whose whole purpose is to survive Sentry dying. Ruled by
   Allison 2026-09-03: that state goes red after about ten minutes.

   The shape is a FRESHNESS key, not a consecutive-tick counter (which would
   need a read-modify-write in the tick's hot path and races two overlapping
   ticks). `ScheduledNotificationsTickResult` gains `queueOk: boolean` — `true`
   when phase 1 ran to the end and did not take the systemic branch, so a
   delivering tick, a mixed or poison batch and an EMPTY claim are all `true`,
   and the phase boundary's DEFAULT result is `false` so a phase that THREW is
   not-delivering too. `POST /workers/tick`'s completion line gains the leaf
   `scheduledQueueOk`, and the route writes Redis `scheduler:queue_ok_at` (an
   ISO instant, SETEX 24h, the heartbeat's 1s race-with-timeout shape) **only
   when `queueOk` is true** — the ageing of that key IS the signal.
   `GET /health/watchdog` reads it in the same `Promise.all` as the other two
   (one deadline, not three), publishes `queue_ok_at: string | null`, and turns
   it into a 503 — but **only while the HEARTBEAT is `recorded` and itself
   fresh**, and then in three shapes (round 3, A3.1–A3.3; the first version of
   this paragraph described only the middle one and was wrong about the other
   two):
   - **stale** — older than `SCHEDULER_STALE_AFTER_MS`, the SAME 10-minute
     constant as heartbeat staleness, so the system has one "too long" and not
     two: *"scheduled-notification queue has not delivered for Ns — every
     claimed row is failing, or phase 1 is throwing (see the phase alarm)"*.
   - **absent** — its own sentence naming `scheduler:queue_ok_at`, because
     there is no instant to subtract and reporting a duration this system never
     measured is the §A4.5 L3 fault. **`absent` is NOT excused the way the
     parked key's is**, and the analogy that excused it until A3.1 was false:
     `scheduler:parked_total` is rewritten by every tick that can COUNT, so its
     absence means "nobody has published one"; this key is written only on
     HEALTH, so its absence means "nothing healthy has happened since it last
     expired". Left failing open, the 24h TTL ran to zero under a continuing
     outage and the monitor emailed "UP / resolved" over an outage still
     running — worse than the coverage gap A2.1 was built to close. The
     fresh-deploy carve-out it was excused by survives anyway: before its first
     tick the heartbeat is absent too and carries the 503 itself.
   - **future-dated** — the heartbeat's own §A4.4.4 skew branch, applied to
     this key with the same `CLOCK_SKEW_TOLERANCE_MS`. Pointing at the
     heartbeat's branch instead (as the code did until A3.2) cannot cover this
     key: the heartbeat is rewritten on the FAILING path and this one is not,
     so a clock stepped an hour forward and then corrected leaves this key
     reading "fresh" for ~70 minutes over a dead queue.

   - **unparseable** — a reason of its own since A4 (iii), naming the
     corruption and quoting the first 64 characters of the raw value. It does
     NOT reuse the ABSENT sentence ("ABSENT" is false of a key that is present)
     and states no duration (there is no instant to subtract). This arm fails
     **CLOSED**: the same fact is true of a corrupt key as of a missing one —
     while the scheduler ticks, nothing says phase 1 delivered — and the
     fail-OPEN arm that stood here until A4 let one corrupt key silently delete
     a standing queue alarm. The cost is bounded: `recordQueueOk` is an
     unconditional `SETEX` on every DELIVERING tick, so over a healthy queue the
     corrupt value is overwritten within one tick and the false 503 lasts at
     most one tick plus one monitor interval; over a broken queue it stands,
     which is the point. `queue_ok_at` stays `null` in the body either way.

   `unreadable` still adds no reason on this key — a Redis that cannot be read
   is unreadable for the HEARTBEAT at the same moment (one client, one
   `Promise.all`, one deadline), so the gate below is false and the heartbeat's
   own reason already carries the 503. **The PARKED key's `unparseable` and
   `unreadable` arms are unchanged and still fail OPEN**, with the named cost
   recorded there: its reasoning is different — "there are parked rows" about
   rows it cannot see would be a FALSE sentence, where "there is no valid
   delivery instant" about a corrupt instant is a true one. And **every queue
   reason is
   gated on a ticking scheduler** (A3.3): with no tick running at all (the
   2026-08-24 rotated-secret fault) both keys age out together, and the queue
   sentence's second clause — "see the phase alarm" — names a log line that
   cannot exist, on the endpoint whose purpose is to say what broke. The status
   code never changes for that gate: whenever it suppresses the queue reason
   the heartbeat's own reason is already carrying the 503, and a queue that is
   still broken raises its own reason the moment the scheduler ticks again.
   No row is parked by this and no attempt is charged: the systemic rule is
   unchanged and stays the reason an outage self-heals.

   Production DDL **is run by hand BEFORE the deploy** — the new claim filters
   on `failed_at`, which must exist before the code that reads it boots — from
   the UMBRELLA repo's
   `<umbrella>/scripts/db/2026-09-03-scheduled-notifications-parking.sql`
   (additive, never the drop-and-recreate rebuild). The proof it landed is that
   file's own verify block (`pg_indexes` predicate +
   `information_schema.columns` types), pasted; `diff-prod-schema.mjs` compares
   column NAMES only and is the second check, not the first.

4. **`Booking → schedule rows` trigger (`src/lib/enqueueBookingReminders.ts`).**
   Called from all 4 booking-creation paths (`routes/bookings.ts`
   day-program, `routes/enrollments.ts` cohort,
   `routes/staffRequests.ts` approve PL+boarding,
   `routes/requestConfirmPayment.ts` B&T conversion) AFTER the
   booking row + any time-stamping completes. Two enqueues, both
   in-tx with the booking insert (rolls back together on any later
   failure):
   - `booking-reminder:<bookingId>` — always, at `scheduledAt - 24h`,
     type `'booking-reminder'`. Uniform window across all 7
     categories for v1.
   - `boarding-24h:<bookingId>` — only for `'boarding'` /
     `'board-and-train'`, at `(dropoffAt ?? scheduledAt) - 24h`,
     type `'boarding-profile-check'`. Surfaces a pre-stay reminder
     for the boarding intake paperwork (vaccines, feeding, meds).
     Past-due `scheduled_for` is accepted — booking placed <24h ahead
     gets the reminder near-immediately (doubles as confirmation; the
     distinct type differentiates it from `'booking-confirmed'`).

5. **Expo push seam (`src/lib/expoPush.ts`).** `ExpoPushClient`
   interface mirrors `StripeClient` (Day-14). `defaultExpoPushClient`
   POSTs `https://exp.host/--/api/v2/push/send`; the `_expoPushStub`
   contract-test impl records calls without network. Owner with
   zero registered devices still gets the in-app feed entry —
   push is a channel, not the notification itself. Day-18 FE
   ships the device-token registration verbs (Day-16 read side
   only).

6. **`POST /workers/tick` `[public, signed]`.** Production trigger
   entrypoint for pg_cron + pg_net. Auth via constant-time bearer
   compare against `SCHEDULER_WEBHOOK_SECRET` env. Calls
   `runSchedulerTickOnce`, returns the tick result. No body
   parsing (heartbeat). Injectable `runTick` opt for test
   isolation. Operational SQL for the recurring trigger lives in
   IMPLEMENTATION.md Day-16 (NOT in `schema.sql` — pg_cron +
   pg_net extensions are prod-only ops; contract tests call the
   worker function directly).

7. **`idempotency_keys` TTL sweep (`src/db/idempotency.ts`).**
   `sweepExpiredIdempotencyKeys({completedBefore, openBefore})` deletes
   completed rows past the retry-safety window (24h) and open rows past
   7 days (narrowed at 4.0.0-lg3.2, §P). Composed
   into the scheduler tick; failure is logged-and-swallowed (next
   tick retries). Honors the schema's "ONE table EXEMPT from
   never-delete" carve-out (schema.sql lines ~918-920).

8. **New repositories.** `scheduledNotificationsRepository` (claim
   due / markSent / enqueue idempotent / findByDedupeKey /
   countDuePending — polymorphic runner). `deviceTokensRepository`
   (findLiveByOwner — Day-16 ships read side only; write
   verbs at Day-18). All polymorphic-runner-consistent.

9. **Worker actor `system:scheduler`.** Distinct from Day-15's
   `system:stripe-webhook` so the audit log can disambiguate
   "Stripe webhook reconciled this" from "scheduler tick delivered
   this." `withActor` accepts arbitrary strings — the
   non-user-actor pattern is now at 2 sites (this + Day-15
   webhook + the Day-15 invoice worker which reuses
   `system:stripe-webhook`).

10. **Test coverage (`test/contracts/`).** 18 new tests bringing
    the suite to **538/538 green** (520 prior + 18):
    `scheduler-worker.test.ts` (13: empty queue / single due flips
    - INSERTs notification + dispatches push / multi-row + multi-
      device fan-out / future-dated skip / push transport failure
      DB still settled / per-ticket error counted / dedupe_key
      UNIQUE no-op / non-boarding enqueues 1 row / boarding
      enqueues 2 with dropoff anchor / TTL sweep precision /
      invoice composition / SKIP LOCKED race exactly-once / cutoff
      filter), `workers-tick.test.ts` (4: valid bearer 200 / missing
      auth 401 / non-Bearer 401 / wrong secret 401), and one direct
      sweep-helper test. **Live `/workers/tick` smoke** against the
      dev API returned `{scheduled:0, invoices:0, swept:0}` (200);
      missing-bearer + wrong-bearer both 401 with the typed
      `unauthenticated` error code.

**Amendment 2026-06-20 (credit-expiry Phase 3 — money-adjacent notifications
+ parked-invoice staff surface).** Wires the three deferred money feed arms
onto existing infra: the invoice auto-charge worker now emits receipts +
failure notices, a new scheduled scan warns owners of soon-to-expire credit
lots, and staff get a parked-invoice worklist. Additive only — one enum
amendment, no table changes, no existing wire shape changes.

1. **Schema (`schema.sql`):** `notification_type` enum extended with three
   arms: `'credits-expiring'`, `'payment-failed'`, `'payment-succeeded'`. Both
   the delivered feed (`notifications.type`) and the outbound queue
   (`scheduled_notifications.type`) share the enum. `credits-expiring` and
   `payment-failed` flow through the scheduled queue (feed + push);
   `payment-succeeded` is written straight to the feed by the worker (a receipt,
   feed-only). Additive only; tables count unchanged. The introspect round-trip
   regenerates the enum verbatim — no fix-script rule (a pure DB enum, not a
   local brand).

2. **Auto-charge notifications (`src/workers/invoiceAutoCharge.ts`).** The
   worker's status-flip txns now also emit the owner-facing receipt/failure:
   - **SUCCEEDED auto-charge** → `payment-succeeded` ("We charged your card
     $X for your {purpose label}."), INSERTed inside the SAME tx as the
     `charges` row + `markPaid`, so a rolled-back charge never leaves a
     phantom receipt.
   - **PARKED invoice** (terminal at `MAX_AUTO_CHARGE_ATTEMPTS`, or a
     missing/expired card/customer — both record `next_attempt_at = NULL`) →
     `payment-failed` ("We couldn't process your payment of $X for your
     {purpose label}. Please update your card."). A parked invoice is ACTION-
     REQUIRED (the owner must fix their card), so it routes through the PUSH
     channel: `recordFailed` enqueues a `scheduled_notifications` row
     (`type='payment-failed'`, `trigger='payment-failed'`, `scheduled_for=now`,
     `dedupe_key='payment-failed:<invoiceId>'`) inside the SAME tx as the
     attempt record. The scheduler's delivery phase then INSERTs the feed
     `notifications` row AND dispatches Expo push on its next tick — feed + push,
     delivered together. The `dedupe_key` UNIQUE makes it one push per parked
     invoice, ever. Trade vs. a direct feed insert: the feed entry lands on the
     next scheduler tick rather than instantly in the worker tx.
   - **NOTIFY-ON-PARK-ONLY (anti-spam invariant):** an intermediate retry (a
     non-null `next_attempt_at`) emits NOTHING. The owner hears exactly once —
     when there's nothing left to retry and they must act. `recordFailed`
     returns early before the notify when `nextAttemptAt !== null`.
   - Copy varies by `charge_purpose` via a pure `purposeLabel` helper (payg →
     "day program session", board-train → "Board & Train program",
     group-class → "group class enrollment", package/membership covered for
     totality). Both notifications deep-link `/account/invoices` (kind `invoice`,
     id = invoiceId; corrected in the §A Notifications Phase 2 amendment) and link
     the billed dog via `notification_dogs` when the invoice carries a `dog_id`.

3. **`credits-expiring` scheduled scan (`src/lib/enqueueCreditExpiryWarnings.ts`).**
   A 5th scheduler-tick phase (own tx, own log-and-swallow boundary). Per tick:
   resolve each location's `warning_lead_days` (per-location override →
   org-default → `DEFAULT_WARNING_LEAD_DAYS = 60`), compute that location's
   cutoff (`now + lead_days`), then scan LIVE, NON-EXHAUSTED, EXPIRING credit
   lots (`credit_ledger` purchase rows: `delta > 0`, `lot_id IS NULL`,
   `expires_at IS NOT NULL`, `expires_at > now()`, remaining > 0) whose
   `expires_at <= cutoff` for their location, joined to `dogs.owner_id`
   (staff-owned dogs excluded — no owner to notify). Enqueues one
   `credits-expiring` scheduled notification per lot, delivered by the next
   tick's Phase-1 dispatch. **DEDUP:** the `scheduled_notifications.dedupe_key`
   UNIQUE keyed `credits-expiring:<lotId>` makes the enqueue idempotent — a lot
   warned on one tick is NEVER re-enqueued on a later tick (the same ON CONFLICT
   DO NOTHING floor the booking-reminder scan uses). The reused live-lot
   predicate is the canonical one from `findLiveExpiringLots`.

4. **`resolveWarningLeadDays` (`creditExpirySettingsRepository`).** Sibling of
   `resolveExpiryWindowMonths`: per-location override → org-default →
   `DEFAULT_WARNING_LEAD_DAYS` (60), one-round-trip read. The field was stored
   since Phase 2 with no consumer; this is its reader.

5. **`GET /staff/invoices?parked` `[staff]` (`src/routes/staffInvoices.ts`).**
   The parked-invoice worklist. `requireStaff` (owner → 403); inline wire type
   (NOT portal-mirrored, matching `staffCreditExpiry`/`staffCancelWindow`).
   PARKED = `status='open'` AND `next_attempt_at IS NULL` — the single signal
   that covers BOTH a MAX-attempts park AND a first-attempt missing-card/customer
   park (which never reaches MAX). `invoicesRepository.findParked` accepts a
   `minAttempts` arg for forward-compat, but it is NOT the predicate's source of
   truth — `next_attempt_at IS NULL` is. `?parked` is REQUIRED — an unscoped
   list isn't in scope, so omitting it is a 400. Wire shape per row:
   `{ id, owner_id, amount_cents, status, purpose, dog_id, due_at,
   auto_charge_attempts }`; ordered by `due_at` ASC (longest-overdue first).

6. **Test coverage (`test/contracts/`).** 13 new tests, full suite
   **765/765 green** (at the P3 landing; later settle-harden + payment-failed-push
   raised it to 772): `invoice-auto-charge-worker.test.ts` +3 (payment-succeeded
   on success / payment-failed on PARK / NO notification on an intermediate
   retry — the anti-spam invariant), `credit-expiry-warnings.test.ts` (4:
   in-window enqueues once + second tick does NOT re-enqueue (dedup) /
   out-of-window not enqueued / `resolveWarningLeadDays` fallback chain /
   per-location override widens the window), `staff-invoices.test.ts` (3:
   parked-only filter / owner → 403 / missing `?parked` → 400). The
   `workers-tick` shape fixture grew the `creditExpiryWarnings` field.

**Amendment 2026-05-27 (Day 17 — Cloudflare R2 media surface lands).**
Day-17 ships the private R2 media flow specced in §C.2: presigned
upload/download, owner-scoped media rows + ownership-checked GETs, and
a sharp derivatives worker composed as the 4th phase of the scheduler
tick. Additive only — one new schema table + one new enum; no existing
wire shape changes.

1. **Schema (`schema.sql`).** New 49th table `media_derivative_jobs`
   (one row per `media_assets` row needing derivative processing;
   UNIQUE on `media_asset_id` for idempotent enqueue; partial index
   on `(created_at) WHERE status = 'pending'` for the worker scan;
   FK→`media_assets.id` ON DELETE CASCADE). New enum
   `media_derivative_job_status AS ENUM ('pending','processing',
'done','failed')`. The table is **append-only by nature** (no
   `expired_at`, excluded from `audit_capture`, included in
   `touch_updated_at`) — failed rows are parked, not deleted; status
   flips pending → processing → done | failed are the lifecycle.

2. **Routes (`src/routes/`).** Three new auth-gated routes plus
   one signed PUT-only catalog stub:
   - **`POST /uploads/sign`** → presigned R2 PUT URL + server-
     generated key (`{purpose}/{owner-or-staff-scope}/{uuid}.{ext}`),
     15-min TTL, content-type pinned in the SigV4 signature. No DB
     writes (pure URL signing); no Idempotency-Key. Wire shape:
     `{ url, headers, key, expires_at }`. Rejects content-type/
     purpose mismatches at 400 and byte-size > 25 MB at 400.
   - **`POST /media`** → verifies upload via `r2.headObject(key)`
     (422 `invalid_payload` with `{kind: 'media-upload-missing'}` if
     absent), INSERTs `media_assets`, enqueues
     `media_derivative_jobs` in the same `withMutation` tx, signs
     the response URL POST-commit. Idempotency-Key required; replay
     returns the same row + same job (no double insert).
   - **`GET /media/:id`** → owner-scoped (cross-tenant → 404, never
     403). Returns `{ id, purpose, kind, url, expires_at, blurhash,
width, height, duration_ms, derivatives: { label → url } }`.
     Base + all derivative URLs presigned with 5-min TTL — FE gets
     all sizes in one trip.
   - **`DELETE /media/:id`** → soft-expires the row. **R2 object
     retained** per the never-delete invariant; Day-20+ cleanup
     sweeps long-expired objects from the bucket.

3. **Day-17 scope cut (DOCUMENTED, NOT PERMANENT).** Owner uploads
   only today. Staff `report-photo`/`report-video` uploads return
   422 with `{kind: 'media-staff-upload-deferred'}` — the staff
   portal authoring path lands Day-19. The schema enum + R2 + the
   derivatives worker all support both purposes today; Day-19 adds
   the staff route arm + the `report_id → owner_id` join logic.

4. **R2 client seam (`src/lib/r2.ts`).** `R2Client` interface
   (`signPutUrl/signGetUrl/headObject/getObjectBytes/putObjectBytes`)
   - `defaultR2Client` (AWS SDK v3 via `@aws-sdk/client-s3` +
     `@aws-sdk/s3-request-presigner`, `region:'auto'`, R2 endpoint URL
     `https://<account_id>.r2.cloudflarestorage.com`). **No
     `deleteObject` method** — never-delete invariant enforced at the
     seam. Same DI shape as `StripeClient` (Day-14) and `ExpoPushClient`
     (Day-16); contract tests inject `_r2Stub.ts` (in-memory bucket
     Map + `seedObject/setNextHeadObjectMissing/throwOnNextPutObject`
     knobs).

5. **Derivatives worker (`src/workers/mediaDerivatives.ts`).**
   `runMediaDerivativesOnce(opts) → MediaDerivativesTickResult`
   composed as the 4th phase of `runSchedulerTickOnce` under the
   same `system:scheduler` actor. **NEW 3-tx-scope pattern**
   (deliberate deviation from Day-15/16's all-in-tx pattern):
   (a) **claim-tx** atomically `SELECT FOR UPDATE SKIP LOCKED +
UPDATE` flips `pending → processing` and commits immediately so
   the pg connection isn't held during sharp CPU work; (b)
   **out-of-tx processing** runs sharp pipeline
   (rotate→resize→webp at 200/600/1200) + blurhash + writes
   derivatives back to R2 under
   `derivative/<label>/<asset-id>/<uuid>.webp`; (c) **settle-tx**
   updates `media_assets.derivatives + width + height + blurhash`
   and `markDone`s the job. On any sharp/R2 failure in step 2 the
   settle-tx instead `markFailed`s with `last_error` captured.
   **Video deferred** — `kind='video'` short-circuits to a
   `failed-video` outcome; source stays usable at original size.

6. **`SchedulerTickResult` shape extension (additive).** Now
   `{ scheduledNotifications, invoiceAutoCharge, mediaDerivatives,
idempotencyKeysSwept }`. `mediaDerivatives:
{ scanned: number, results: MediaDerivativeAttemptResult[] }`.
   `MediaDerivativeAttemptResult` has a discriminated `outcome`:
   `'done' | 'failed-video' | 'failed-other'`.

7. **`POST /workers/tick` body shape (additive).** The tick result
   JSON now carries `mediaDerivatives`; consumers that picked the
   Day-16 keys forward (callers should be only pg_cron + tests)
   ignore the new key. The Day-16 log line gains
   `mediaDerivativesScanned: <number>`.

8. **New repositories.** `mediaAssetsRepository` (create / findById /
   setDerivatives / softExpire — `findById(id, runner=db)` so route
   GETs work without an open tx, mutations + worker pass their tx).
   `mediaDerivativeJobsRepository` (enqueue idempotent /
   lockDueForRun / markDone / markFailed / findByMediaAssetId —
   polymorphic-runner consistent). Both follow the Day-9b+ repo
   shape.

9. **`media_purpose` enum behavior pin.** All 5 arms remain valid
   per schema, but Day-17 the route accepts only 3 owner-side
   arms (`dog-profile`, `owner-avatar`, `message-attachment`).
   `report-photo` and `report-video` return 422 today; Day-19
   route arm flips them to 201. The wire shape contract doesn't
   change — both are still valid `media_purpose` values for any
   ROW that exists in `media_assets`.

10. **Dependencies added.** `@aws-sdk/client-s3` +
    `@aws-sdk/s3-request-presigner` (canonical R2 path —
    Cloudflare publishes no R2-specific SDK), `sharp` (libvips
    native bindings; ~7 MB platform-specific install — already in
    the Node container/local), `blurhash` (pure JS encoder; ~5 KB).
    No `ffmpeg` today — `kind='video'` parks the job until a later
    day adds the binary-distribution story. Pre-existing npm audit
    warnings (drizzle-orm + esbuild) are unchanged by Day-17 deps.

11. **Operational R2 setup (handoff to Day-20).** Cloudflare R2
    bucket per env (`nwa-media-dev` / `nwa-media`). 4 env vars
    per env: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
    `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. CORS: allow `PUT` +
    `GET` from the app origin (dev: `*`; prod: deployed host).
    Day-20 lifecycle rules: auto-expire `derivative/*` after 90 d;
    sweep `media_assets WHERE expired_at < now() - 30 d`'s
    `object_key` from the bucket.

12. **Test coverage (`test/contracts/`).** 24 new tests bringing
    the suite to **562/562 green** (538 prior + 24):
    `uploads-sign.test.ts` (6: image purpose happy / 3 image-
    accepting purposes / video→image-purpose 400 / image→video-
    purpose 400 / 25 MB cap / unknown enum), `media-routes.test.ts`
    (12: owner-avatar 201 + job enqueued / dog-profile ownership
    happy + 404 / missing R2 422 / report-photo 422 / staff 403 /
    bad dog_id combo 400 / GET signed URL + derivatives shape /
    cross-tenant 404 / unknown 404 / DELETE soft-expire + R2
    retained / idempotency replay → same row + same job),
    `media-derivatives-worker.test.ts` (5: empty queue / image →
    3 webp derivatives + blurhash + dims + real sharp decode
    roundtrip / video → parked failed-video / R2 putObject throws
    → parked failed-other / claim-atomicity status filter), and 1
    composition smoke in `scheduler-worker.test.ts`. **Live R2
    round-trip smoke deferred** — `.env` R2 creds still placeholder
    at sign-off; bucket provisioning + paste-credentials + smoke
    is a 5-min follow-up.

**Clarification 2026-05-28 (Day 18c — `POST`/`DELETE /device-tokens` wire
pin, no DDL).** §B's "Push & staff bookings" catalog listed the two paths
without pinning the request/response field names; the `device_tokens` table
(Day-16) was already in place. Pinned at Day 18c — the wire uses
client-friendly names mapped from the schema columns (same convention as
`payment_methods.exp_month`), so this is documentation of the silence, not a
breaking change:

- **`POST /device-tokens` `[auth, owner-only]`** — request body
  `{ token: string, platform: 'ios' | 'android' }` (`token` ↔ column
  `expo_push_token`). UPSERT against the partial-unique
  `device_tokens_uidx (owner_id, expo_push_token) WHERE expired_at IS NULL`:
  a re-register of a live token re-touches `platform` in place (preserving
  `created_at`), a previously-revoked token inserts a fresh live row.
  Returns 201 `{ id, owner_id, token, platform, registered_at }`
  (`registered_at` ↔ `created_at`, ISO-8601). Idempotency-Key required
  (`withMutation`).
- **`DELETE /device-tokens/:token` `[auth, owner-only]`** — soft-expire by
  token, owner-scoped. 204 on success; 404 when the token isn't a live row
  for this owner (missing + not-yours collapse to one 404,
  enumeration-defense). Idempotency-Key required.
- **Auth scope:** both owner-only; staff principals get 403. Staff device
  tokens are out of scope (no portal app yet) — future extension is a
  separate surface, not a widening of this route.

**Amendment 2026-05-28 (Day 19a — staff portal backend verbs land).** The §B
"Push & staff bookings" + "Reports" + "Messaging" + "Pending requests"
catalogs listed the staff verbs; Day-19a ships their backends. Additive —
no DDL, no change to existing owner-facing shapes.

- **Verb 1 — `GET /staff/requests?status=` `[staff]`** — cross-owner queue,
  emits `PendingRequestWire[]` (the owner read's shape, status-filtered,
  newest `submitted_at` first). Approve/deny shipped Day-12.
- **Verb 4 — bookings.** `GET /staff/bookings [staff]` → cross-owner
  `BookingWire[]` (live, non-cancelled, scheduled-asc). `POST /staff/
bookings/:id/confirm [staff]` → stamps `confirmed_at` only when NULL
  (idempotent; 409 cancelled), returns `BookingWire`. `POST /staff/bookings/
:id/cancel [staff]` → returns `BookingWire`; runs the SAME cancel txn as
  the owner self-cancel (schema `cancelBooking` is owner-OR-staff
  authorized — one transaction, identical forfeit/refund branching,
  cross-owner; *since 6.0.0-lg5.2 that branching is gone: every cancel returns
  the row's credits and moves no money, §T*). `POST /staff/bookings/:id/attendance [staff]` → body
  `{ dog_id, status: 'attended'|'no-show'|'excused' }`, sets
  `booking_dogs.attendance` + `checked_in_at` + `checked_in_by_staff_id`;
  **response `{ booking_id, dog_id, attendance, checked_in_at }`** (the §B
  BookingWire carries no per-dog attendance, so the verb returns the row it
  touched; 404 if the dog isn't on the booking's roster, 409 if cancelled).
- **Verb 3 — messaging.** `GET /staff/threads [staff]` → cross-owner
  `ThreadWire[]`. `POST /staff/threads/:id/messages [staff]` → body
  `{ text }`, INSERTs a `sender_kind='staff'` message, bumps
  `threads.last_message`/`last_message_at`, enqueues a `message-received`
  notification to the owner (`deep_link_path: /chat/:threadId`,
  `sender_staff_id` = actor). Returns 201 `MessageWire`. First message-WRITE
  path in the codebase.
- **Verb 2 — report authoring.** `POST /staff/reports [staff]` → base row
  (`dog_id, date, category, program, excerpt, full_text`, optional
  `trainer_staff_id` default = acting staff, `visit_count?`,
  `verdict_headline?`) + `results?` envelope + `content?` variant doc.
  **Content-by-program rule:** session programs (`private-lesson`,
  `boarding-session`, `board-train-session`, `group-class-session`) REQUIRE
  `content`; curriculum programs (`foundation`, `advanced`, `loose-leash`,
  `house-manners`, `cgc`) FORBID it (422; schema `reports_check` is the
  backstop). Optional `link_booking_id` back-links ONE booking's
  `session_report_id` (booking's lead dog must match). Enqueues a
  `report-published` notification (`deep_link_path:
  /report-card/:dogId?reportId=:reportId`, `dog_ids: [dog_id]`). Returns 201
  `ReportWire`. `PATCH /staff/reports/:id
[staff]` edits content fields (identity columns locked; no re-notify).
- **Still DEFERRED past 19a (→ 19b):** `report-photo`/`report-video` media
  POSTs remain 422 `media-staff-upload-deferred` (the staff-author media
  ownership rework wasn't built in 19a); and the group-class **multi-week**
  back-link + the `report_id`-vs-`session_report_id` distinction (only the
  single-booking `session_report_id` link landed).

**Amendment 2026-05-28 (Day 19b — staff portal web client + two cross-owner
reads + multi-week link land).** Additive — no DDL.

- **NEW `GET /staff/threads/:id/messages` `[staff]`** → cross-owner
  `MessageWire[]` for one thread (the reply verb needs the staffer to read
  the conversation first; the owner-side read is owner-scoped). 404 when the
  thread doesn't exist (checked via `threadsRepository.existsLive` — an empty
  live thread reads as `[]`, not 404). 403 for an owner principal.
- **NEW `GET /staff/dogs` `[staff]`** → cross-owner dog directory:
  `{ id, name, breed, owner_id, owner_name, profile_image_path? }[]`, ordered
  by name, owner-owned live dogs only (staff-owned school cats excluded). The
  four verbs reference dogs by UUID and the §B shapes carry no names; this is
  the portal's name resolution + the report-author dog picker. Unbounded — a
  Day-20 pagination item like the other `GET /staff/*` reads.
- **Multi-week report back-link (resolves the 19a deferral, per the
  group-class enrollment rule §C):** `POST /staff/reports` with a
  `link_booking_id` pointing at a **group-class** booking now propagates
  `session_report_id` to EVERY live weekly booking for that `(cohort, dog)`,
  not just the one. Non-group-class is unchanged (single booking). The other
  `bookings.report_id` FK is left **documented-open** (untouched); only
  `session_report_id` carries the staff-authored report linkage today.
- **Known contract gaps surfaced by the portal (candidate §A amendments, not
  yet changed):** `BookingWire` carries no `confirmed_at`, so a client can't
  show confirmation state (confirm stays idempotent); per-dog `attendance`
  isn't on any wire (the attendance verb returns only the row it touched).
- **Still DEFERRED (→ 19c):** the `report-photo`/`report-video` staff-author
  media arm (POSTs remain 422 `media-staff-upload-deferred`).

**Amendment 2026-05-29 (Day 19c — staff-author media arm lands; resolves the
19a/b deferral).** Additive — no DDL (the `media_purpose` enum + `media_assets`
schema already supported both purposes since Day-17). The Day-17 422
`media-staff-upload-deferred` is now gone.

- **`POST /media` staff arm.** A `[staff]` principal posting `report-photo` /
  `report-video` is now accepted: the route resolves `report_id →
report.dog_id → dogs.owner_id` and stamps THAT owner on the row
  (`created_by='staff'`), so the dog's owner reads it via the owner-scoped GET.
  `report_id` is required for those purposes; `dog_id` is derived (a
  client-supplied `dog_id` → 400). An OWNER posting `report-photo`/`-video` →
  403 (staff-authored), mirroring a STAFF posting an owner purpose → 403.
  Unknown/expired report → 404.
- **`GET` / `DELETE /media/:id` staff access.** A `[staff]` principal may now
  read + soft-expire ANY live media row (cross-owner trusted — the staff portal
  reads dogs/bookings/threads cross-owner; reviewing a report needs the dog's
  photos regardless of which owner authored them). An OWNER stays scoped to
  their own rows; a cross-tenant miss is a 404 (never reveal existence).
- **NEW `POST /media/upload` `[staff]` — the portal proxy.** The portal (a
  browser) POSTs the raw file bytes here and the SERVER streams them to R2,
  then records the row + enqueues the derivatives job; response is the same
  `MediaWire` (signed URL) as `POST /media`. Bytes ride in the request body
  (raw, read as a Buffer); `purpose` (`report-photo`|`report-video`) +
  `report_id` ride in the query string; `Content-Type` is the file's MIME;
  `Idempotency-Key` required. 25 MB cap; content-type/purpose mismatch → 400;
  staff-only (owner → 403). **Why a second upload path:** browsers are
  CORS-bound, so presign-direct (`POST /uploads/sign` + client PUT) would need
  a per-origin R2 bucket CORS rule + expose R2 to the browser. Proxying keeps
  R2 server-side (zero bucket config). Presign stays the **mobile** path
  (native clients aren't CORS-bound; direct upload avoids proxying large
  photos through the API). Report photos are small, so server-side bytes are
  cheap. NEW pattern vs the locked presign flow (flagged for promotion review).
- **Still open (carried forward, NOT this amendment):** report photos link via
  the `media_assets.report_id` FK only — they are not embedded into
  `reports.content`, so the owner app surfaces them only once a future
  owner-side "media-by-report" read (or content embedding) lands. `report-video`
  derivatives still park at the worker (Day-17 ffmpeg deferral).

**Amendment 2026-05-29 (report-author enhancements — post-19c, Allison-requested).**
Additive — no DDL. Deepens the portal's report-author form to capture the real
per-program criteria + auto visit number; resolves the carried-forward "thin
`{summary}` content placeholder" item.

- **NEW `GET /staff/dogs/:dogId/session-count?category=<service_category>` `[staff]`**
  → `{ count: number }` — the dog's PAST (status=`past`, non-cancelled) sessions
  in that category, dog on the `booking_dogs` roster (lead or additional),
  cross-owner. Powers the report author's auto visit number (the report being
  written = `count + 1`). 400 on a bad category enum; 403 for an owner principal.
  Repo: `bookingsRepository.countPastSessionsForDog`.
- **`POST /staff/reports` `results` envelope is now authored richly** (no wire
  change — the §B Report `results` shape was always the contract; the portal
  just authors it now instead of sending a `{summary}` stub). Curriculum
  programs send the scored skill grid (`results: { <skillKey>: { status, score }
}` where the portal derives `status`/`score` from a 5-attempt pass/fail tally,
  ≥4/5 ⇒ `pass` else `learning`) + `additional_skills_completed`; ALL programs
  may send `practice_at_home: [{ text }]` ("things to work on at home"). Session
  programs send their typed `content` variant doc (private-lesson handout /
  boarding+board-train journal / group-class weekly recap) — the real shapes the
  owner app's `to*Content` translators read, not a placeholder. `visit_count` is
  the auto value from the session-count read above.

**Amendment 2026-06-01 (Day 19d — real-mode completion + duplicate guards +
group-class display). Additive — no DDL.** Closes the mock-only owner-app holes
the Day-18b facade left as loud throws and adds two Allison-requested features.

1. **NEW `GET /invoices` `[auth]`** → the owner's billing **ledger**:
   `LedgerEntryWire[]`, newest first. One entry per completed/refunded `charge`
   - per open `invoice`, mapped to the FE `InvoiceEntry` kinds:
     `{ id, kind:'session'|'credit-pack'|'membership'|'payg',
status:'paid'|'open'|'refunded', amount_cents, date, dog_id?, category?,
mode? }`. Kind ← `charge.purpose`; dog/mode from `credit_ledger` (packages) or
     the linked booking; category falls back to a purpose-derived value when no
     booking. **No `payment` field** — `charges` carries no payment-method link
     (the FE renders no card chip). Staff → `[]`. Repo:
     `ledgerRepository.listForOwner`. (Owner-app `payInvoice` wires to the existing
     Day-15 `POST /invoices/:id/pay`, which charges the invoice's bound card.)
2. **Three new 422 duplicate-guard `ApiErrorCode`s** (typed `details.kind`,
   checked inside the create txn under the existing locks; cancelled rows never
   block, so re-book/re-request after cancel works):
   - `already_booked` (POST /bookings) — dog already has a live booking for this
     (category, Chicago day). `details:{kind, conflicts:[{dog_id,category,date}]}`.
   - `already_enrolled` (POST /enrollments) — dog already enrolled in the cohort
     (closes the Day-11 caveat). `details:{kind, cohort_id, dog_ids[]}`.
   - `already_requested` (POST /requests) — dog already has an OPEN
     (submitted/approved/awaiting-payment) request of this category.
     `details:{kind, category, dog_ids[]}`.
     FE narrows via `lib/bookingGate.ts` → `<BookingGateModal>` (booking/enroll) +
     a typed Alert (request flow).
     **Δ 2026-07-09 — scoped to residential:** the guard now fires ONLY for
     `board-and-train` / `boarding` (a dog can't have two overlapping multi-week
     stays in flight). **Private-lesson requests are EXEMPT and may stack** —
     they're short staff-scheduled slots and an owner may keep several pending.
3. **Booking wire grows `cohort_id?` + `group_class_name?` (group-class only).**
   `cohort_id` is the stable key the FE groups weekly sessions by (one
   event-style card per cohort + day, dogs stacked); `group_class_name` titles
   the card. Resolved in `wireManyBookings` via a batched cohort→class join
   (`cohortsRepository.resolveClassNamesByIds`). Absent on non-group bookings.
4. **No other new endpoints.** Real-mode group-class enroll + day-school direct
   booking use the EXISTING `POST /enrollments` (Day-11) + `POST /bookings`
   (Day-10); the FE gained typed repo verbs (`enrollInCohort`, `bookSessions`) +
   gate-422 recovery. Past tab reworked to per-dog reads.

**Amendment 2026-06-01 (Day 19e — announcement detail CTA). Additive — 3
nullable columns, no endpoint change.** Recent Updates became type-driven: one
generic `/announcement/[id]` detail screen renders any announcement (hero +
explanation + optional CTA button), replacing per-topic `/info/*` deep links.

1. **`announcements` grows `cta_label`, `cta_kind`, `cta_target`** (all
   nullable; DB CHECK `cta_kind IN ('enroll','route','external')` + an
   all-or-none CHECK so a CTA is fully present or fully absent). `deep_link_path`
   is unchanged and still drives the `report` card's direct link.
2. **`AnnouncementWire` grows `cta?: { label, kind, target }`** — a nested object
   so the three correlated fields travel as a unit (omitted when absent).
   `kind` discriminates `target`: `enroll` (target = `group_class_key`, → in-app
   `/booking-flow/group?class=`), `route` (target = an FE-allowlisted in-app
   path), `external` (target = https URL → in-app browser). The FE parses
   `kind`+`target` into a typed discriminated union at its wire boundary (the
   route allowlist + https check are enforced there — an unknown kind or
   off-allowlist route is rejected at parse time, never dispatched).
3. **No new endpoint.** `GET /announcements?location=` is unchanged; the CTA
   rides the existing list payload. Cache key/TTL unchanged (FLUSHALL after a
   re-seed, per the group-class catalog note).

**Amendment 2026-06-01 (Day 19e — event RSVP writes land; data-driven event
screen). Additive wire keys + the two specced RSVP endpoints implemented.**
The owner app's `/event/[id]` screen is now data-driven (renders any `events`
row), so a new event = a row + an announcement pointing at `/event/{id}`, never
a new screen. This required the §C `POST/DELETE /events/:id/rsvp` (long specced)
to actually ship.

1. **`EventWire` grows `spots_filled` (required) + `capacity?` (omit when NULL =
   uncapped).** `spots_filled` is a batched count of live `event_rsvp_dogs` over
   the event's live `event_rsvps`; both `GET /events` and `GET /events/:id` emit
   them so the screen can render the spots bar. `events.series_id` stays
   deferred. Additive — the prior FE ignored the keys.
2. **`POST /events/:id/rsvp` `[auth, owner]`** — body `{ dog_ids: uuid[] }` (1–5,
   distinct), Idempotency-Key required. Sets the owner's RSVP for the event to
   EXACTLY `dog_ids` (replace = expire the old RSVP + dogs, INSERT a fresh RSVP —
   the `event_rsvp_dogs` `(rsvp_id, dog_id)` PK forbids reusing a row for a
   re-added dog). Enforces `events.capacity` as a **soft cap for owner self-serve**
   under a per-event row lock (`live_dogs − owner_current + |dog_ids| > capacity`
   → 422 `event_full`); staff/portal may still exceed it (not a DB CHECK).
   Ownership-gated per dog (404, no cross-owner enumeration). Returns 200 +
   `EventRsvpWire`. Owner-only (staff → 403).
3. **`DELETE /events/:id/rsvp` `[auth, owner]`** — soft-expires the owner's live
   RSVP (+ dogs). Idempotent no-op when none. Idempotency-Key required. Returns
   200 `{ ok: true }`. Owner-only.
4. **New `ApiErrorCode`: `event_full` (422)** — joins the state-block 422 family.
5. **No cache.** Events aren't read-through cached, so the RSVP writes invalidate
   nothing.

**Amendment 2026-06-01 (Day 19e — messaging mark-read endpoint lands). No DDL.**
The owner app fires a mark-read on chat open, but `POST /threads/:id/read` was
never built — the real `messageRepository.markThreadRead` 404'd, and the chat
screen's mark-read effect retried it forever (infinite unhandled-rejection loop

- UI flashing). This ships the endpoint.

1. **`POST /threads/:id/read` `[auth, owner]`** — sets `read_at = now()` on the
   thread's live, unread, non-owner messages (exactly the §B `unread_count`
   set). Idempotent (Idempotency-Key required; re-running is a no-op once read),
   owner-scoped (`ownsThread`; staff/unknown/non-owned → 404, no enumeration),
   **204 No Content**. Repo: `messagesRepository.markThreadReadForOwner`.
2. **`POST /threads/:id/messages` `[auth, owner]`** — owner sends a message
   (`sender_kind='owner'`). INSERTs + bumps the thread preview
   (`bumpLastMessage`), idempotent, owner-scoped (staff/non-owned → 404), body
   `{ text }` (trimmed, 1–4000), **201 + the created `MessageWire`** (owner
   messages omit `sender_name`, per the existing §B convention). No
   notification — staff read owner messages via the portal (notifications are
   owner-scoped; no staff bell feed). Repo: `messagesRepository.createOwnerMessage`.
3. **No new table/column** — `messages.read_at` already exists; the mark-read +
   send are the missing write verbs over `messages`. The FE was also fixed: the
   chat mark-read effect fires once per thread open (no loop), `sendMessage` is
   now a real optimistic mutation (was local-only), and the open thread + list
   **poll** (`refetchInterval`) so staff replies appear without a refresh — true
   realtime (WebSocket/SSE) is a Day-20+ upgrade.
4. **"Is me" is keyed off `sender_name` absence**, not the owner id — the wire
   already omits `sender_name` only for owner messages, so the FE alignment
   works across mock + real (the old `=== 'owner-allison'` broke on real uuids).

## B. Per-entity wire shape (response JSON the Node API emits)

Shapes below are the contract. Field = exact JSON key the FE `toX()` reads
today (verbatim from the repo-extraction pass); only the noted deltas change.

**Dog** — `{ id, name, breed, age_months, profile_image_path, vaccines:[{id,name,expires_at,requirement_key?}], medications:[{id,name,dose,frequency}], feeding:{brand,amount,frequency,notes?}, special_notes, evaluation_status, boarding_enabled, is_alumni, evaluation_date?, completed_class_keys?, alumni_attendance_flagged_at?, field_overrides? }`

- Δ R7: `completed_class_keys` is server-derived (still emitted for FE compat).
- Δ R5: `age_months` is computed from `birthdate` server-side; FE unchanged.
- Δ 2026-05-19: optional `vet?:{ id, name, phone?, email?, address?, notes? }`
  resolved server-side from `dogs.primary_vet_id` (additive; the current FE has
  no vet UI and ignores the key until one exists). Editable via `PATCH
/dogs/:id { primary_vet_id }`.
- Δ 2026-05-22 (Day 9d): VaccineWire grew `id` (required) +
  `requirement_key?` (optional, omit-on-null). Forced by `PATCH/DELETE
/dogs/:id/vaccines/:vid` needing the id in the URL. Additive — FE
  ignores until it consumes. See §A "Amendment 2026-05-22".
- Δ 2026-06-17: `field_overrides?` — per-dog map of which optional dog-form
  sections this dog collects (`{ trainingGoals?, feeding?, medications?, notes?,
primaryVet?, otherVaccines? }`, each bool; omit when empty). Staff-set,
  backed by `dogs.field_overrides jsonb`. The **app-wide default** lives in
  `intake_field_settings` (one row per field key, staff-tunable from the portal;
  code falls back to `collected=true` for a missing row). The owner dog form
  shows the app default at sign-up and `default + per-dog overrides` on manage
  (FE merges via `resolveDogFieldVisibility`). Staff-editable only (not the
  owner). Additive — current FE consumes `field_overrides`; the app-wide default
  is a client const until a settings read endpoint lands.
- Δ 2026-07-14 (§J.3): `is_alumni` (required bool — DERIVED: all 5 live
  `dog_completed_programs` rows) + `alumni_attendance_flagged_at?`
  (omit-on-null ISO — the monthly attendance flag; staff clear it). Additive.

**Booking** — `{ id, dog_id, additional_dog_ids?, category, status, date, trainer?, duration_minutes?, notes?, session_report_id?, location?, cancelled_at?, cancel_forfeited?, cohort_id?, group_class_name? }`

- Δ 2026-06-01 (Day 19d): `cohort_id?` + `group_class_name?` — group-class only;
  the FE groups weekly sessions by `cohort_id` + day into one event-style card
  titled `group_class_name`. Additive; see §A "Amendment 2026-06-01".
- DB normalizes dogs into `booking_dogs`; API **denormalizes** back to
  `dog_id` (lead) + `additional_dog_ids[]` so the FE shape is unchanged.
- Δ: `status` is authoritative now (DB-driven), not advisory; the runtime
  `getSessionEndTime` bucketing can move server-side or stay in the service.
- Δ 2026-05-19: additive `location` (`location_key`), `cancelled_at`,
  `cancel_forfeited` (true = cancelled past the free-cancel window → no
  refund). All optional; existing FE `toBooking` ignores unknown keys.
- Δ 2026-05-20 (Day 5): runtime bucketing **server-side**, by category:
  day-school / day-care → the campus's `day.pickup_close_time` in
  America/Chicago, computed at read time; boarding / board-and-train →
  `pickup_at` (NULL = stay not yet approved → indefinite-upcoming until
  Day-12 sets it); group-class / private-lesson / evaluation →
  `scheduled_at + duration_minutes` with per-category fallback (50 / 60 /
  30 min). `view=upcoming|past` uses status `AND` end-time so the worker
  (Day-16) is allowed to lag without making reads wrong. `status='cancelled'`
  rows are excluded from both views. **Wire-shape nullability:** `location`,
  `cancelled_at`, `cancel_forfeited` are OMITTED when null/false (Day-4a
  optional convention); `cancel_forfeited` is always-emitted-as-boolean only
  when the booking is cancelled.
- Δ 2026-11-04 (wire 4.0.0-lg3.1): `scheduled_at` for **day-school / day-care**
  is the campus's `day.dropoff_open_time` on the date; no arrival time is
  asked, and `dropoff_time` left `POST /bookings`. The booking has no
  `pickup_at` for day programs — parents arrive when they arrive, and the
  booking is active until the campus's `day.pickup_close_time`. Both times
  are per campus, in `GET /settings`.
- Δ 2026-11-13 (wire 6.0.0-lg5.2, P21; §T): `cancel_forfeited` is `false` on
  every cancel (`true` only on a row cancelled before P21 inside the old
  48-hour window), and no route stamps `cancel_deadline_at`, so a new row omits
  it and an older row's instant is read by nothing. Every `dog_shares[]` entry
  carries `after_school` (her opt-in for that date), and a live share of an
  `upcoming` day session that holds a live debit carries `return_expires_at`,
  the date her credit would carry if it came back now. The wire's doc comments
  are the contract.

**PendingRequest** — `{ id, dog_id, additional_dog_ids?, category, submitted_at, preferred_dates:[iso], notes?:{per_dog?,joint?}, focus:{staff_preference?,descriptor_keys?}, length_weeks?, status, approved_at?, converted_booking_id? }`

- Δ 3.0.0: `location`, `payment` and `divert_reasons` are gone, with the
  day-program lane that wrote them (`src/contracts/wire.ts` is the full shape).

- Δ R1: gains `additional_dog_ids`. Δ R8: `focus` object replaces
  `focus_areas:string[]`. Δ: `notes` is the structured object (the mock's
  `toPendingNotes` lossy `{perDog:raw}` collapse is gone). Δ: real `status`.
- The FE `toPendingRequest` + `parseFocusTags` adapt to read the structured
  shape directly — this is a small, contained repo-layer change (acceptable;
  it's the _one_ place R1/R8 surface FE-side).
- Δ 2026-06-17: `focus.descriptor_keys: string[]` (multi-select staff-defined
  trait pills) replaced the single `comfort_level`. Used by private-lesson AND
  board-and-train intake. Keys resolve to labels against the org-wide
  `dog_descriptors` list (the staff portal's setting; FE const
  `STAFF_DOG_DESCRIPTORS` until a read endpoint lands). Backed by
  `pending_requests.descriptor_keys text[]`; the wire tag is `descriptor:<key>`.
  Stored keys are stable so relabeling a descriptor never orphans a pick; a key
  that no longer resolves is dropped at parse/display.

**Report** — base `{ id, dog_id, date, trainer?, category, program, excerpt, full_text, visit_count?, verdict_headline? }` + curriculum `{ results?, practice_at_home?, friends_today?, additional_skills_completed? }` + exactly one variant doc keyed by program: `private_lesson_content` | `boarding_session_content` | `board_train_session_content` | `group_class_session_content`. Sub-shapes per the existing `to*Content` translators (verbatim — `session_focus`, `check_in_date`, `week_number`, etc.). DB stores curriculum bits in `results` JSONB and the variant doc in `content` JSONB; the API rehydrates the named keys the FE expects.

**Thread** — `{ id, category, title, sub_text, participant:{id,name,role,image_path?}, related_dog_ids:[], last_message, last_message_at, unread_count }`

- Δ: `unread_count` is **derived** server-side (`messages.read_at IS NULL`,
  not sender=owner), never a stored mutable column.

**Message** — `{ id, thread_id, sender_id, sender_name?, text, sent_at, is_read }`

- DB has polymorphic `sender_kind`+`sender_owner_id|sender_staff_id`; API
  flattens to `sender_id` (+ `sender_name`) so the FE shape is unchanged.
  `is_read` derived from `read_at`.

**Credits** — `{ dog_id, school, daycare }` where `school`/`daycare` are the
**derived ledger balance** (`dog_credit_balance` view), not a stored counter.
FE `toCredits` unchanged (`school_credits`→`school` etc. — API emits the
`school`/`daycare` keys the view produces; confirm key naming at impl).

- Δ 2026-05-20 (Day 5): a dog with no `credit_ledger` rows yet emits the
  zero sentinel `{ dog_id, school: 0, daycare: 0 }` rather than 404; the
  API LEFT JOINs the view so a freshly-provisioned dog always answers.
- **Δ 2026-06-04 (location-scoped credits):** balances are now per-(dog, mode,
  **location**). Wire is `{ dog_id, location, school, daycare }`;
  `GET /dogs/:id/credits?location=<key>` takes a **required** `location` query
  param (the owner app passes its set location; missing/invalid → 400
  `bad_request`). `dog_credit_balance` groups by `(dog_id, mode, location)`;
  every `credit_ledger` row carries `location` (purchase → the chosen location,
  booking-debit → the booking's location, cancel-refund → the original debit's
  location); the booking balance advisory lock is per-(dog, mode, location)
  (from wire 3.0.0 it is per dog: `withDogLocks`, P12's two-campus race). The
  zero sentinel carries the queried `location`.
- **Δ 2026-06-18 (credit-expiry lot model):** credits now **expire** (supersedes
  the 2026-05-19 "never expire" decision). The wire gains `expiring_lots: [{
mode, remaining, expires_at }]` — the dog's LIVE expiring lots (count + lapse
  date, soonest first) so the app can warn "N credits expire on {date}".
  Never-expiring credits (single-day 1-credit packs, legacy/Gingr imports, the
  pool) are omitted from `expiring_lots` but still counted in `school`/`daycare`.
  `school`/`daycare` now reflect only LIVE lots (expired-lot credits excluded).
  Model: `credit_ledger` purchase rows are _lots_ with `expires_at` (NULL =
  never; >1-credit pack = purchase + a staff-tunable window, stamped once,
  non-retroactive); debits FIFO the soonest-expiry lot first (pool last) and
  carry `lot_id`; a free-window cancel refunds to the original lot if alive,
  else mints a fresh-window lot. (Phase 1 — window is a code-side 1yr default;
  Phase 2 makes it staff-tunable.)
- **Δ 2026-07-16:** the wire gains `warning_lead_days` (required int) — the
  resolved per-location staff-tuned expiry-warning lead (override →
  org-default → server default 60), so the app's "expiring soon" chip warns
  on the same window as the server's `credits-expiring` push. Additive; the
  FE falls back to its client-side 60-day default when absent (mock mode).

**DayCapacity** — `{ location, date:'YYYY-MM-DD', capacity_dogs, remaining_dogs }`.
*Δ 6.2.0 (P48; §V): every element also carries `after_school_capacity` and
`after_school_remaining`, the date's after-school places and the places still free.*
One cap per `(location, date)`, shared by day school and daycare (wire
4.0.0-lg3.1). The API applies the campus's rule: an open weekday in
`day.open_weekdays_list` gets `day.daily_capacity_dogs`, any other date 0, and a
live `day_capacity` row overrides either. Staff set a date with
`PUT /staff/day-capacity/:location/:date` and withdraw it with `DELETE`.

- `GET /availability?from=&to=&location=` emits one `DayCapacity` row per
  calendar date in `[from, to]` for the given `location`. The range cap follows
  `day.booking_horizon_months` (`availabilityMaxDates`, months × 31 + 1), so a
  window from today through the horizon's last date always fits; larger windows
  return 422 `invalid_payload`. Reversed bounds (`to < from`) also 422
  `invalid_payload`. A stale client's `mode=` is dropped, not refused.

- `remaining_dogs` = `capacity_dogs` minus every live client booking dog on that
  date at that campus, day school and daycare together, floored at 0.
  Allison's §6-batch decision #3, option C, approved 2026-08-24, as combined by
  4.0.0-lg3.1. Evaluations are not in the count yet (P10, P11).
  **`remaining_dogs` is ADVISORY**: it is read outside any booking lock, so a
  concurrent booking stales it. `dayCapacityRepository.assertCapacityWithinLock`
  inside the booking transaction stays authoritative and its 422
  `insufficient_capacity` is still the truth at write time — the field exists
  so a full day stops rendering open, not to replace the check. Its booked
  count is deliberately **uncached** (the `avail:{location}:*` range cache is
  invalidated by `day_capacity` writes only, so caching the count would
  reintroduce the same falsehood as staleness). Pinned by
  `test/contracts/availability.test.ts` and
  `test/contracts/day-capacity-combined.test.ts`.

**CreditPackage** (Δ 2026-05-20, Day 5) — `{ key, mode, credits, price_cents, label, is_popular }`.
`GET /credit-packages` filters to `active = true` server-side (retired packs
never surface). `key` (PK) replaces the FE's local `id` (e.g., `'school-8'`,
`'daycare-10'`). `price_cents: integer` — never dollars on the wire
(financial-amount convention; FE divides by 100 for display). `mode`
distinguishes school-only vs daycare-only packs. The FE `CreditsSheet`'s
local marketing `description` field is FE-only copy — no schema column;
revisit if marketing text proliferates. Ordering: `mode` ASC, `credits` ASC
(stable for snapshot tests).

- **Δ 2026-06-04 (per-location pricing):** packages are per-location — PK is
  composite `(key, location)`, so the same `key` carries a different
  `price_cents` per school. Wire gains `location`:
  `{ key, location, mode, credits, price_cents, label, is_popular }`.
  `GET /credit-packages?location=<key>` takes a **required** `location` query
  param; the purchase body gains `location` and resolves `(key, location)`.
- **Δ 2026-06-08 (effective-dated pricing; wire UNCHANGED):** `credit_packages`
  is now effective-dated, mirroring `service_rates` — surrogate `id` PK +
  `effective_from`/`effective_to` (NULL = open-ended current), UNIQUE
  `(key, location, effective_from)`. Repricing/retiring closes `effective_to` +
  inserts a new row (never edits a priced row); the `active` boolean is gone (the
  effective window is the retire switch). `GET /credit-packages` resolves the
  one live window per key at `today_in_chicago`, so the wire is unchanged. The
  `credit_ledger.package_key` composite FK is replaced by a single
  `package_id uuid REFERENCES credit_packages(id)` — a purchase records the exact
  priced version bought (immutable across later reprices). The purchase route's
  Stripe metadata carries `package_id` (load-bearing FK the async webhook stamps)
  alongside `package_key` (human-readable dashboard reconciliation).

**Enrollment** (Δ 2026-06-09) — `GET /enrollments` → one row per live (cohort,
dog) the owner is enrolled in, for the mobile "Currently enrolled" section:
`{ cohort_id, dog_id, class_key, class_name, location, start_date, weekly_time,
weeks, first_session_at, payment_status, can_withdraw }`. `payment_status ∈
'paid' | 'pay-later' | 'pending'` (derived: a succeeded charge → paid; else an
open invoice → pay-later; else pending). `can_withdraw: boolean` = the first
session hasn't started (the self-serve withdraw window; the withdraw verb
re-checks it under the cohort lock). `start_date`/`first_session_at` are ISO
timestamptz; `weekly_time: string | null`.

**Rate** (Δ 2026-05-20, Day 5) — `{ category, location, amount_cents, unit,
effective_from, note? }`. `GET /rates?category=&location=` resolves the
single active row for the (category, location) pair, preferring a
location-specific row (`service_rates.location = $loc`) over a null-location
row (applies-to-all). "Active" = `effective_from <= today_in_chicago AND
(effective_to IS NULL OR today_in_chicago < effective_to)`. 404 if no rate
matches. `category: ServiceCategory`. `location: location_key | null` —
emitted as `null` (not omitted) so the FE distinguishes "no specific
location" from absence. `amount_cents: integer`. `unit ∈ 'per-day' |
'per-night' | 'per-session' | 'per-week' | 'flat'`. `effective_from:
'YYYY-MM-DD'`. `note?: string` — staff-facing context; omit when null/
empty. Both query params required (`category` always; `location` may be
the literal string `'null'` to force the all-locations match — TBD if a
client needs that; default semantics emit the best match for the location
given). The FE has no current shape for this — the rate is consumed by
booking-flow review screens (Day 18+).

**GroupClass** (Δ 2026-05-20, Day 6a) — `{ key, name, weeks,
price_per_dog_cents, capacity, age_range?, description, enrollment_type }`.
`price_per_dog_cents: integer` — cents on the wire (financial-amount
convention, matches `Booking` / `Rate` / `CreditPackage`); replaces the
FE's local `price_per_dog: number` (dollars). FE adapts on Day 18 (one-line
divide-by-100 for display). `key: GroupClassKey`. `enrollment_type ∈ 'open' |
'cohort'`. **Prereqs are NOT carried on the class** — fetch via
`GET /dogs/:id/group-eligibility?class=<key>` (R7 server-derived). Day-6a
amendment dropped the singular `prereq_class_key` from the schema in favor
of the `class_prereq_options` join (see §A amendment block). Ordering:
enum-natural (`puppy`, `manners-1`, `manners-2`, future additions in
`group_class_key` declaration order). Optional-omit on `age_range?`.

**Cohort** (Δ 2026-05-20, Day 6a) — `{ id, class_key, location,
start_date, end_date?, weekly_time, weeks, capacity, filled }`. Additive
`capacity: integer` (per-cohort snapshot from `group_classes.capacity` at
cohort creation — server is source of truth in case a future cohort runs
at a custom cap). `start_date` / `end_date` emit ISO timestamptz.
`weekly_time: string` is a display-friendly label (e.g., `"6:00 PM"`);
time-of-day source of truth remains `start_date`. Ordering: `start_date`
ASC. FE's current `toCohort` reads everything except `capacity` — adding
`capacity` is additive (unknown keys ignored on the FE side).

**GroupEligibility** (Δ 2026-05-20, Day 6a, NEW) — `{ class_key, eligible:
boolean, missing_prereq_options? }` where `missing_prereq_options:
GroupClassKey[]` is the OR-list the dog could complete to unlock the class.
`GET /dogs/:id/group-eligibility?class=<key>`. Owner-scoped (dog ownership-
checked, 404 same response as not-yours / not-found so ids don't enumerate).
Logic: walk live `class_prereq_options` for the target class; if zero
options or the dog has any matching live `dog_completed_classes` row,
`eligible: true` and the key is omitted. If options exist and none match,
`eligible: false` and `missing_prereq_options` emits the live OR-list
(sorted by `group_class_key` enum declaration order for snapshot
stability). R7 (server-derived eligibility) holds; this is the wire shape
that operationalizes it.

**User/owner, Event, EventRsvp, Notification, Announcement, PaymentMethod**:
wire keys exactly as the current `toX()` translators read them (see the
repo-extraction digest for the verbatim per-key maps). No shape changes
beyond R5 (absolute dates) and R6 (uuid ids). Δ 2026-06-01 (Day 19e):
**Announcement** grew `cta?: { label, kind, target }`; **Event** grew
`spots_filled` + `capacity?` (additive; see §A "Amendment 2026-06-01 (Day
19e)"). Δ 2026-07-25 (Notifications Phase 3): **Notification** is now a
contract-guarded shape — `NotificationWire` (+ the `NotificationListResponse` /
`UnreadCountResponse` envelopes, `NotificationPushData`, and the
`NotificationDeepLink` / `deepLinkToPath` deep-link vocabulary) live in `wire.ts`
v1.1.0, not hand-mirrored per-repo; see §A "Amendment 2026-07-25". Δ 9.3.0-pre.5
(item 82): **Announcement** grew `location?` (the row's `target_location`, omitted
when school-wide), and staff read `StaffAnnouncementWire` (§C). Δ 9.3.0-pre.8
(item 66): **Announcement** grew `signup?: { state, capacity? }` (omitted when the
row takes no sign-up), and `StaffAnnouncementWire` grew `created_by_staff_id?` and
`signup?` with its counts (§C).

## C. Mutation / endpoint surface

The complete Node API surface (~70 endpoints / 12 resources), derived from
every repository + service method + the 4 portal verbs + auth. Transaction
boundaries are in `schema.sql` (bottom) and `BACKEND-ARCHITECTURE.md §5`.

**Conventions:** every route requires a valid Supabase JWT. Unmarked =
**authenticated owner, auto-scoped to their own data** (Node middleware, not
RLS). **[staff]** = `role:staff` (the minimum staff portal). **[$]** marks a payment endpoint — **built from day one**, Stripe **test-mode** keys in dev/staging and **live** keys in prod (env split); `payments_enabled` is a runtime kill switch only, never a launch-scoping/deferral device. **[public]** = unauthenticated but
signature-verified. The FE's `src/repositories/*` swap from mock-JSON reads to
`fetch` against these — services/hooks/screens do not change. **Every mutating
request carries an `Idempotency-Key` header (client UUID)** — the API replays
the stored response on retry (`idempotency_keys`); transport concern,
invisible to the repository layer.

**Identity / session**

- `GET /health` [public] · `GET /health/watchdog` [public] — Day-20 scheduler + pager watchdog for an external uptime monitor; 503 on a stale, absent, unparseable, UNREADABLE, or FUTURE-dated tick heartbeat / a failing pager / sustained LOST deliveries / sustained dropped alarms / a tripped pager circuit breaker / no pager in production / PARKED scheduled notifications (2026-09-03, body leaf `parked_total`) / a scheduled-notification QUEUE that has not delivered — STALE for 10 minutes, ABSENT, UNPARSEABLE, or FUTURE-dated (2026-09-03 A2.1 as repaired by A3.1–A3.3 and A4 (iii), body leaf `queue_ok_at` — the systemic branch or a phase-1 throw, neither of which reaches any other condition; all four gated on a heartbeat that is recorded and fresh, because on a STOPPED scheduler the sentence would point at a phase alarm that cannot exist), each with its own entry in the body's `reasons` array. Deliberately separate from `/health`, which `railway.json` uses as the deploy healthcheck. Not in `wire.ts` (no client generates it) · `POST /auth/webhook` [public, signed] — Supabase "user created" → upsert mirror row
- `GET /me` [auth] — owner|staff profile + mirror row · `PATCH /me` — profile / emergency contact / notification prefs

**Dogs**

- `GET /dogs` · `GET /dogs/:id` · `POST /dogs` · `PATCH /dogs/:id` · `DELETE /dogs/:id`
- `POST /dogs/:id/evaluation` — schedule eval
- `GET|POST /dogs/:id/vaccines` · `PATCH|DELETE /dogs/:id/vaccines/:vid` — POST/PATCH may set `requirement_key` (satisfies a gating vaccine)
- `GET /vets?q=` — list / typeahead search (create-flow searches this FIRST to avoid dupes) · `GET /vets/:id`
- `POST /vets` [auth] — owner create-if-missing ("my vet isn't listed"); `source='app'`. `PATCH /vets/:id` · `DELETE /vets/:id` **[staff]** only — a vet row is shared across many owners' dogs; one owner must not rename/expire it. Expiring a vet referenced by live dogs is API-blocked.
- `dogs.primary_vet_id` set via `POST /dogs` or `PATCH /dogs/:id`; the vet is resolved onto the Dog read so staff can call to confirm vaccines. Curated ~50 preloaded with `source='seed'`.
- `GET /required-vaccines` — gating catalog (`key,label,gates_categories[]`); FE shows which are missing/expired before a gated booking
- `GET|POST /dogs/:id/medications` · `PATCH|DELETE /dogs/:id/medications/:mid`
- `PUT /dogs/:id/feeding` (1:1)

**Bookings**

- `GET /bookings?view=upcoming|past` — runtime-bucketed by session end-time
- `GET /bookings/up-next` · `GET /bookings/:id` · `GET /dogs/:id/bookings?view=`
- `POST /bookings` — book Day School/Care (multi-dog body; credit-debit txn). Credits only (wire 4.0.0): short is 422 `insufficient_credits`, and no booking moves money. Since 6.0.0-lg5.2 the body takes the after-school opt-in, `after_school` (dog → dates), counted per date against `day.after_school_capacity_count` (422 `after_school_full`); §T.
- `POST /bookings/:id/dogs/:dogId/after-school/remove` — **6.2.0** (P48; §V) — takes one dog's after-school off a booked day-school session; 200 `BookingWire`; moves no credit and no money.
- `POST /bookings/:id/cancel` — cancel; every credit the row debited comes back, nothing is forfeited and no money moves (6.0.0-lg5.2, P21; the Day-13 forfeit and money-back branches are gone, §T); group-class returns 422 (cohort-withdraw is a separate verb)
- `POST /staff/owners/:id/booking-orders` [staff, idempotent] · `POST /staff/owners/:id/booking-orders/check` [staff] — **9.3.0-pre.6** (items 85 and 60; §X) — book day school and day care for the family `:id`, spending her credits as her own order does; an owner or manager may book over a full open day
- `POST /staff/bookings/:id/rebook` [staff, idempotent] · `POST /staff/bookings/:id/rebook/check` [staff] — **9.3.0-pre.6** (§X) — change one upcoming day session (day, campus, program, after-school) as cancel plus book, in one transaction
- ~~`GET /staff/cancel-window` [staff] · `PATCH /staff/cancel-window/:category` [staff]~~ — **removed at 6.0.0-lg5.2** (P21, M5.08): both are 404, `cancel_window_settings` is dropped, and no route stamps `cancel_deadline_at`. The cancellation settings are the `cxl` settings domain, `GET|PATCH /staff/settings/cxl` (§T).

**Pending requests**

- `GET /requests?status=` · `GET /requests/:id`
- `POST /requests` (lead+dogs, preferred_dates, notes{per,joint}, focus, length_weeks) · `PATCH /requests/:id` (preferred_dates/notes/focus/length_weeks only) · `POST /requests/:id/cancel`
- `GET /staff/requests?status=submitted` [staff] — portal queue
- `POST /staff/requests/:id/approve` [staff] — **portal verb 1**, txn: request→converted + create booking(+booking_dogs) + converted_booking_id + booking-confirmed notification
- `POST /staff/requests/:id/deny` [staff]

**Availability & credits**

- `GET /availability?from=&to=&location=` — per-campus capacity (the campus's rule, server-side)
- `PUT` / `DELETE /staff/day-capacity/:location/:date` [staff] — one date's cap (4.0.0-lg3.1)
- `GET /staff/payments/pending` [staff] · `POST /staff/orders/:id/cancel` [staff, idempotent] — pending orders past `pay.processing_hold_max_minutes`, and *Cancel order* (4.0.0-lg3.2, §P)
- `GET /dogs/:id/credits` — ledger balance per mode · `GET /credit-packages`
- `POST /credit-purchases` [$] — Stripe charge → credit_ledger
- `GET /rates?category=&location=` — current effective `service_rates` (effective-dated; the API resolves the active window)

**Agreements (waivers)**

- `GET /agreements` — required docs + whether the owner has signed the current version (per category)
- `POST /agreements/:key/sign` — record an `agreement_signatures` row at `current_version` (gates bookings until signed)

**Group classes**

- `GET /group-classes` · `GET /group-classes/:key` · `GET /group-classes/:key/cohorts` · `GET /cohorts/:id`
- `GET /staff/cohorts/:id` [staff] — a run and its weeks · `PATCH /staff/class-meetings/:id` [staff, idempotent] — one week's place, what we learned, homework and links (9.3.0-pre.4, her #110)
- `GET /dogs/:id/group-eligibility?class=` — server-derived prereq (R7)
- `POST /enrollments` [gated for pay-now] — txn: lock cohort → capacity assert → N×M bookings → fill bump

**Reports**

- `GET /dogs/:id/reports` · `GET /reports/:id` (staff branch since 1.13.0/2.3b: a staff principal reads any LIVE report cross-owner, byte-identical to the owner read) · `GET /dogs/:id/reports/latest` · `GET /dogs/:id/reports/resolve?reportId=&program=`
- `POST /staff/reports` [staff] — **portal verb 2**, base + results|content by program; links bookings.report_id/session_report_id · `PATCH /staff/reports/:id` [staff] · `GET /staff/reports?dog_id=` [staff] — 2.3b, dog_id REQUIRED (WC-A5; unscoped 400s), program/category filters · `DELETE /staff/reports/:id` [staff] — 2.3b, 204, soft-expire via reports.expired_at; Δ 2026-08-25 (1.13.0 fix round) the SAME transaction also soft-hides the owner's `report-published` notification for that report (`notifications.dismissed_at`, matched on `deep_link_kind='report'` + `deep_link_id`, owner-scoped) — otherwise the bell entry and the already-delivered push survive as a dead deep link. The owner is resolved WITHOUT the `live(dogs)` filter (`dogsRepository.findOwnerIdAnyInTx`): a soft-expired dog still names its owner, and soft-expire cascades to nothing, so the live-filtered lookup made this a silent no-op for exactly the reports whose dog had been removed (fix round 2)
- `GET /staff/dogs` [staff] — cross-owner dog directory (Day-19b) · `GET /staff/dogs/:dogId/session-count?category=` [staff] — past-session count for the report author's auto visit number (post-19c)

**Messaging**

- `GET /threads` · `GET /threads/:id` · `GET /threads/:id/messages`
- `POST /threads` (new — still deferred) · `POST /threads/:id/messages` — **built Day-19e** (owner send, sender_kind=owner; 201) · `POST /threads/:id/read` — **built Day-19e** (sets read_at; idempotent; owner-only; 204)
- `GET /staff/threads` [staff] · `POST /staff/threads/:id/messages` [staff] — **portal verb 3** (sender_kind=staff)

**Events**

- `GET /events` · `GET /events/:id` · `GET /events/rsvps` — **Day-19e**: `GET` wire grew `spots_filled` + `capacity?` (data-driven `/event/[id]` screen)
- `POST /events/:id/rsvp` · `DELETE /events/:id/rsvp` — **built Day-19e** (idempotent; soft cap → 422 `event_full`; owner-only) · `GET /dogs/:id/event-attendance` still deferred (no consumer)

**Notifications & announcements**

- `GET /notifications` · `GET /notifications/unread-count` · `POST /notifications/:id/read` · `POST /notifications/read-all` · `DELETE /notifications/:id` — **Notifications Phase 1 (2026-07-24)**: the three mutation verbs are owner-only, idempotent, bodyless **204**. `:id/read` / `read-all` set `read_at` (a read row stays in the feed, flagged `is_read`, and drops from `unread-count`); `DELETE` is a **soft-tombstone** (`dismissed_at`) — the row is retained for audit but filtered out of the feed + unread-count. 0-affected-rows (not-yours/unknown/staff) → 404; `read-all` for staff is a 204 no-op. See §A Amendment 2026-07-24.
- `GET /announcements?location=` — every live row to every caller, family or staff: a bare read is never narrowed to a family's campus (9.3.0-pre.5, item 82, ruling 1 of `designs/o-announce-signup.md`). A row marked for a campus carries `location` (its `target_location`; omitted when school-wide). Cached 300 s under `ann:v{gen}:{location|all}`; every staff write bumps `ann:gen` after its commit, so the next read sees it (a lost bump is alarmed and bounded by the TTL, never retried).
- `GET /staff/announcements?state=live|removed` [staff] · `POST /staff/announcements` [staff] · `PATCH /staff/announcements/:id` [staff] · `DELETE /staff/announcements/:id` [staff] — **9.3.0-pre.5 (item 82)**, any staff role, `Idempotency-Key` on each write. `POST` publishes now (201 `StaffAnnouncementWire`); categories urgent, team, class, event, promo (never `report`); a button is `enroll` (a class the catalog holds) or `external` (an https address), never `route`; no `deep_link_path`. `PATCH` changes only the keys sent, on a live row (a removed row is 404); `body: null` and `cta: null` clear; the audit trigger keeps the replaced row with the editor. `DELETE` is a soft remove (`expired_at`), 200 `{ id, removed_at }`; a second `DELETE` answers the first `removed_at`; nothing is hard-deleted and there is no restore. The staff read is uncached: `live` in the family's order, `removed` newest removal first; each row adds `target_location` (null = both campuses), `is_pinned`, `created_at`, and `removed_at` on a removed row.
- Sign-ups, **9.3.0-pre.8 (item 66; migration M5.42; `designs/o-announce-signup.md` §2.6-§2.10)**. A Class or Event announcement with no `deep_link_path` may take sign-ups (`announcements.signup_state` none|open|closed, `signup_capacity` 1-500 dogs or NULL = no limit; `announcements_signup_kind_check` is the floor under the routes' 400). A sign-up is a list for staff: it charges nothing, spends no credit, holds no class seat and is not an enrolment. Every count passes one live rule: the `announcement_signups` row, its dog and its owner live (a dog removed from her account leaves every count at once).
  - The family read's row carries `signup: { state, capacity? }` (omitted when it takes none); it is cached with the row, and only a staff write changes it. The staff rows add `created_by_staff_id` (who posted it; omitted on a row posted before M5.42) and `signup: { state, capacity?, dogs_signed_up, families }`.
  - `POST /staff/announcements` takes `signup: { state: open|closed, capacity: 1..500|null }` (Class or Event only, else 400) and stamps `created_by_staff_id`. `PATCH` takes `signup` with only the keys sent (a capacity edit never reopens it; on a row with none it adds one, open and unlimited unless sent) or `signup: null` to remove it; a capacity below the count is allowed and removes nobody. A category change away from Class/Event while it takes sign-ups is 400. While anyone is signed up, `signup: null` is **409 `conflict`** (close it instead) and so is a `target_location` that changes to one campus (widening to both, or re-sending the campus it holds, is not refused). `PATCH` and `DELETE` take the announcement's row lock (`lockAnnouncement`) first and read the count under it.
  - `GET /staff/announcements/:id/signups` [staff] — any staff role, a removed announcement too: `StaffAnnouncementSignupListWire`, families in the order of their earliest counted dog (name, home campus, dogs, `signed_up_at`); `state: 'none'` when it takes none; 404 for an unknown id. Read fresh.
  - `GET /announcements/:id/signup` · `POST /announcements/:id/signup` · `DELETE /announcements/:id/signup` [owner; staff 403] — her status (`AnnouncementSignupStatusWire`: the live count, `full`, `mine`), read fresh and never cached; 404 when the announcement is unknown, removed or takes no sign-up. `POST { dog_ids }` (1-10, distinct, each a live dog of hers; not hers and not existing are one 404) + `Idempotency-Key` REPLACES her dogs: dropped dogs' rows expire, kept dogs keep `signed_up_at`. Under the announcement's row lock: a change that only removes dogs is always allowed; one that adds a dog is 422 `signup_closed` when closed and 422 `signup_full` when live dogs − hers + requested > capacity. `DELETE` + key withdraws her (200 `{ ok: true }`) whatever the announcement's state, removed included; a no-op when she has none; 404 only for an id that never existed. A family's sign-up never bumps the announcements cache.

**Payments** [$] — built day one; Stripe **test mode** in dev/staging, **live** in prod (env split)

- `GET /payment-methods` · `POST /payment-methods/setup-intent` · `POST /payment-methods` · `PATCH /payment-methods/:id` (default) · `DELETE /payment-methods/:id` — **Day 14**: setup-intent + PATCH default + DELETE soft-expire (post-commit Stripe detach); **Day 15**: `POST /payment-methods` is the `setup_intent.succeeded` webhook target that writes the row (no synchronous client POST today)
- `POST /credit-packages/:key/purchase` [$] — Day 14. Synchronous-confirm
  PaymentIntent against stored card; writes `charges` + `credit_ledger`
  purchase grant in one tx when Stripe returns `succeeded`. 3DS / async
  paths return `client_secret` and let the Day-15 webhook reconcile.
  **Δ 2026-07-14**: optional body `quantity` (int 1–100, default 1) buys N
  units of the package in ONE charge / ONE ledger lot (`amount = N ×
  price_cents`, `delta = N × credits`; expiry keys off the TOTAL, so N > 1
  of the never-expiring single-day pack gets the multi-credit window).
  PI metadata `credits` carries the total (webhook reconcile needs no
  quantity awareness); `quantity` rides along for dashboard readability.
  Powers the app's "choose your own amount" wheel (N × single-day pack).
- `GET /charges` · `GET|POST /memberships` · `DELETE /memberships/:id` —
  **§J.1 BUILT 2026-07-14**: `POST /memberships` `{dog_id, package_key,
  location, term_months(3|6|9|12), payment_method_id}` [$, idempotent] —
  month-1 charges SYNCHRONOUSLY (non-succeeded intent ⇒ the intent is RESOLVED
  and `payment_failed`/**402** answered — `422` here was always wrong,
  `errors.ts:101` maps `payment_failed` to 402, corrected MR-A1.6.1; since
  §N.1 an un-cancellable `processing` intent is RECORDED before that answer and
  the webhook adjudicates it; no async-reconcile arm for creation — v1 limit);
  creates the active
  membership + the month's `membership-grant` lot (`expires_at =
  current_period_end`, alumni NULL). `GET` lists the owner's; `DELETE`
  cancels (status flip; granted lots stay). Renewals are self-billed:
  the scheduler ROLL phase opens each later month as a card-backed
  `invoices` row (`purpose='membership'`, `membership_id`) and
  `settleInvoiceCharge` grants on the winning settle. Term hard stop =
  billed-period COUNT (1 sync + membership invoices), not a date compare.
  Δ 2026-07-16: one ACTIVE membership per (dog, mode) — 409 pre-charge,
  advisory-locked in-tx re-check (race loser refunded, wire +=
  `charge_refunded`), partial unique index floor; the roll skips any
  membership with an open invoice (unpaid month freezes, late settle
  re-aligns — see Amendment 2026-07-16).
- `POST /staff/memberships/:id/pause` · `POST /staff/memberships/:id/resume`
  [staff] — §J.1 staff-mediated pause. Resume shifts `current_period_end` +
  `ends_at` forward by the pause gap (the clock stops while paused).
- `GET|POST /staff/dogs/:dogId/completed-programs` ·
  `DELETE /staff/dogs/:dogId/completed-programs/:program` ·
  `POST /staff/dogs/:dogId/clear-alumni-flag` [staff] — §J.3. Recording the
  5th program = became-alumni ⇒ `clearExpiryForDog` (live lots → NULL).
  The DELETE does NOT re-stamp lot expiries (documented in the route).
- `POST /webhooks/stripe` [public, signed] — **Day 15** — receives `payment_intent.succeeded`/`.payment_failed`/`setup_intent.succeeded`/`charge.refund.updated`. Dedupes via `stripe_events` table; runs under `system:stripe-webhook` actor. Other event types collapse to `unhandled`+200 (future-proof). *Δ 6.0.0 (P22; §U): it also receives `refund.updated`, `refund.failed` and `charge.refunded`; each refund arm retrieves the refund live (`charge.refunded` lists the PaymentIntent's refunds) and applies Stripe's live status, never the event's, through the one apply function under the charge lock. `refund.created` is still `unhandled`.*
- `GET /invoices` · `POST /invoices/:id/pay` [$] — **Day 15** for `POST /pay` (pay-later settlement; rides the order engine since 4.0.0-lg3.2, §P). `GET /invoices` deferred to Day-19 staff portal (no current FE consumer; `invoicesRepository.findOpenByOwner` is ready when needed).
- `POST /invoices/:id/pay-in-person` — **Notifications Phase 4c (2026-07-27, R3)**: owner elects cash/check at drop-off. Charges nothing — flips `invoices.payment_expected` → 'in-person' + enqueues the `payment-due` reminder (~1h before the linked booking's drop-off, else the invoice's `due_at`; past → now) in one tx. Bodyless 204; repeat under a new key → 409. See §A Amendment 2026-07-27 (Phase 4c).
- `POST /requests/:id/confirm-payment` — **Day 15** — B&T `approved-awaiting-payment` → `converted`. Server-authoritative pricing via `lib/boardTrainPricing.ts`. Pay-now (charges row + booking) or pay-later (open invoice + booking).
- `GET /refunds` — refund history; refunds are created by the cancel txn (`POST /bookings/:id/cancel`), not a direct client endpoint. Past the `cancel_deadline_at` window the booking is `cancel_forfeited` (no refund); within it → credit `cancel-refund` (credit bookings) or a `refunds` row + Stripe refund (money bookings). **Day 14**: cancel route's money-back branch now fires `stripe.createRefund` post-commit (Day-13 stubbed the seam). *Δ 6.0.0-lg5.2 (P21; §T): superseded. No booking cancel forfeits, writes a `refunds` row or calls Stripe; every credit comes back as a `settlement-return` (§S). The one refund a cancel still causes is a pending row's whole-order cancel, where the engine refunds a top-up that won no seat (F4, §P).* *Δ 6.0.0 (P22; §U; DECISIONS 274(d)): `GET /refunds` does not exist. Run on 2026-11-13 against a real server instance (the production entry `src/index.ts` on the test database) with an owner principal, it answered 404 `Route GET:/refunds not found`, Fastify's own not-found answer. Money goes back only when a staff member chooses it, through `POST /staff/refunds` (§U); the owner app reads a refund only as its invoices and balance show it.*
- `POST /workers/tick` [public, signed] — **Day 16** — production scheduler trigger. Bearer secret (`SCHEDULER_WEBHOOK_SECRET`) compared constant-time; pg_cron + pg_net signs into this. Runs `runSchedulerTickOnce` (**13 phases, one result field each on `SchedulerTickResult`** — corrected 2026-08-25, D20-A3 §L5; this line said 7, frozen at §J 2026-07-14, and the Day-20 design said 9; P15 added the order sweeper): `scheduled_notifications` claim + dispatch / §J.1 membership roll / invoice-attempt verify / capture reconciler / order sweeper / duplicate-refund retry / invoice auto-charge / media-derivatives / credits-expiring scan / §J.3 alumni-attendance monthly scan / invoice-overdue scan / card-expiry scan / `idempotency_keys` TTL sweep. The tick's Railway completion log line carries every phase's counters as of the same date (it carried five, omitting both money phases — DISCREPANCIES NOTE-39). Worker runs under `system:scheduler` actor. *Δ 6.0.0 (P22; §U): the duplicate-refund retry phase is the whole refund sweep now, and phase 4b, the unfinished-claim alarm (`unfinishedStripeEvents`), is new; the completion line gains `duplicateRefundRetryPolled`, `duplicateRefundRetryLookedUp`, `duplicateRefundRetryRefused`, `duplicateRefundRetryEndedFailed`, `duplicateRefundRetryAbandonedAwaitingStripe`, `duplicateRefundRetryAbandonedFailedExceedsOwed` and `stripeEventsUnfinished`. The count above was already stale: `SchedulerTickResult` holds nine phase fields today (`scheduledNotifications`, `cardExpiry`, `captureReconciler`, `orderSweeper`, `duplicateRefundRetry`, `unfinishedStripeEvents`, `mediaDerivatives`, `creditExpiryWarnings`, `idempotencyKeysSwept`).*

> `scheduled_notifications` + `media_derivative_jobs` are server-internal
> worker queues — no client endpoints; the worker emits pushes /
> `notifications` rows + processes media derivatives on each tick.

**Media** [auth] — **Day 17** — private R2 with presigned PUT/GET (DATA-CONTRACT §C.2)

- `POST /uploads/sign` — issue presigned R2 PUT URL + server-generated key (`{purpose}/{owner-or-staff-scope}/{uuid}.{ext}`), 15-min TTL. The signature pins neither the content-type nor the length: `POST /media` checks what landed. A claimed `byte_size` over 25 MB is 422 `media_too_large`. No DB writes, no Idempotency-Key. Returns `{ url, headers, key, expires_at }`.
- `POST /media` — the key must be under the caller's own purpose and scope (400). Verifies the upload via `r2.headObject(key)` (422 `invalid_payload {kind: media-upload-missing}` if absent; 422 `media_too_large` over 25 MB, whatever its type). A photo is then opened, at most two at a time in the process, and the row names the server's clean copy beside it (`{uuid}.clean.jpg` or `.clean.png`: upright, no EXIF or position); one that does not open, any HEIC or other HEIF (never decoded here), an empty upload, or a photo sent as a video is 422 `media_unreadable` with nothing recorded. A video is stored as sent. INSERTs `media_assets` + enqueues `media_derivative_jobs` in one `withMutation` tx; signs the response URL POST-commit. Idempotency-Key required. **Day-19c:** owner arm (dog-profile/owner-avatar/message-attachment) + staff arm (`report-photo`/`report-video`, resolves `report_id → dog → owner`); cross-role POST → 403.
- `POST /media/upload` [staff] — **Day-19c portal proxy.** Raw file bytes in the body + `purpose`/`report_id` in the query; the server opens a photo as `POST /media` does and stores only its clean copy (the same 422 `media_unreadable`), or stores a video as sent, in R2 (no browser→R2 CORS), then INSERTs `media_assets` + enqueues the job. Returns the same `MediaWire`. 25 MB cap (413); Idempotency-Key required. (Presign stays the mobile path.)
- `GET /media/:id` — owner-scoped (cross-tenant → 404); **Day-19c:** a `[staff]` principal reads any live row (cross-owner). Returns `{ id, purpose, kind, url, expires_at, blurhash, width, height, duration_ms, derivatives: { label → url } }` with base + all derivative URLs presigned (5-min TTL).
- `DELETE /media/:id` — soft-expires the row; R2 object retained (Day-20+ cleanup sweep removes long-expired objects). Idempotency-Key required. **Day-19c:** owner-scoped, `[staff]` cross-owner.

**Push & staff bookings**

- `POST /device-tokens` · `DELETE /device-tokens/:token` — Expo push registration
- `GET /staff/bookings` [staff] · `POST /staff/bookings/:id/confirm` [staff] · `POST /staff/bookings/:id/cancel` [staff] — **portal verb 4**
- ~~`POST /staff/bookings/:id/attendance` [staff]~~ — **removed at 6.0.0-lg5.1** (M5.12): the board's append-only log replaces it (§S). Presence is `checkin_events`, folded; the **stats** over it are still the deferred admin dashboard.

## C.1 Booking creation flows (all six categories)

Six service categories, **three creation models**. `GET /bookings` and
`GET /dogs/:id/bookings` are the unified read surface for _confirmed_ sessions
of all six — they differ only in how a row gets _created_.

**Model 1 — Direct, credit/charge-debited.** Day School · Day Care.

- `POST /bookings` `{ category, lead_dog_id, additional_dog_ids?, dates[], location, notes?, payment, after_school? }`.
- ONE txn: insert booking (+booking_dogs); per dog per mode insert
  `credit_ledger` debit (delta −1, reason `booking-debit`); assert post-balance
  ≥ 0. No charge, and no invoice (wire 4.0.0).
- 8 AM–5 PM, `duration_minutes 540`; runtime end-time forced to 17:00.
- Day School only: the optional **after-school opt-in**, per dog per date
  (6.0.0-lg5.2, P21; DAY-U43, DAY-U44). It is sent only in the `POST /bookings`
  body, as `after_school`: a dog of the request → the dates of `dates` on which
  she stays for the campus's after-school session. There is no
  `POST /bookings/:id/after-school`; changing a tick after booking is not designed
  (contract notes D11). Each
  tick is stored as `booking_dogs.after_school` on that date's share (M5.04; the
  `after_school_optins` table and its schema-enforced subtype FK are dropped), so
  the "only in Day School" rule is the route's: a tick on a `day-care` request is
  422 `invalid_payload`, as is a key that is not a dog of the request, a date not in
  `dates`, or a date listed twice for one dog; a key that is not a UUID or a value
  that is not a date is 400 (the strict parse; a capitalised dog id is that dog).
  Each date's ticks are counted in dogs, the way its seats are (a share cancelled
  alone, a cancelled session and a turned-away share free their place; a staff-owned
  dog is exempt, as from the seats), under that
  date's `(location, date)` lock right after its seat check, against the campus's
  `day.after_school_capacity_count`; a date that cannot take them is 422
  `after_school_full {kind, date, capacity, booked}`, and the whole order is refused
  before any charge (a replay of a stored 201 returns that 201). The session runs
  from the campus's `day.after_school_start_time` to `day.after_school_end_time`
  (`GET /settings` `day.by_location`), and its price is
  `day.after_school_price_cents` (`GET /settings` `day`, seeded 0), never charged in
  v1: a client reads all three from the settings, never a constant ("30 minutes",
  "no extra charge"). Read back as `BookingWire.dog_shares[].after_school` and
  `CheckinBoardWire.after_school`. Distinct from B&T's bundled After School
  Coaching (part of the B&T program, not this opt-in).
- Cancel `POST /bookings/:id/cancel` → status `cancelled` + one
  `settlement-return` (delta +1) per dog still on the session, to the lot her
  live debit drew from, or a fresh lot when that lot can pay no later date (§S);
  never money, never a forfeit (6.0.0-lg5.2, §T).

**Model 2 — Enrollment, capacity-gated, real bookings.** Group Class.

- `POST /enrollments` `{ cohort_id, dog_ids[] }`.
- ONE txn: `SELECT … cohorts FOR NO KEY UPDATE` → assert `filled + |dogs| ≤ capacity`
  → insert |dogs| × cohort.weeks booking rows (category `group-class`,
  `cohort_id`, shared `session_report_id`) → `cohorts.filled += |dogs|`.
- Eligibility (Manners-2 needs Manners-1) is **server-derived**
  (`GET /dogs/:id/group-eligibility`), never a client flag (R7).
- Payment: pay-now (`charge`, [$]) or pay-later (invoice) at the review phase.
  No pending/approval — capacity is the only gate. Never `POST /bookings`.

**Model 3 — Request → staff approval → booking.** Private Lesson ·
Board & Train · Boarding. **These never hit `POST /bookings` directly.**

- `POST /requests` creates a `pending_requests` row (status `submitted`),
  NOT a booking. Per-category body:
  - **Private Lesson** — multi-dog; per-dog descriptor pills (optional) +
    `notes.perDog`; shared `notes.joint` when N>1; 3 ranked `preferred_dates`.
    Pricing $/booking.
  - **Board & Train** — **single dog** (radio, not multi); `length_weeks`
    fixed = 2; goals in `notes.perDog`; optional descriptor pills; 3 ranked
    drop-off `preferred_dates`; staff preference. Pricing: flat program fee
    (`boardTrainPricing` keyed on `length_weeks`; $2,000 / 2-week standard).
  - **Boarding** — drop-off + pick-up datetimes (2 preferred-date slots),
    staff preference, notes. Pricing $/night.
- Edit `PATCH /requests/:id` (preferred_dates / notes / focus / length_weeks
  only — identity fields locked). Withdraw `POST /requests/:id/cancel`.
- **Staff approves** (`POST /staff/requests/:id/approve` [staff], portal verb
  1. → ONE txn: `pending_requests.status` → `converted`, set `approved_at` /
     `approved_by_staff_id`, insert `booking` (+booking_dogs) on the
     staffer-chosen date, set `converted_booking_id`, enqueue a
     `booking-confirmed` notification.
- **Board & Train payment step**: `POST /staff/requests/:id/approve` sets
  `pending_requests.status = approved-awaiting-payment` (real enum state). The
  user then pays — **now** (a `charges` row, [$]) or **later** (an `invoices`
  row, status `open`) — via `POST /requests/:id/confirm-payment`, which flips
  the request to `converted` and creates the `Booking`. Until paid it is NOT a
  `Booking`.
- **Confirmation + reminders**: staff confirm sets `bookings.confirmed_at`.
  Boarding/B&T carry `dropoff_at`/`pickup_at` distinct from `scheduled_at`. A
  `scheduled_notifications` row (worker-emitted: scan `status='pending' AND
scheduled_for<=now()` → push + insert `notifications` row → mark `sent`)
  drives the 24 h-before-dropoff profile-check and booking reminders —
  `notifications` is only the _delivered_ feed, never the schedule.
- Post-approval the row is a normal `Booking` (`category` ∈ `private-lesson` |
  `board-and-train` | `boarding`), reads back via `GET /bookings` like any
  other; trace origin via `pending_requests.converted_booking_id`.

**Evaluation (locked 2026-05-19).** A first-class **bookable session** —
`service_category = 'evaluation'`, a normal `bookings` row (free; no
credit-debit). Bookable / reschedulable / cancellable / reportable and shows in
Up Next like any session. Completing it (staff confirm/report) sets
`dogs.evaluation_status` — the gate the booking flows read to allow/deny other
services. Not its own table; reuses all booking machinery.

**Not a booking — Events.** Public Pups / Yappy Hour RSVPs are `event_rsvps`,
not `bookings`. They surface _in the Bookings tab UI_ alongside sessions but
are a separate resource (`/events`, `/events/:id/rsvp`) — never modeled as a
`booking` row. **Event capacity** is a _soft_ cap (`events.capacity`, NULL =
uncapped): owner self-serve RSVPs are blocked when full, but staff (portal) can
add attendees past it — deliberately not a DB CHECK, unlike cohort capacity.

## C.2 Media / file storage (locked 2026-05-19)

Photos + videos: **Cloudflare R2** (S3-compatible, zero-egress, CDN). Postgres
`media_assets` holds metadata + object key only — **never bytes**.

- **Upload:** `POST /uploads/sign` → Node authorizes via JWT, returns a
  short-lived **presigned PUT** to a private R2 bucket → client uploads
  **directly to R2** (never proxied through Node) → `POST /media` records the
  `media_assets` row → a sharp/ffmpeg worker generates derivatives.
- **Download:** assets are owner-private (no RLS). `GET /media/:id` → Node
  checks ownership/`[staff]` → returns a short-lived **presigned GET** (or
  signed CDN URL). FE `toX()` resolves `media_assets.id` → that URL; screens
  (expo-image, PhotosCarousel, PhotoLightbox, 72×72 ReportListRow thumb)
  consume URLs unchanged.
- **Derivatives at upload:** images → 2–3 fixed sizes + `blurhash`
  (expo-image already consumes blurhash); video → one web-friendly **H.264
  MP4** (no HLS — YAGNI for short trainer clips; client uses `expo-video`).
  Listed in `media_assets.derivatives`.
- **Linkage:** `dogs.profile_image_path`, `owners.avatar_image_path`, and the
  photo/video refs inside `reports.content` (JSONB) carry a `media_assets.id`,
  not a path/URL. The mock's static Metro registry (`lib/images.ts`,
  `dogReportPhotos.ts`) retires post-backend.
- **ShareableReportCard** PNG (view-shot) stays ephemeral/device-only — not an
  uploaded asset.
- Endpoints: `POST /uploads/sign` · `POST /media` · `POST /media/upload`
  (Day-19c portal proxy, `[staff]`) · `GET /media/:id` · `DELETE /media/:id`
  (owner or `[staff]` author). Staff report-authoring attaches report media
  via `POST /media/upload` (the row carries the report's dog-owner).

## D. Not re-litigated (verified contract-ready)

`focus` is already a clean discriminated union FE-side (`lib/focusTags.ts`);
`notes` is already structured `{perDog,joint}` FE-side. R1/R8 only change the
_wire_ format (drop the mock's flat-string + lossy `{perDog:raw}` collapse) —
the domain types are already right. The repo-layer `toPendingRequest` is the
single adapter that changes.

## D.1 Staff analytics — deferred to the admin dashboard (data-ready)

Staff reporting/stats — "dogs in after-school training," "what days are most
booked with what," "group-class attendance / no-show rate," and similar — is
**explicitly the deferred admin dashboard product, NOT the 4-verb minimum
portal** (locked scope, ARCHITECTURE.md "Minimum staff portal"). This is a
_surface/scope_ deferral, **not a data gap**: the schema already supports every
such query —

- after-school counts → `booking_dogs.after_school` on live shares of non-cancelled
  day-school `bookings` (since 6.0.0-lg5.2, M5.04; `after_school_optins` is dropped)
- days-most-booked-by-category → `bookings(scheduled_at, category)` group-by
- cohort attendance / no-show → `bookings(cohort_id)` ⋈ `booking_dogs.attendance`
  - `cohorts(filled, capacity)`

No `/staff/stats/*` endpoints are specced for v1. Real check-in data **is**
captured now (`booking_dogs.attendance`, set via the verb-4 attendance action),
so the metrics are computable the day the dashboard is built — don't
re-litigate "is it in the schema."

## E. Still open (does not block this contract)

JWT verify mechanics (JWKS default); ORM (Drizzle/Prisma); self-host vs.
managed Postgres. All deferred to Node-API stand-up. (Media storage = R2,
**locked 2026-05-19** — see §C.2; no longer open.)

## F. Lifecycle & integrity conventions (locked 2026-05-19)

- **The API never `DELETE`s and never destructively overwrites.** Delete /
  remove / unlink = `UPDATE … SET expired_at = now()`. Every list/read filters
  `WHERE expired_at IS NULL`. A generic `audit_log` (table + trigger) preserves
  the OLD row on every UPDATE/DELETE — every edit is fully recoverable.
- **Account/dog deletion = expire + PII-anonymize**, never row removal.
  Financial tables (`charges`, `invoices`, `credit_ledger`, `memberships`,
  `payment_methods`, `stripe_customers`) are `ON DELETE RESTRICT` and retained
  for legal/tax — this is what satisfies the privacy-policy retention clause
  and the App-Store/Play delete-account mandate simultaneously.
- **Append-only / immutable by nature** (no `expired_at`; corrections are new
  rows): `credit_ledger`, `charges`, `invoices` (status transitions only),
  `refunds`, `agreement_signatures`, `scheduled_notifications`,
  `notifications`, `audit_log`.
- **Soft-expire ↔ natural-key (2026-05-19):** every natural-key UNIQUE/PK on a
  soft-expire table is a _partial_ unique index (`WHERE expired_at IS NULL`),
  so an expired row never blocks a fresh live one (re-RSVP, re-opt-in,
  re-import a Gingr id). Re-linking a soft-expired join row = `UPDATE … SET
expired_at = NULL` on the existing row, not a second INSERT (either is now
  collision-safe). `dog_completed_classes` gained a surrogate `id` PK.
- **`idempotency_keys` is the sole never-delete exception** — transport-layer
  request dedupe, not business state; a TTL sweep prunes completed rows past
  the retry-safety window and open rows past 7 days (§P). No `audit_log`, no
  `expired_at`, by design.
- **Staff dogs (#2):** a dog belongs to **either** an `owner` **or** a `staff`
  (`owner_id` XOR `staff_owner_id`). Staff-owned dogs are `capacity_exempt`
  (generated column) and excluded from cohort/day-capacity counts. Staff are
  never clients; the owner app only surfaces the signed-in owner's own dogs.
- **Concurrency:** the credit-debited booking txn locks per `(dog_id,mode)`
  (`pg_advisory_xact_lock` or `SERIALIZABLE`) before asserting balance ≥ 0 — no
  double-spend (#3). `scheduled_notifications` workers claim `FOR UPDATE SKIP
LOCKED`; `dedupe_key` makes enqueue idempotent (#8).
- **#7 invariants enforced in DDL:** `cohort_id` iff `category='group-class'`;
  stay window only for boarding/B&T; invoice `paid` ⇒ `paid_at`. **#4** (cascade
  asymmetry) is moot — nothing hard-deletes.
- **Recurring events (#5):** `event_series` (the recurring definition) + one
  `events` row per dated occurrence (own date + that week's location);
  `events.series_id` NULL = one-off. RSVPs attach to the occurrence so per-week
  and past attendance are real data, not derived from one mutated row.
- **Business timezone (#6) = America/Chicago.** Instants stored UTC; ALL
  business-day math (day_capacity, the campus day's open and close, today/tomorrow,
  24h reminder) computed in America/Chicago. Contract invariant — never bucket a
  calendar day off a raw UTC timestamp.
- **FE impact:** none. The API filters `expired_at`; repository `toX()` shapes
  are unchanged. `Dog.owner_id` is null only for staff dogs, which the owner
  app never fetches.

## G. Payment guarantee (anti-scam, locked 2026-05-19)

NWA bled ~$1k/client on Gingr because training proceeded with no card on file
and no upfront pay. New rule, enforced **DB-trigger + API**:

- **A live card on file is required before ANY paid booking/enroll.** A
  Postgres `BEFORE INSERT` trigger on `bookings` rejects the row when the owner
  has no non-expired `payment_methods` — an unbypassable floor (stray script /
  future endpoint can't skip it). The API checks first with a friendly error.
- **Staff-owned dogs are exempt** (`dogs.staff_owner_id` / `capacity_exempt`) —
  staff aren't billed.
- **Coverage at commit, all paid services** (group, B&T, private, day-school,
  day-care): the booking txn requires prepaid **credits** OR an active
  **membership** OR a successful **charge** OR a **card-backed invoice**. Bare
  "pay later with no collateral" no longer exists.
- **Pay-later survives only card-backed + auto-charged:** `invoices` now has a
  required `payment_method_id` + `due_at`; a worker auto-charges at `due_at`
  (`next_attempt_at` / `auto_charge_attempts` for retry/dunning). No open-ended
  unpaid balance to ghost.
- **Caveat:** protects real money only when Stripe is **live**. v1 is
  test-mode / `payments_enabled`-gated — built + testable now, enforcing for
  real at the prod launch when live keys land. Makes the _system_ scam-proof,
  not a test-mode v1.

## H. Booking gates — vaccine + agreement + evaluation (locked 2026-05-19; eval added 2026-05-23)

Three more `bookings` BEFORE-INSERT trigger floors, **identical pattern to the
payment guarantee** (§G): unbypassable, lead-dog/owner floor, **staff-owned
dogs exempt**, API enforces the full set across all `booking_dogs` and surfaces
the requirement earlier in the UX.

**Staff-dog exemption — RULED 2026-05-19, do not re-litigate.** The exemption
applies to all gates in this section _including the health/vaccine one_ and
the eval one. The objection ("vaccination is health, not billing — an
unvaccinated staff dog in a commingled session is a risk regardless of owner")
was explicitly raised and weighed; Allison chose the **uniform exemption**
anyway (staff self-manage their own dogs' vaccine/agreement/eval status out of
band; staff are never clients and operate the portal). This is a frozen policy
ruling, not a pattern accident — a future audit should not re-flag it.

- **Vaccine gate (health).** `required_vaccines` is the data-driven catalog
  (`gates_categories[]` lists the categories each vaccine is mandatory for —
  seed: rabies/dhpp/bordetella gate day-care, day-school, boarding,
  board-and-train). A `dog_vaccines` row satisfies a gate only when its
  `requirement_key` is set, it is live (`expired_at IS NULL`), and
  `expires_at >= today` **in America/Chicago**. Free-text vaccine rows
  (`requirement_key` NULL) are display-only and never gate. A blocked insert
  raises a `check_violation` the API maps to a typed 422 listing the missing
  vaccines.
- **Agreement gate (legal).** `agreement_documents` is the waiver/policy
  catalog; `applies_to = '{}'` ⇒ applies to **all** categories (the general
  liability waiver), a non-empty array scopes it. A booking is blocked until
  the owner has an `agreement_signatures` row at the doc's `current_version`.
  Signatures are append-only (a new version = a new row); re-signing is never
  an edit. Same typed-error mapping.
- **Evaluation gate (dog readiness — added 2026-05-23 per Rachel).** Day
  School, Day Care, Board & Train, and Boarding all require the lead dog
  AND every `booking_dogs` dog to have `dogs.evaluation_status = 'passed'`.
  The `evaluation` category itself bypasses the gate (the booking that
  records the eval can't require the eval). Free-text categories without
  a prereq (group-class, private-lesson) do not gate — group has its own R7
  server-derived prereq system; private-lesson is staff-curated. Blocked
  insert raises `check_violation` → typed 422 `evaluation_required` with
  per-dog `evaluation_status` (`'not-evaluated' | 'pending' | 'failed'`)
  so the FE renders the right copy variant. Pre-Day-12b history: the FE
  prototype gated day-school/day-care at the picker only (no server floor);
  Day-12b makes the floor unbypassable and widens it to B&T + boarding.
  See §A "Amendment 2026-05-23" for the full spec.
- **Gate priority order:** payment → **evaluation** → vaccine → agreement.
  Eval is the dog-readiness floor before health/legal which assume the dog
  is approved to attend. First failure aborts with full WITHIN-gate detail
  per the Day-10 envelope (§A.5).
- **FE impact:** none structural — all gates surface as the existing typed
  4xx → the error abstraction already renders category-specific recovery copy
  ("add Bumblebee's rabies record", "sign the liability waiver", "book a
  free evaluation for Bumblebee"). `GET /required-vaccines` + `GET
/agreements` + the existing `Dog.evaluation_status` field let the FE
  pre-empt every gate.

## I. Refunds & cancellation window (locked 2026-05-19; staff-tunable 2026-05-26)

> **Superseded at wire 6.0.0-lg5.2 (P21, 2026-11-13; §T).** The two bullets below are
> the record of what was built in May. There is no cancellation window: M5.08 dropped
> `cancel_window_settings`, `lib/cancelWindow.ts` and its fallback are deleted, the
> `/staff/cancel-window` routes are 404, no route stamps `cancel_deadline_at`, and every
> cancel writes `cancel_forfeited = false`. A cancel returns the credits the row
> debited and moves no money: it writes no `refunds` row and calls no Stripe refund
> (Allison's 2026-10-12 money ruling, `product/rebuild/SIGNOFF.md:252`). `refunds`
> stays the money-back record for what still writes it (a pending order's F4, §P).

- **Cancellation window.** The category-specific free-cancel _rule_ is API
  logic backed by the `cancel_window_settings` DB table (Day 13 §A
  amendment — owner-tunable from the staff portal at PATCH
  `/staff/cancel-window/:category`). Schema stores the **resolved
  outcome** (mirrors how `day_capacity` stores resolved overrides):
  `bookings.cancel_deadline_at` is set at creation by computing
  `scheduledAt − resolveHoursFor(category)`; on cancel the API sets
  `cancelled_at` and `cancel_forfeited = now() > cancel_deadline_at`.
  `status` still → `cancelled`. Editing the DB policy moves future
  bookings only — existing rows honor the deadline they were stamped
  with at booking time. Initial seed: 48h flat across all 7
  categories. API-side fallback (`lib/cancelWindow.ts:
defaultFreeCancelHoursBefore`) covers the unreachable "row missing"
  case with per-category sensible defaults (24/48/72/168 hr).
- **Refund.** Within the window: credit-funded bookings get a `credit_ledger`
  `cancel-refund` (+delta); money-funded bookings get a `refunds` row
  (`status pending` → Stripe refund → webhook flips to `succeeded`). Partial
  refunds are allowed (`amount_cents <= charge`); `charges.status` flips to
  `refunded` only when cumulative refunds equal the charge — **API logic, not
  schema**. Past the window → `cancel_forfeited`, no refund. Money-back
  (`refunds`) vs credits-back (`credit_ledger`) are deliberately distinct
  records. `refunds` is append-only/retained like `charges`.

**Amendment 2026-06-20 (staff-tunable credit-expiry settings — Phase 2; LANDED).**
The window that decides when purchased credit lots die is now staff-tunable
instead of a flat code constant. New `credit_expiry_settings` table — two-tier:
ONE org-default row (`location IS NULL`) + optional per-location override rows
(`location =` a slug). Columns: `expiry_window_months integer NOT NULL CHECK (>0)`,
`warning_lead_days integer NOT NULL CHECK (>=0)`, `updated_at`, `updated_by_staff_id`.
Exactly-one-default + one-row-per-location are enforced by TWO partial unique
indexes (`((location IS NULL)) WHERE location IS NULL` and `(location) WHERE
location IS NOT NULL`) — a nullable PK is invalid. Seeded org-default `(NULL, 12,
60)` mirrors the code default. NOT in the `audit_log` trigger list (settings
table, same as `cancel_window_settings`/`intake_field_settings`).

The resolve moved from `lib/creditExpiry.ts`' private constant to
`creditExpirySettingsRepository.resolveExpiryWindowMonths(location, tx?)`:
**per-location override → org-default → code default (`DEFAULT_CREDIT_EXPIRY_MONTHS`
= 12)**. The pure lib now takes the resolved `windowMonths` as a param —
`resolvePurchaseExpiry(grantedCount, windowMonths, now)` /
`resolveRefundExpiry(windowMonths, now)` (the `location` arg is gone; it's
consumed upstream when resolving). The 3 grant sites resolve the window in their
existing tx then pass it in: `creditPackages.ts` (sync purchase),
`webhooks/stripeEventHandlers.ts` (webhook catch-up + orphan reconstruct),
`creditLedgerRepository.refundForBooking` (fresh-lot refund when the source lot
died). **NON-RETROACTIVE, unchanged:** the window is stamped onto the lot's
`expires_at` once at purchase; a later staff change moves FUTURE grants only —
already-stamped lots keep their expiry. Single-credit packs still never expire
(null), regardless of the window number.

1. **`GET /staff/credit-expiry-settings` `[staff]`** → `CreditExpirySettingWire[]`
   — the org-default row (location null) first, then every override by slug. At
   least 1 row (the seed). `CreditExpirySettingWire = { location: LocationKey|null,
   expiry_window_months, warning_lead_days, updated_at, updated_by_staff_id:
   string|null }`. Owner → 403.

2. **`POST /staff/credit-expiry-settings` `[staff]` `[idempotent]`** → 200
   `CreditExpirySettingWire`. Body `{ location: LocationKey|null,
   expiry_window_months, warning_lead_days }`. **Upsert by location** (null = the
   org-default): a repeat write to the same location updates in place (ON CONFLICT
   on the matching partial index — the org-default branch uses raw SQL since the
   `(location IS NULL)` expression index isn't expressible via drizzle's typed
   conflict target). Validation: `expiry_window_months ∈ [1, 120]`,
   `warning_lead_days ∈ [0, 365]` (the DB CHECKs enforce `>0` / `>=0` as the floor).
   `updated_by_staff_id` stamped. Owner → 403.

`warning_lead_days` was stored consumer-less at P2; it now has BOTH its
readers: the Phase-3 `credits-expiring` push scan (landed 2026-06-20, §A
Amendment "credit-expiry Phase 3") and — Δ 2026-07-16 — the owner app's
"expiring soon" chip via the resolved value on the `GET /dogs/:id/credits`
wire, so the two warning surfaces move together when staff tune it. Inline
wire type in `routes/staffCreditExpiry.ts` (NOT portal-mirrored yet — mirrors
how `staffCancelWindow.ts` keeps its wire inline). Code:
`creditExpirySettingsRepository` (resolveExpiryWindowMonths/findAll/upsert),
`lib/creditExpiry.ts` (window-as-param), the 3 grant sites,
`routes/staffCreditExpiry.ts`; tests `staff-credit-expiry.test.ts` +
`credit-expiry-lots.test.ts`. **Still deferred:** a who-edited audit column
beyond `updated_by_staff_id`; portal real Supabase auth (rides the API
dev-bypass).

## J. Credit-package subscriptions + the alumni gate (ruled 2026-07-09, Allison)

Business rules dictated 2026-07-09; the four open pins were resolved by
Allison the same day (answers folded in below — no ⚠ pins remain).
Implementation began 2026-07-09; **API + mobile FE LANDED 2026-07-14**
(endpoints in §C; Dog wire deltas in §B; contract tests
`staff-alumni` / `alumni-attendance-scan` / `memberships`).

### J.1 Any day-program credit package can become a monthly subscription

- **Every day-school and day-care credit package** (the §B CreditPackage
  catalog) can be converted into a **monthly subscription**: the package's
  credits are granted each month on a recurring charge, instead of as a
  one-time purchase. ("Any package" and "day-program packages" are the same
  set today — the catalog contains only `mode ∈ (school, daycare)` rows; group
  classes are a separate table and are not subscribable.)
- **Term: 3, 6, 9, or 12 months — HARD STOP at term end** (Allison,
  2026-07-09 pin answer). No auto-renew, no month-to-month tail; the owner
  starts a new subscription when the term ends.
- **Where it lives in the FE:** the "Add more credits" flow (the `CreditsSheet`
  package picker on mobile). Every package the picker offers also offers
  "make it a subscription" with the term choice. **Ruled exception
  (2026-07-16, Amendment above):** the DUAL-LOCATION picker
  (`DualLocationBody`) deliberately does NOT offer subscribing — the
  single-location flow and the Dog Profile buy path cover it; revisit only
  if a real owner asks. Also 2026-07-16: the subscribe option is DISABLED
  (with a note) when the dog already holds an active same-mode membership.
- **Pause is staff-mediated, not self-serve.** The subscription UI carries a
  standing reminder: *reach out to staff if you need to pause for any reason.*
  No owner-facing pause endpoint — staff pause it (staff verb).
- **A subscription month's credits expire at that period's end**
  (`expires_at = current_period_end` on the granted lot — NOT the §I 1-yr
  window; alumni dogs §J.3 still get NULL). This is what makes Allison's
  "you have **X days left** to use **X credits**" notification real: the
  EXISTING `credits-expiring` scan (§I) already warns on approaching lot
  expiry, so period-scoped lots get the subscription-usage reminder for free —
  no new notification lane needed.
- **Mechanism — reuses the dormant `memberships` table + the invoice
  auto-charge lane, NOT Stripe Billing.** The schema has carried a
  `memberships` table (owner_id, dog_id, mode, stripe_subscription_id UNIQUE,
  status, started_at, current_period_end), a `ledger_reason='membership-grant'`
  arm, and a `charge_purpose='membership'` arm since Day-0 — all dormant.
  §J.1 activates them (supersedes this section's earlier `credit_subscriptions`
  sketch — one subscription concept, not two): additive columns
  `package_id` (FK `credit_packages(id)` — pins the priced version),
  `term_months` CHECK IN (3,6,9,12), `ends_at` (hard stop), `paused_at`,
  `paused_by_staff_id`. `dog_id` becomes required for credit subscriptions
  (grants land per-dog like every §B purchase). `stripe_subscription_id`
  stays NULL — renewals are **self-billed**: month 1 charges synchronously at
  POST (same path as a package purchase: charge → grant), then a scheduler
  phase rolls each later month by creating a card-backed `invoices` row
  (`purpose='membership'`) that the EXISTING auto-charge worker settles
  (`settleInvoiceCharge` grants the month's lot with
  `reason='membership-grant'` on the winning settle — retries/dunning/parked
  + `payment-failed` push all inherited). Pause = skip rolling while
  `paused_at` is set. Hard stop AS BUILT (2026-07-14, supersedes the
  date-compare sketch this section originally carried): term exhaustion is a
  billed-period COUNT (1 sync month + this membership's invoices = exactly
  `term_months` periods); `ends_at` is informational only. Δ 2026-07-16
  (Amendment above): the roll ALSO skips any membership with an open invoice
  (an unpaid month freezes the subscription; a late settle re-aligns the
  clock), and one ACTIVE membership per (dog, mode) is enforced end to end.

### J.2 Card on file — standing rule (reaffirms §G, now product-wide)

- **We must always have a card on file.** Not just at booking commit: a live
  card is a standing account requirement.
- **No card on file ⇒ the user cannot book.** Already enforced (§G): the
  `bookings` BEFORE-INSERT payment-guarantee trigger + the API's friendly
  error (`payment_required` 422 → mobile `BookingGateModal`). This ruling
  elevates it from an anti-scam floor to an explicit product rule — the FE
  surfaces "add a card" **proactively** (at the booking flow's book gate,
  before the user builds a booking that will bounce), not only reactively.
- Subscriptions (§J.1) require a `payment_method_id` at POST and on every
  rolled invoice — same card-backed rule as all §G pay-later.
- **Known follow-up (not built):** nothing yet blocks removing the LAST card
  while future obligations exist (open subscription / future card-backed
  invoices). Flagged for a later ruling.

### J.3 Alumni status — credits never expire, attendance-flagged (THE GATE)

Very important gate (Allison's words). All four 2026-07-09 pin answers folded
in — the earlier "lapse/revoke" sketch is superseded by the **flag** model.

- **How a dog becomes alumni: passing all 5 day-school courses** (Allison).
  The 5 courses are the curriculum programs — `foundation`, `advanced`,
  `loose-leash`, `house-manners`, `cgc` (`report_program` enum's 5 curriculum
  values; report `results` are per-skill, so course completion needs its own
  record). New table **`dog_completed_programs`** (mirrors
  `dog_completed_classes`): `dog_id`, `program` (CHECK: the 5 curriculum
  values), `completed_at`, `completed_by_staff_id` — staff-authored (portal
  verb), UNIQUE (dog_id, program). **Alumni is derived: all 5 rows present.**
  No separate status row to drift.
- **Alumni credits have no expiration date.** (a) Lots granted while alumni
  get `expires_at = NULL` at every grant site (purchase route, webhook
  catch-up/reconstruct, refund re-mint, subscription month). (b) **On
  becoming alumni (5th program recorded), the dog's existing live lots'
  `expires_at` is cleared to NULL** — "if you are alumni, no expiration
  date" applies to what they already hold, not just future grants.
- **Maintenance: attend ≥2 qualifying sessions per Chicago calendar month.**
  Qualifying categories (pin answer): **group classes + day school + day
  care** (`booking_dogs.attendance='attended'`); private lessons and
  boarding/B&T do NOT count.
- **Falling short does NOT revoke alumni and does NOT expire credits** (pin
  answer — supersedes "lapses"). It sets an **attendance flag**:
  `dogs.alumni_attendance_flagged_at timestamptz NULL`. The dog *stays*
  alumni; the FE reads the flag as *"if this dog books again we'll need an
  eval / extra check from staff."* Staff clear the flag after the re-check
  (staff verb). **Soft surface only in v1** — no booking 422; the flag rides
  the dog wire and staff see it.
- **Enforcement job:** a monthly scheduled phase in the existing scheduler
  tick (`runSchedulerTickOnce` lane): on the 1st (Chicago), for each alumni
  dog count attended qualifying `booking_dogs` in the just-closed Chicago
  month (`chicagoWallTimeToUtc` month bounds); `< 2` ⇒ stamp
  `alumni_attendance_flagged_at` (if NULL) + enqueue an owner notification
  (`scheduled_notifications` type `alumni-attendance`, dedupe key
  `alumni-attendance:<dogId>:<YYYY-MM>` — the dedupe row also makes the scan
  once-per-month-per-dog, so a staff clear later that month is not re-flagged).
- **Wire (§B Dog):** `is_alumni: boolean` (derived) +
  `alumni_attendance_flagged_at: string|null`. Mobile: alumni badge on the
  dog profile hero; amber flag warning on `CreditBalanceCard` (same pattern
  as the expiry warning row).

## K. The payment-failure channel (wire 1.9.0, 2026-08-04)

Amendment recording what changed when "a payment did not succeed" got ONE
route from Stripe to the owner's eyes (`designs/payment-failure-channel.md`).
No DDL, no migration; the pushes reuse existing `notification_type` members.

- **The thrown fork is normalized at the Stripe seam, not per route.** Stripe
  reports a failed off-session confirm two ways: by RETURNING a non-succeeded
  PaymentIntent, or by THROWING a card error that carries it.
  `createAndConfirmPaymentIntent` now catches the second and returns the same
  `StripePaymentIntentResult` as the first (`lib/stripe.ts`
  `normalizeThrownConfirmError`). **The `StripeClient` contract is therefore:
  card-level failures RETURN a non-succeeded result; only transport,
  configuration, and idempotency errors THROW** — and any stub implementing the
  interface owes the same guarantee. All six confirm sites (both settle routes,
  three grant routes, the auto-charge worker) travel one already-tested
  non-succeeded arm regardless of fork, so the `charge_blocker` taxonomy really
  does cover both channels rather than two mappings agreeing by luck.
  - **Non-card errors rethrow untouched.** A connection / API / rate-limit /
    auth / invalid-request failure means we do not know whether money moved;
    relabelling one a decline would tell every owner at once that their card
    failed during a Stripe outage, and "try a different card" is the wrong
    recovery for it (the reused-key retry is).
  - **A card error with no attached intent, or one whose attached intent
    reached `succeeded`, throws loudly** (a plain `Error`, so it is an honest
    500 rather than Stripe's own 402 under code `internal`). An error path may
    never grant, settle, or convert.
  - **New writes, named:** on the two settle routes a thrown decline used to
    write nothing (the throw predated `withMutation`). It now writes the
    non-succeeded `charges` audit row + the idempotency record, exactly as the
    returning fork always has (R32 keeps such rows out of the owner ledger).
    In the worker, a thrown decline now CANCELS the failed intent before
    `recordFailed` — the catch never did, which was a dangling-PI residue.
- **One error code across all three grant sites.** `POST /memberships` moved
  from `invalid_payload` (422) and `POST /enrollments` from `payment_required`
  (422) to **`payment_failed` (402) + `details.charge_blocker`**, matching
  `POST /requests/:id/confirm-payment`. The enrollments change fixes a live
  category error: mobile maps `payment_required` to the buy-credits gate modal,
  so a card decline told the owner they needed to pay. `payment_required` keeps
  its original booking-gate meaning ("no card on file").
- **Notification deep links carry their framing.** `deepLinkToPath`'s `invoice`
  arm accepts `params.reason` (`InvoiceDeepLinkReason`) and emits
  `&reason=<reason>`; an invalid value throws at emit. Producers:
  | producer | notification type | reason |
  | --- | --- | --- |
  | `workers/invoiceAutoCharge.ts` (parked auto-charge) | `payment-failed` | `payment-failed` |
  | `routes/invoices.ts` (pay-in-person drop-off reminder) | `payment-due` | `payment-due` |
  | `lib/enqueueInvoiceOverdueWarnings.ts` (overdue safety net) | `invoice-overdue` | `payment-due` |
  | `lib/settleInvoiceCharge.ts` (receipt) | `payment-succeeded` | **none** — a receipt opens a PAID invoice; no settle framing applies |
  Omitting the param emits the pre-1.9.0 path byte-for-byte, so historical rows
  and every non-payment producer are untouched.
- **The credit-purchase late-settle pushes.** The credit route commits its
  `charges` row before the 201 and `processing` is the one status the pre-tx
  cancel cannot kill, so the 201 tells the owner "still processing, don't buy
  again — we'll let you know". `webhooks/stripeEventHandlers.ts` keeps that
  promise: a `package` charge FLIPPING to succeeded (including via the orphan
  reconstruct) enqueues a `payment-succeeded` push, and one flipping to failed
  enqueues a `payment-failed` push, dedupe-keyed `package-flip:<chargeId>` /
  `package-flip-failed:<chargeId>`. Never on `charge-already-terminal` (the
  synchronous 201 already answered), never for a membership month-1 PI (§J.1 —
  it carries the same package metadata fields), never for invoice charges (R36
  is its own design). `payment-succeeded` joined `ScheduledNotificationType`
  and `pushPreferences`' `urgent-updates` category for exactly this producer;
  the invoice receipt stays feed-only.
- **Deliberately NOT built:** server-side dedupe of two different-key package
  purchases while one is `processing`. Two purchases are sometimes exactly what
  the owner wants, and guessing intent on a money path is how refunds get
  invented. The residual — an owner who ignores the no-retry copy, from a fresh
  session, while a `processing` intent settles — nets two charges and two
  grants, both visible on the ledger and both refundable through the Stripe
  dashboard.

## K.1 The charge blocker was lost at the seam (2026-08-11)

Amendment to §K, from `designs/charge-blocker-lost-at-the-seam.md`. **No wire
delta, no version bump, no DDL, no client work** — `wire.ts` stays at 1.9.0.
The union member the backend should have been emitting has existed since 1.8.0;
the backend was emitting the wrong one.

- **What the probe found.** `npm run probe:stripe` (live Stripe, test mode,
  the production call shape) showed that an off-session 3DS card
  (`4000002500003155`) does not RETURN `requires_action` as §K's design assumed.
  It **throws** `StripeCardError` with `code=authentication_required`, and the
  PaymentIntent attached to that error has already been reset to
  **`requires_payment_method`** — the same status a plain decline
  (`4000000000000341`, `code=card_declined`) rests at. `requires_payment_method`
  is Stripe's post-failure resting state, not a diagnosis.
- **The defect.** §K's seam converts the thrown fork into the returning fork's
  result and, in doing so, dropped `err.code` — the only field that
  distinguishes the two failures. `charge_blocker` was then derived from status
  alone, so **every owner whose card needed authentication was told it was
  declined and to try a different card**, on all five confirm sites that emit a
  blocker. (Six sites call `createAndConfirmPaymentIntent`; the sixth,
  `src/workers/invoiceAutoCharge.ts`, emits no blocker at all — see below.) The
  `authentication_required` arm — the reason 1.8.0 was bumped — was unreachable
  from real Stripe. (The 2026-08-04 device QA that "passed" that arm ran in mock
  mode, where the client fabricates the outcome; it is reclassified as
  mock-only.)
- **The fix, in one sentence:** `StripePaymentIntentResult` gained
  `blocker?` / `failureCode?`, populated by the seam from the thrown error's
  code; **the five blocker-emitting confirm sites** now derive through one
  exported helper, `chargeBlockerForConfirm`, and
  `stripeIntentStatusToChargeBlocker` is module-private. Un-exporting alone
  would NOT stop the drift — it blocks the import, not the derivation — so the
  helper takes the whole `StripePaymentIntentResult` rather than a `Pick` of
  optional members, which makes a hand-built `{ status }` a compile error
  (`TS2345`, verified). **The sixth site, `src/workers/invoiceAutoCharge.ts`,
  is deliberately NOT fixed**: it derives no blocker and its `payment-failed`
  push copy stays blocker-agnostic. That is the one off-session channel where
  an authentication failure still produces generic copy — parked pending
  Allison's words for the differentiated push, not resolved.
- **The precedence rule.** When code and status disagree, **the code wins** —
  it is attempt-scoped, which is the question `charge_blocker` asks, while the
  status is intent-scoped and reads identically for two different events.
  Choosing between `declined` and `authentication_required` selects COPY only:
  `charge_status`, the charges row, the 1.7.1 cancel rule, refunds,
  idempotency and every obligation outcome still derive from status alone, and
  **no DB value changes under this fix**.
- **The one carve-out: `processing`.** A status that maps to `'processing'`
  (status `processing`, or the anomalous `requires_capture`) is **never**
  overridden by a code; the contradiction is logged instead. `processing` copy
  says "don't retry"; `declined` copy says "try a different card", and that
  against in-flight money is the reachable double charge. A card error carrying
  a `processing` intent is self-contradictory evidence, and on a money path the
  money-safe reading wins.
- **Only OBSERVED codes are mapped** — `authentication_required` and
  `card_declined`. Everything else falls back to the status derivation and
  emits `log.warn`. `insufficient_funds` is not a top-level code (it arrives as
  `card_declined` + `decline_code`); `expired_card` / `processing_error` /
  `incorrect_cvc` are documented but unobserved here and would degrade to
  `declined` anyway, which is the right owner ACTION. Speculative rows in a
  money-path map are the failure mode this amendment exists to undo; the warn
  line is how the map grows from evidence.
- **The fork-equivalence invariant is amended, not abandoned.** §K's
  "byte-identical behavior on both forks" is now false by design — the thrown
  fork carries strictly more information. The forks agree on everything that
  moves or records money, and on the blocker whenever the code maps to what the
  status implies; the thrown fork may be MORE specific and may never contradict
  the `processing` reading. Recorded at the three doc sites in `lib/stripe.ts`
  and on the test stub's lever.
- **Test provenance, which is the real change.** The seam tests used to
  CONSTRUCT the Stripe error they then asserted against, so they could only
  prove we read fields we invented — which is how this defect survived a green
  suite and a device-QA pass. The chain is now: live Stripe →
  `npm run probe:stripe -- --record` → `test/fixtures/stripe-thrown-confirm.json`
  (committed, `client_secret` scrubbed) → `rebuildRecordedCardError` → the
  suite. Every probe run re-compares live Stripe to the recording and exits
  non-zero on drift. **Honest reach:** nothing in `npm run gate` calls Stripe,
  so the suite proves conformance to the RECORDING; only a human running the
  probe re-verifies the recording, and only for test mode. Live-mode 3DS
  behavior is UNVERIFIED and assumed symmetric.
- **Deliberately NOT done:** differentiating the auto-charge worker's
  `payment-failed` push copy by blocker (the worker derives no blocker; that
  copy is Allison's to write); persisting `failureCode` or `decline_code`
  (DDL); reading `decline_code` at all (below the `ChargeBlocker` vocabulary);
  client-side 3DS completion (the blocker still describes a cancelled intent).
  Residual: an idempotency replay recorded before this fix still returns its
  stored body with the old wrong `declined` — it decays with the replay window
  and is not worth migrating stored response bodies for.

## K.2 The unknown outcome — the key, the attempt ledger, and saying "we don't know" (wire 1.10.0, 2026-08-12)

Amendment to §K/§K.1, from `designs/auto-charge-unknown-outcome.md`. **Wire
delta: one additive enum arm** (`InvoiceDeepLinkReason` gains
`'payment-unconfirmed'`, 1.9.0 → 1.10.0). **DDL: one new enum + one new table.**
Everything else is server-side.

- **The defect.** The auto-charge worker's Stripe idempotency key was
  `auto-charge:{invoiceId}:{invoices.auto_charge_attempts}`, and its transport
  catch — the arm that exists *precisely because we do not know whether money
  moved* — called `recordFailedAttempt`, which incremented that counter, which
  **minted a new key**. The next tick therefore created a brand-new
  PaymentIntent for a charge that may already have succeeded. When it had,
  the resulting `payment_intent.succeeded` found no `charges` row, failed the
  package-metadata parse and was dropped as `orphan-event` — under a comment
  claiming invoice orphans "self-heal via the worker's next tick", which was
  false twice over (a parked invoice has `next_attempt_at = NULL` so the lease
  can never see it again, and a fresh key can never re-adopt the orphaned PI).
  Meanwhile the park push told the owner it "didn't go through" and offered
  another payment method: an invitation to pay twice for money that had moved.
- **The counter's two jobs are split.** `invoices.auto_charge_attempts` is now
  the dunning ladder ONLY — it advances on a KNOWN-failed attempt (declined,
  authentication-required, a successfully cancelled intent) and on the
  no-card / no-Stripe-customer parks. The Stripe key identity moved to
  `invoice_charge_attempts.attempt_no`, which advances only when the previous
  attempt is known-dead. **Key format is unchanged**
  (`auto-charge:{invoiceId}:{attemptNo}`), and the seeding rule keeps deploy
  continuity: an invoice with no attempt rows takes
  `attempt_no = auto_charge_attempts`, byte-identical to the key the old code
  would have minted next — so no in-flight old key is collided with or reused.
  Existing rows need no migration: the old counter counted a superset, which
  only ever parks EARLIER.
- **`metadata.auto_charge_attempt` now stamps `attempt_no`.** It used to stamp
  the mutable counter, and metadata is part of Stripe's idempotent request
  hash — so even a CORRECT same-key retry would have been rejected live. The
  key reuse this design rests on could not have worked while that line read the
  ladder count.
- **Params are frozen per attempt.** `payment_method_id` +
  `stripe_payment_method_id` + `amount_cents` are recorded at mint time and a
  re-issue sends exactly those. The 2026-07-29 expired-card fallback runs only
  at mint, never on a re-issue: a card swap mid-doubt cannot change the params
  under a live key. If a key is nonetheless replayed with different params
  Stripe rejects it (`idempotency_error`) and **that is the desired behavior** —
  failing beats charging twice. The worker treats an actual occurrence as an
  invariant violation: park for human reconciliation, error-log, never a fresh
  key.
- **`invoice_charge_attempts` (new table).** One row per attempt, written
  BEFORE the Stripe confirm, so a process that dies mid-flight leaves an honest
  `pending` row rather than nothing. Outcomes: `pending` (we do not know),
  `processing` (in flight), `succeeded`, `no-charge` (known-dead). **A partial
  unique index on `(invoice_id) WHERE outcome IN ('pending','processing')` is
  the interlock** — at most one unresolved attempt per invoice, enforced by the
  database rather than by worker discipline. Not a wire surface: no
  `conformance.ts` pin, no client mirror, nothing new on `GET /invoices` (R32
  untouched).
- **The charge lane refuses.** A leased invoice carrying an unresolved attempt
  is not charged; the lease lapses and the verify lane owns it. Bounded churn:
  at most one skipped lease window per verify interval.
- **The verify lane** (`src/workers/invoiceAttemptVerify.ts`, a new scheduler
  phase that runs BEFORE the charge phase). PI id known → `retrievePaymentIntent`
  (a GET; new `StripeClient` verb, `blocker` stamped from
  `last_payment_error.code` through the same observed-code map, so
  `chargeBlockerForConfirm` reads it unchanged). PI id unknown and inside
  `IDEMPOTENCY_KEY_SAFE_WINDOW_HOURS` (20h) → re-issue the identical confirm
  under the recorded key. Past the window → park the invoice for human
  reconciliation and tell the owner we don't know. **Both loops terminate:** the
  ladder at `MAX_AUTO_CHARGE_ATTEMPTS`; this lane because the claim bumps
  `verify_count` on every pass and refuses to claim at
  `MAX_ATTEMPT_VERIFY_PASSES`, with the behavioral caps (24h in-flight, the key
  window) exiting far earlier.
- **The webhook reconciles invoice orphans.** `payment_intent.succeeded` with
  `metadata.invoice_id` (validated against `invoices.owner_id`) settles through
  `settleInvoiceCharge` — so an open invoice flips to paid with a receipt, and
  an already-paid or voided one takes the lost-race arm and the duplicate is
  refunded automatically (the receiver fires the Stripe refund post-commit).
  `payment_intent.payment_failed` resolves the matching attempt `no-charge`,
  and — only when the invoice is already parked, so nothing else will ever
  speak — delivers the now-known failure copy. Pre-deploy orphans are matchable
  too: `invoice_id`/`owner_id` have been stamped since Day 15.
- **The push taxonomy** lives in `src/lib/autoChargeNotificationCopy.ts` and
  nowhere else; Allison approved the eight **bodies** ("if its too wordy we can
  change later on"), which is why every string is in one file. **The two new
  titles — "Payment still processing" and "We're checking your payment" — are
  builder-invented and still pending her veto**, unchanged by round 4. Arms 2-4
  and 6 reuse the already-shipped "Payment failed" title. Arm 5
  (no-card-on-file) carries **"Payment due"** with `reason=payment-due` since
  round 4 (2026-08-13) — not builder-invented and not awaiting a veto: it is the
  product's existing approved pair for that state, the one the payment-due
  reminder and the overdue nag already use, whose settle sheet is headed
  "Payment due / How would you like to pay?". It replaced a "Payment failed"
  title and a `payment-failed` deep link sitting over a body that says nothing
  was attempted; a push is read title-first, and the tap has to land on a
  surface that agrees with it. Its dedupe key stays `payment-failed:<invoiceId>`
  — the "one terminal park push per invoice, ever" floor, and the key
  `findOverdueForWarning` reads. (The approval is recorded here as 2026-08-12
  and in the mobile repo as 2026-08-11; that disagreement is unreconciled and
  one of the two is wrong.)
  Arms: settled receipt (unchanged, in `settleInvoiceCharge`), declined,
  needs-verification, failed-reason-unknown (the shipped 2026-08-01 sentence,
  kept verbatim for exactly this arm), no-card-on-file, stripe-customer-missing,
  in-flight, unconfirmed. The last two carry `reason=payment-unconfirmed`, use
  the dedupe key `payment-unconfirmed:<invoiceId>`, and **never invite a
  retry**. The two zero-Stripe-call arms say "nothing has been charged" instead
  of the old "We tried your $X payment", which was simply false on those paths.
  This closes §K.1's "deliberately NOT done" item — the worker's push copy is
  now blocker-aware.
- **`findOverdueForWarning` suppression widened** to both dedupe prefixes. An
  `invoice-overdue` nag says "check the card on file"; landing that on top of
  "we can't confirm whether your payment went through — don't pay it again" is
  how the unknown becomes a double charge.
- **Deliberately NOT done:** blocking `POST /invoices/:id/pay` during a doubt
  window (the lost-race refund already makes the manual path net-once; blocking
  would strand owners and contradict the not-getting-charged half); manual
  capture; the server-truth in-flight Pay-disable (its own parked design — this
  table is its ready data source); a staff verb to resolve a parked/unknown
  invoice (portal round, Adjudication 8); honoring notification prefs (BUG-17,
  inherited not widened).
- **What no gate can prove, and this one especially:** Stripe's real
  idempotency semantics — the ~24h key window, replay-returns-the-original-
  snapshot, replay across the create-vs-throw fork — are **stub-modelled and
  Stripe-documented, UNVERIFIED live**. `IDEMPOTENCY_KEY_SAFE_WINDOW_HOURS = 20`
  is a margin under an assumption, not a measurement.

### K.2.1 Amendments from the adversarial round (2026-08-12)

Both reviews found the same sentence of Allison's violated in both directions —
"i dont want money charged on accident or things not getting charged" — so these
are corrections to §K.2 above, not additions to it.

- **A re-issue is a CHARGE, and now owes a charge's guards.** `verifyByReissue`
  re-checks `status = 'open'` AND `payment_expected = 'card'` against the row the
  pass already read. It used to re-issue blind, so an owner who paid in person
  during the doubt window (that route's guard does not consider attempt rows), or
  an invoice voided on a withdrawal, could be freshly charged by the lane whose
  entire purpose is not charging twice — and on a still-open invoice the settle
  WINS `markPaid`, so no refund arm fires. The attempt stays `pending` for the
  webhook; the past-window arm parks it if no answer ever comes.
- **A re-issue that EXECUTED is no longer settled.** The seam now carries the
  intent's `created` and Stripe's `Idempotency-Replayed` header
  (`StripePaymentIntentResult.createdAt` / `.replayed`), and the lane parks
  rather than settles when it cannot see a replay (`reissueLooksReplayed`,
  outcome `parked-fresh-execution`, `reconcile_reason = 'fresh-execution'`).
  **This is a deliberate behavior change from Decision 3**, which blessed a fresh
  execution as "simply the attempt happening": that reading is right only if the
  20h window assumption holds, and nothing measured it. The benign case now costs
  one "we're checking your payment" push and a ~10-minute delay — the next pass
  RETRIEVES the recorded id and settles, so the money still lands with its
  receipt.
- **Stripe's two `idempotency_error`s are told apart** (`stripeIdempotencyErrorKind`).
  HTTP 409 ("another request is currently using this Idempotency Key") is a
  concurrency signal — pg_cron fires `/workers/tick` every minute with no overlap
  guard — and is treated as still-unknown. Only the 400 params-mismatch is the
  invariant violation that parks.
- **The dunning ladder is advanced only by the winner of `resolve()`.** Its row
  count used to be discarded, so a webhook resolving an attempt mid-retrieve made
  one decline consume two of the four rungs, skipping the +24h/+72h retries that
  actually recover a temporarily-declined card (outcome `lost-resolve-race`).
- **The verify lane's known-dead arm now cancels the intent (R15)** before
  freeing the invoice for a fresh key — `requires_action` /
  `requires_confirmation` reach it, and both leave a live confirmable intent at
  Stripe — **and never un-parks.** On an already-parked invoice it keeps the
  park, leaves the ladder alone, and enqueues the now-known failure copy, exactly
  as the webhook resolver already did.
- **Every park push is dated by what it is ABOUT**, not by when it fires:
  `enqueueAutoChargeParkPush` takes `at` explicitly — the attempt row's
  `created_at` on the verify lane and the late webhook, the invoice's `due_at` on
  the zero-Stripe-call arms, `now` only in the charge lane. It was hardcoded to
  `now`, so the 24h in-flight arm was always at least a day late and the no-card
  arm named today instead of the due date.
- **The push follows the park.** `parkForReconciliation`'s row count is honored,
  so an owner who paid during the doubt window is not told "we can't confirm your
  payment — please don't pay it again" while holding a receipt.
- **Two new columns on `invoice_charge_attempts`.** `stripe_customer_id` joins
  the frozen params (it is part of Stripe's request hash; re-reading it meant a
  support re-link between mint and verify silently drifted the fingerprint into
  the permanent park). `reconcile_reason` records WHY a human was fetched —
  `key-window-expired` / `in-flight-cap` / `idempotency-conflict` /
  `fresh-execution` — because every park looks identical in the invoice row and
  "Stripe's records disagree with ours" must not live only in a log line.
- **The charge phase has the log-and-swallow boundary its siblings have.** It was
  the only phase without one, and the likeliest thing to throw out of it was the
  interlock (`invoice_charge_attempts_unresolved_uq`) doing its job — which cost
  the rest of the batch and every later phase, once a minute. `mint`'s unique
  violation is now read for what it means: `skipped-unresolved-attempt`.
- **The stub can now tell a replay from a fresh execution** (`replayed` on the
  confirm fork) and carries `last_payment_error.code` on `retrievePaymentIntent`
  through the production normalizer. Before this, no test could have caught
  either the window assumption failing or a decline/auth-failure being
  mis-copied on the retrieve path.

### K.2.2 Amendments from the second adversarial round (2026-08-12, round 3)

Round 2 fixed "money charged on accident" hard enough to break the other half of
the same sentence. These are corrections to §K.2.1 above.

- **The fresh-execution park is narrowed to a capture.** `verifyByReissue` parks
  only when the un-replayed re-issue came back `succeeded` — the one case where
  THIS call moved money and a duplicate can exist. A fresh execution that ended
  terminally dead captured nothing, so it is resolved as attempt N's own known
  outcome and takes the ordinary dunning ladder, with
  `reconcile_reason = 'fresh-execution'` still stamped as the trail. As written
  in round 2 the park applied to EVERY execution — and `replayed` is `false` for
  every fresh execution, on the transport case the design itself calls the
  overwhelming one — so one blip plus one temporary decline left the invoice
  open, parked, at rung zero, with the `payment-unconfirmed:<id>` row
  suppressing the overdue net: never charged again, by any path.
- **"Does this invoice still want a card charge?" is asked before the key-window
  park, not after.** `parkForReconciliation` filters on `status='open'`, which a
  cash/check invoice still is, so an owner who was asked to bring cash was being
  told "we can't confirm your payment, please don't pay it again" and the
  invoice was leaving the dunning schedule for a staff worklist. The
  not-chargeable arm still stamps `reconcile_reason = 'key-window-expired'` when
  the attempt is past the window: the park and the push are withheld, the record
  is not.
- **The charge lane's failure arms re-read the invoice too** — as the count on
  `recordFailedAttempt`, now filtered on `status='open'`, whose row count gates
  the park push (`recordKnownFailure` returns it; outcome
  `skipped-already-settled`). Round 2 gave the VERIFY lane this guard and left
  the lane that actually charges cards without it, so an owner who paid manually
  during the Stripe round-trip still got "your card was declined — want to try a
  different form of payment?".
- **R15 is applied in the same order in both lanes:** cancel the dead intent,
  THEN `resolve` — because resolving is what opens the interlock and lets a
  fresh key exist. The verify lane had it backwards.
- **A throwing attempt is isolated to itself** (per-attempt try/catch, outcome
  `errored`). `claimUnresolvedForVerify` bumps `verify_count` for the whole
  batch before any row is worked and orders `updated_at ASC`, so one
  deterministic thrower burned a pass off every row behind it, every tick. The
  known thrower — the `charges` unique violation between the "already on the
  books?" read and the settle INSERT — is now handled as the flip arm it is:
  the money IS recorded, by the other path, so the attempt is closed `succeeded`.
- **Pending refunds are actually retried.** `settleInvoiceCharge`'s lost-race
  arm writes a `'pending'` refund row and every caller's failure branch said it
  was "left for retry" — and nothing retried it. No worker imported
  `refundsRepository`, and `charge.refund.updated` cannot arrive for a refund
  never created at Stripe, so one failed `createRefund` was a permanent double
  charge. New scheduler phase `duplicate-refund-retry`
  (`src/workers/duplicateRefundRetry.ts`, before the charge phase) claims
  `pending` refunds with no `stripe_refund_id` after a 5-minute grace and
  re-fires under **the same idempotency key** — `duplicateRefundIdempotencyKey`,
  keyed on our own refund-row uuid, now the single source for both callers. Past
  `DUPLICATE_REFUND_ABANDON_AFTER_HOURS` (24h, Stripe's documented key lifetime)
  it stops retrying — a key Stripe may have forgotten could send a SECOND refund
  — and reports the abandoned rows for a human. No DDL: `status`,
  `stripe_refund_id`, `created_at`, `updated_at` carry it. (The abandon report's
  shape and the sweep's third bound are corrected in §K.2.3.)
- **Timestamps read from `mode:'string'` columns go through
  `pgTimestampToDate`**, not `new Date(...)`, in both worker lanes. No live
  defect on Node 22 (verified by execution, not by reading) — the bare parse is
  the implementation-defined fallback rather than the spec'd ISO path, and the
  helper's own doc comment claimed V8 rejected these strings, which is false.
  Corrected there too.
- **Still true, and still not provable here:** the ~24h Stripe key window (now
  load-bearing in two places — the re-issue and the refund retry) is
  documented and stub-modelled, **never measured live**.

### K.2.3 Amendments from the final adversarial round (2026-08-13, round 4)

Round 3 built the refund sweep and shipped it without a deploy boundary. These
are corrections to §K.2.2 above.

- **The refund sweep has a deploy floor, and `reason` alone never was one.**
  `REFUND_SWEEP_FLOOR` (`refundsRepository.ts`) is a `created_at` bound applied
  inside `claimStalePendingForRetry`, so no caller can widen it. Without it the
  sweep would have re-fired **pre-deploy** rows: `settleInvoiceCharge`'s
  lost-race arm has stamped `reason='duplicate-invoice-settle'` since 2026-06-21
  (`cade494`) and BOTH the worker and `POST /invoices/:id/pay` call it, but
  until this branch the route fired its refund under
  `` `${idempotencyKey}:dup-settle-refund` `` — the CLIENT's request key. Nothing
  in the row distinguishes them, so re-firing one under
  `dup-settle-refund:<refundId>` is not a replay: Stripe has never seen that key
  and executes a SECOND full refund, unattended. Round 3's own doc comment on
  the claim asserted the opposite ("every one of its callers now does") and is
  corrected in place. **Operational requirement: the constant must be >= the
  deploy instant.** It is set to 2026-08-13; if this branch lands later,
  advance it first — a floor earlier than deploy re-opens exactly this.
- **The abandon report is classified, floor-aware, and loud once.**
  `findAbandonedPending` LEFT JOINs `charges` and returns an
  `AbandonedRefundClass` per row — `never-sent` (no `stripe_payment_intent_id`
  behind it: pre-Stripe-wire seed money from `cancelBookingService`, nothing in
  any dashboard to refund), `client-keyed` (a non-row-keyed reason, OR a
  `duplicate-invoice-settle` row minted below the floor: unreconstructible key,
  so CHECK Stripe before issuing anything), `row-keyed` (post-floor, the sweep's
  own, aged past the key window). One ERROR per class, each an instruction its
  reader can actually follow; round 3 sent one sentence — "refund by hand in the
  Stripe dashboard" — which was false for the first class and dangerous for the
  second. Each row is named at ERROR the first time a process sees it and
  counted at INFO after (`ALARMED_REFUND_IDS`), the verify lane's
  loud-once/quiet-after posture: at a one-minute tick an unresolved row emitted
  ~1,440 identical ERRORs a day, so the next real incident arrived pre-buried.
  The report is deliberately NOT floored — hiding what the claim refuses is how
  a double-charged owner ends up with no surface at all — and per-class counts
  ride on the tick result (`abandonedByClass`) so the split is assertable
  without scraping log text. An acknowledgement table is portal work and is
  still not built: a restart re-announces every outstanding row once, which is
  the right failure mode.
- **The verify lane's keep-the-park push is gated on the WRITE.** The arm that
  delivers a now-known failure to an already-parked invoice was guarded by the
  `status='open'` re-read alone. Every sibling gates on a row count from a write
  filtered `status='open'` (`recordFailedAttempt`, `parkForReconciliation`);
  this one was the miss, and an owner who paid manually in the gap between the
  read and the push got "your card was declined — want to try a different form
  of payment?" while holding a receipt. It now re-parks through
  `parkForReconciliation` — a no-op write on an already-parked invoice — purely
  to decide, in the same statement that authorises the push, whether the invoice
  is still open.
- **The last `new Date(pgString)`** (`stripeEventHandlers.ts`, the late
  `payment_failed` park copy) routes through `pgTimestampToDate`. No behavioral
  difference on Node 22, which is why nothing caught it; the point is that the
  sweep is now complete.
- **The replay detector was reading a header Stripe does not send — MEASURED.**
  A live test-mode probe (2026-08-13) replayed a same-key
  `paymentIntents.create` and dumped every response header: Stripe sends
  **`idempotent-replayed: true`** (idempot**ent**, not idempot**ency**), which
  is not either of the two documented spellings `replayedFromResponse` was
  reading. So `StripePaymentIntentResult.replayed` was `false` on every genuine
  replay and `reissueLooksReplayed` was in truth a ONE-signal function, resting
  entirely on the `created`-timestamp heuristic — which answers the common case
  correctly, which is why the suite stayed green. All three spellings are now
  read and the measured one is pinned by a seam unit test.
  **`original-request` is deliberately NOT read** as a corroborating signal: the
  probe measured only the replay case, Stripe stamps `request-id` on every
  response, and if `original-request` also appears on fresh ones then trusting
  it would make every re-issue look replayed — settling a genuine second charge
  as though it were the first. Measure a FRESH response before adding it.

### K.2.4 The refund key is stored, not reconstructed (2026-08-19)

From `designs/client-keyed-refund-recovery.md`. **No wire delta** — `wire.ts`
carries no refund shapes at all, so nothing here is client-visible and no
version moved. These are additions to §K.2.3, and one correction to what round 4
believed it had closed.

- **THE GAP round 4 named but did not close.** The retry sweep could only ever
  re-fire rows whose Stripe idempotency key was *reconstructible from the row*
  — `reason='duplicate-invoice-settle'`, key `dup-settle-refund:<refundId>`.
  Three other writers mint `'pending'` refund rows and key their post-commit
  `createRefund` on the **client's request `Idempotency-Key`**, a string that
  exists only inside that request's closure: booking cancel (owner
  `routes/bookings.ts`, staff `routes/staffBookings.ts`), group-class withdraw
  (`routes/enrollments.ts`), and the membership subscribe lost-race
  (`routes/memberships.ts`). When one of their post-commit calls failed — a rate
  limit, a 500, a dropped connection — **nothing anywhere retried it and the
  money never went back.** Round 4's classified report *named* those rows
  (`client-keyed`); naming is not returning.
- **The fix is a stored key, not a re-key.** `refunds.stripe_idempotency_key`
  (nullable text) records, in the same transaction that mints the row, the exact
  key the fire will send. `refundsRepository.createPending` takes it as a
  **required** argument — `null` is a statement, never a default — and the
  sweep's claim reads it. `settleInvoiceCharge` stores its row-derived key too
  (generating the row uuid app-side so the key exists before the INSERT), so all
  four writers converge on one predicate.
- **Why storage beats re-keying the three writers onto row-derived keys.**
  Re-keying reproduces F1's exact hazard: rows already on disk under client keys
  are indistinguishable from new ones by `reason` alone, so it would need its
  own `REFUND_SWEEP_FLOOR`-style date constant with the same advance-it-or-else
  footgun. A stored key needs no constant and no operator memory:
  **`stripe_idempotency_key IS NULL` IS the deploy boundary**, true row by row,
  immune to a deploy that slips a day and safe under a mixed-version fleet (an
  old-code instance mints a NULL-key row, which simply stays out of the lane).
- **The claim gained one lane and lost nothing.** `claimStalePendingForRetry`
  keeps every round-4 bound and ORs in `stripe_idempotency_key IS NOT NULL`
  alongside round 4's legacy lane (`reason='duplicate-invoice-settle' AND
  created_at > REFUND_SWEEP_FLOOR`), kept verbatim. **`REFUND_SWEEP_FLOOR` now
  gates only the legacy lane** — deliberately, so a floor sitting in the future
  for an unshipped deploy cannot also switch off the retry for rows that carry
  their own key. `retryOne` fires under
  `row.stripeIdempotencyKey ?? duplicateRefundIdempotencyKey(row.id)`, and both
  the fire and the retry build their Stripe params through ONE constructor
  (`lib/pendingRefund.refundCreateParams`) because a same-key replay requires
  byte-equal params — same key with drifted params is a 400 `idempotency_error`
  and the refund never lands.
- **One fire helper for all five sites.** `fireDuplicateRefundPostCommit` is
  replaced by `lib/pendingRefund.firePendingRefundPostCommit`, and the four
  route sites that hand-rolled `stripe.createRefund` inside
  `withMutation.postCommit` now call it. Their failures were previously an
  unstructured `withMutation` stderr line that did not name the refund; they are
  now a structured ERROR carrying refund id, PI, amount and the stored key.
  `PendingStripeRefund` and `PendingDuplicateRefund` collapse into one type.
- **`refund_status` gains a fourth arm: `'unroutable'`, terminal.** A cancel
  against a charge with **no `stripe_payment_intent_id`** (pre-Stripe-wire seed
  money) writes the row at `'unroutable'` with a NULL key instead of `'pending'`
  — there is nothing at Stripe to reverse and there never will be — and
  **announces itself at ERROR inside that same transaction**, never from the
  route's post-commit seam. `withMutation` skips `postCommit` outright on an
  idempotent replay, so the crash-then-replay arc lost the ONLY surface a
  terminal row ever gets: money owed, recorded, announced nowhere, permanently
  (adversary panel, 2026-08-20, proven with a planted row on :5433). The cost is
  a false alarm if the transaction rolls back — loud and recoverable, against
  silent and permanent. The owner-facing cancel copy, "Refund is on the way",
  **stands as-is over these hand-sent refunds by Allison's 2026-08-20 ruling.**
  Legacy `'pending'` rows of that shape are flipped once by
  `refundsRepository.markUnroutable` — which requires `stripe_idempotency_key IS
  NULL` in both its SELECT and its re-asserted UPDATE predicate, because a
  stored key is proof a Stripe call was aimed and flipping such a row would
  delete it from the retry lane forever — called at the top of every sweep tick;
  **the flip is the durable memory**, so unlike round 4's per-process
  `ALARMED_REFUND_IDS` a restart does not re-shout them and the report stops
  carrying them forever. No manual backfill, no runbook line. `ADD VALUE` is
  effectively irreversible in Postgres — accepted, because the arm names a real
  permanent business state. `sumNonFailedForCharge` counts `'unroutable'`
  toward the cumulative cap, which is correct: the obligation is recorded and
  nothing may double-mint against it. The webhook cannot reach these rows
  (no `stripe_refund_id` to match, and `findUnmatchedPendingForCharge` filters
  `status='pending'`).
- **The report gained a fourth class, `stripe-failed`.** `findAbandonedPending`
  widens to `status IN ('pending','failed')` with a predicate per status. A
  `'failed'` row is a refund Stripe CREATED and then failed (closed card
  account, R18/R19): the money did not return, no retry can help because the
  identity is spent, and until now the webhook flipped the row and it left every
  worklist forever. Deliberately **not** age-bounded — nothing about a terminal
  Stripe failure changes in 24 hours. The instruction is "issue a FRESH refund
  from the dashboard", which is safe precisely because a failed row drops out of
  `sumNonFailedForCharge`. **Allison ruled 2026-08-20: INCLUDE AS-BUILT** — the
  unbounded, all-history count is accepted, and the future portal staff
  reconciliation surface (F2) is this class's exit state. It remains technically
  severable; nothing else depends on it. (An earlier draft of this section dated
  both this and the copy ruling 2026-08-19; that date's only ruling was the two
  flagged push titles.)
- **The accepted `Idempotency-Key` header shrank from 255 to 204 characters —
  the only client-visible behavior change in this design (2026-08-20).** The
  bound is computed: Stripe's own 255-char key limit minus the longest suffix
  any route appends before handing a derived key to Stripe (at the time of this
  design, `:enroll-unwind:<uuid>` at 51 — the list is
  `STRIPE_DERIVED_KEY_SUFFIXES`, `src/db/mutation.ts`). A 255-char client key
  used to mint derived keys Stripe rejects outright; once
  `refunds.stripe_idempotency_key` stores such a key, the sweep would re-send
  an unsendable key for the full 24h window. Over-length keys now 400 at the
  door with the arithmetic in the message. Both clients mint 36-char uuids, so
  real traffic has ~5.6× headroom.
  **Superseded the same day — the accepted bound is now 206, see §L.4.** Wire
  1.11.0 deleted `unwindCapturedIntents` and with it the `:enroll-unwind:<uuid>`
  suffix, and added `:dog:<uuid>:capture` at 49. The number here is left
  standing rather than silently overwritten because the point of this list is
  that the bound is DERIVED from what the code sends: it moves whenever the
  suffixes move, and a paragraph asserting a stale derivation next to the words
  "the bound is computed" is the same class of instrument dishonesty the list
  exists to prevent.
- **The `never-sent` class survives in the code but should always read 0.** The
  flip empties it at the top of the same tick; it remains as the honest answer
  for a row a batched flip has not reached yet, not as a standing class. The
  round-4 saturation pin moved with it: a report page can still be buried, but
  by `client-keyed` rows rather than never-sent ones.
- **The named page is ordered by ACTIONABILITY, and buried classes re-alarm on
  growth (corrected 2026-08-20, adversary round 3).** The sentence above used to
  end "…a frozen, finite set", arguing saturation was harmless because the only
  class that could bury the page could not grow. **This diff made that false and
  the panel proved it on :5433**: `stripe-failed` rows are terminal and
  unbounded by age, so they are always the oldest rows in the result and 20+ of
  them owned the `created_at`-ordered page permanently. Compounding it, the
  buried-class alarm keyed on a once-per-process-per-class boolean, so ticks
  carrying genuinely new abandoned money emitted **zero** ERRORs and only a
  climbing INFO. Two fixes, per Allison's 2026-08-20 ruling (her include-as-built
  ruling on the class itself stands — unbounded count, no age bound):
  `findAbandonedPending` orders the page `status='pending'` first and
  `created_at` second, so actionable rows take the 20 slots and a failed row can
  never evict a pending one; and the boolean sentinel becomes a per-class
  **last-announced-count mark**, so growth past the level this process last
  announced is a fresh ERROR while an unchanged count stays INFO. One accepted
  silence remains (final panel pass, 2026-08-20): a fully page-buried class
  whose count shrinks and regrows to at or below the last announced level
  stays INFO in that window — resetting the mark on decrease would re-shout
  already-announced rows. The naming path re-bases the mark downward, which
  narrows this window rather than widening it. The unbounded per-class counts
  that feed `abandonedByClass` are untouched by either change.
- **The stub stopped counterfeiting refunds.** `_stripeStub.createRefund` minted
  a fresh `re_*` on **every** call regardless of key, so a sweep that
  re-EXECUTED instead of replaying passed the suite identically to a correct one
  — the confirm verb got its replay store on 2026-08-12 and this verb did not.
  It now models Stripe's idempotency layer (same key + same params → the same
  `re_*`; same key + drifted params → `idempotency_error`), a
  `refundLandsThenThrows()` knob for the lost-response case, a per-PI cumulative
  refundable cap that throws `charge_already_refunded`, and `executedRefunds()`
  so "exactly one refund exists for this money" is assertable rather than
  hopeful. Each was proven red before it was trusted.
- **What is measured and what is not.** Same-key `paymentIntents.create` replay
  was measured live 2026-08-13; same-key **refunds.create** replay is NOT, and
  neither is the `charge_already_refunded` code nor whether
  `charge.refund.updated` fires for an instantly-succeeded refund. All three are
  now questions P1–P3 in `npm run probe:stripe`, which **a human runs** —
  nothing in `npm run gate` calls Stripe. Every bound in this change is safe
  under any answer; P1 is the only one that could change the build (a refund
  that does not replay would mean disabling the sweep). The ~24h key lifetime
  itself remains documented, never measured.

## L. Per-dog partial success on enrollment + manual capture (wire 1.11.0, 2026-08-20)

Allison, 2026-08-12, verbatim: *"it shoudl report per dog. make as granular as
possible. the idea is to book in bulk, but if one dog fails a check, that should
be surfaced, not transactional where we fail the entire ting"* — under her
standing money rule: *"i dont want money charged on accident or things not
getting charged."* Design: `designs/partial-success-enrollment.md`.

### L.1 `allow_partial` is the degrade boundary, not the version

`POST /enrollments` body gains optional **`allow_partial?: boolean`** (default
`false`).

- **With it:** the route enrolls every dog that passes its checks and reports
  every dog that doesn't, per dog, with the exact reason. Response is
  `EnrollmentResultWire` — **201 when ≥1 dog enrolled, 200 when none did.**
  Never an error status: `withIdempotency` cannot store a thrown response, and
  mobile's `apiClient` throws on any non-2xx, so a 422-with-successes would
  deliver committed enrollments inside an exception and discard them.
- **Without it:** today's `201 BookingWire[]` and all-or-nothing semantics,
  byte-for-byte. Old mobile does `raw.map(toBooking)` on this response; handed
  an envelope it would TypeError into its submit catch and render "something
  went wrong" while dogs were enrolled and charged. The opt-in field makes that
  degrade unreachable — old clients never send it, so they are never handed one.
- Omitting the field hashes identically to a pre-1.11.0 body, so no in-flight
  `Idempotency-Key` changes meaning.

### L.2 The per-dog reason vocabulary

`EnrollmentDogFailureReason`, one per unenrolled dog. Anti-enumeration is
preserved per-dog: `not_found` answers identically for "not yours" and "doesn't
exist".

| reason | when | detail carried |
|---|---|---|
| `not_found` | dog is not the caller's, or doesn't exist | — |
| `already_enrolled` | live bookings for this (cohort, dog) | — |
| `eligibility_missing` | R7: completed none of the class's OR-prereqs | `missing_prereq_alternatives` |
| `vaccine_missing` | group-class-gating vaccine absent/expired | `missing_vaccines` (omitted on the trigger-race path, which has no structured detail) |
| `seat_shortfall` | more passing dogs than seats — **nobody seated** | `seats_remaining` |
| `charge_failed` | the authorization was refused, released, or belongs to an earlier request | `charge_blocker`: `declined` / `authentication_required`, **or OMITTED** |
| `charge_unverified` | the authorization is still verifying | — |

**`charge_blocker` is optional, and an absent one is a real answer** (round-1
panel, R5). Two arms reach `charge_failed` with no cause to name, and both used
to fabricate `declined`: a hold found `canceled` (a same-key sibling's failure
path released it, or Stripe expired it — the card was never asked), and an
adopted `succeeded` intent whose money is already recorded against an earlier
request (§L.4, replay table row 6). Telling an owner their card was declined
sends them to change a working card, which is the exact category error wire
1.9.0 was cut to fix. Clients must render a blockerless `charge_failed` with a
neutral sentence and must never infer a decline from the reason alone.

`charge_unverified` is the manual-capture answer to `processing`, and it is a
sentence that could not be said before: an authorization still verifying holds
**no captured money and cannot capture itself**, so nothing will be charged, the
hold expires on its own, and the owner may retry shortly. `charge_blocker` never
carries `processing` — its copy sends an owner to another card, and doing that
while money may be moving is the reachable double charge.

Enrolled dogs carry `payment_state`: `'paid'` (captured), `'pay-later'` (open
invoice), `'pending'` (enrolled, capture unfinished — the reconciler owns it).
`total_captured_cents` counts **only money that actually moved**; a `pending`
dog contributes zero. Order of `results` is REQUEST order — the order the owner
picked their dogs — not work order.

### L.3 Capacity: the server never auto-picks

More passing dogs than seats → **nothing is seated, nothing is captured**, and
every passing dog reports `seat_shortfall` + `seats_remaining`. "2 seats left —
choose which dogs take them" is a sentence an owner can act on; "we alphabetized
your dogs by internal id" is not. Checked twice: advisory (before any Stripe
call, so the choice never touches a card) and authoritatively under the cohort
row lock. The schema CHECK `filled <= capacity` remains the unbypassable floor.

The authoritative arm **returns** its 200 envelope rather than throwing, which
is a deliberate departure from the design's §3.5.2 (ratified by the round-1
panel). Throwing rolls back the idempotency claim, so a same-key retry re-runs
the pre-tx phase, re-asks Stripe under `<K>:dog:<id>`, and meets the holds this
request just cancelled — reporting every dog `charge_failed` instead of
`seat_shortfall`. The retry would be strictly *less* true than the first answer.
Nothing but the claim is written on that path, so committing costs nothing and
makes the answer stable.

**Every refusal envelope is idempotency-recorded, not just that one** (R10,
2026-08-20). The three arms that answer 200 with nobody enrolled — advisory seat
shortfall, every dog failing a check, every survivor's card refusing — used to
return before the mutation layer ran at all, so nothing recorded the answer. A
same-key duplicate arriving after the state changed (a seat frees, a prereq
clears) therefore re-ran the whole pre-tx phase and could DIVERGE into a real
enrollment and a real charge, behind a screen that had already said nothing was
charged. Same key, same answer; these arms claim and store their 200 with no
Stripe traffic and no domain writes. A dog whose problem is FIXED resubmits
under a fresh key, which is what mobile mints (§4 row 2, unchanged).

### L.4 The money layer: authorize → enroll → capture

Both response shapes go through **one** money layer. `POST /enrollments` pay-now
is now **manual capture** — the enrollments slice of
`designs/money-safety-rollback-and-replay.md`.

1. **Peek** `peekCompletedIdempotency` before any Stripe call.
2. **Owner-level gates** (card on file, agreements) — whole-request, thrown.
   There is no per-dog story for them: no dog can enroll without a card.
   (R14 amendment: only the per-dog gates — vaccine, eligibility — split.)
3. **Advisory per-dog pre-flight** on the pool. Dogs that fail here never reach
   Stripe, which is what keeps failed checks off the owner's card statement.
4. **Authorize** one PaymentIntent per surviving dog, `capture_method: manual`,
   key `<K>:dog:<dogId>`. Resting status `requires_capture` — funds held,
   nothing moved.
5. **One transaction** under the cohort row lock: authoritative per-dog
   re-checks, capacity, then one **SAVEPOINT per dog** (Drizzle's nested
   `.transaction()`, verified against the driver — a dog whose insert trips a
   gate trigger fails alone and its siblings' rows survive the same tx).
   Pay-now writes its `charges` row at `'requires_payment'`, the honest status
   for a hold.
6. **Capture after commit**, key `<K>:dog:<dogId>:capture`, then flip the row to
   `'succeeded'` and amend the stored idempotency response so a later replay
   tells post-capture truth (`updateStoredResponse`, new).

**Three invariants, enforced and asserted (not narrated):**

1. **Capture only an intent whose RETRIEVED status is `requires_capture`.** Not
   the status a confirm returned — that can be a Stripe idempotency replay of a
   state that has since moved.
2. **Cancel only holds this request created or adopted; never a captured one.**
   Release RETRIEVES first for the same reason capture does: a snapshot can
   name a state that has moved, and `succeeded` / `canceled` / `processing` are
   all uncancellable for different reasons.
3. **`createRefund` is never called from any enrollment failure path.**
   Structural: `lib/enrollmentPartial.ts` does not import it. `refunds` rows
   stay exclusive to the withdraw arm (R35).

**A declined dog fails alone with ZERO unwind** — nothing was held for it, and
its siblings' holds are still wanted. A dog whose authorization rests at
`requires_action` is the one refusal that IS cancelled (R2): that intent can
still advance on its own, and under manual capture advancing lands it at
`requires_capture` — a live hold nobody owns — while the `charge_failed` copy
has already sent the owner to mint a second one on a fresh key.

**Hold release is registry-scoped, not catch-scoped** (R1, the round-1
BLOCKER). Every intent this request learns the id of is recorded the instant
Stripe returns one, BEFORE anything interprets the result, tagged with
provenance read off `Idempotency-Replayed`: `fresh` (Stripe executed our
confirm), `replayed` (an earlier request under this same `<K>:dog:<id>` created
it), `adopted` (we could not tell — reachable only from the thrown card fork,
which never carries a live hold). The outermost boundary of BOTH response
shapes releases whatever is still undecided in a `finally`, so a Stripe
transport failure on dog N's confirm releases dogs 1..N−1's authorizations
instead of stranding them for ~7 days with nothing in the system holding their
ids. A `replayed` intent is never cancelled by us.

**Two arms hand everything back instead of releasing**: a committed enrollment
(its holds are captured or the reconciler's) and `idempotency_inflight` / a
replayed claim (a sibling under this key is enrolling against these intents).
The second stays WHOLESALE rather than narrowing to "release the fresh ones",
because two concurrent same-key requests both authorize before either claims:
the one that confirmed FIRST holds a genuinely `fresh` intent the other has
already replayed and is capturing. Being wrong in this direction costs a hold
that expires; being wrong in the other costs a dog in class nobody was charged
for.

**The accepted `Idempotency-Key` header is 206 characters** (was 204 before
this design; see the §K bullet it supersedes). Derived, not chosen: Stripe's
255-char limit minus the longest suffix any route appends, which is now
`:dog:<uuid>:capture` at 49. `:enroll-unwind:<uuid>` (51) was deleted with
`unwindCapturedIntents` — manual capture releases a hold, and
`cancelPaymentIntent` takes no idempotency key at all. Leaving a dead suffix in
the list to "be safe" would defeat the list. Both clients mint 36-char uuids,
so real traffic is unaffected either way.

**The replay table's rows 6 and 9 are corrected** (R4). A same-key retry that
lands past our own 24h idempotency sweep while Stripe's key window is still
open can retrieve a `succeeded` intent whose money an EARLIER request already
recorded — money that may since have been refunded at withdraw. Writing a
second `charges` row for it trips `stripe_payment_intent_id UNIQUE`; that
violation is read as the signal it is. The dog is NOT enrolled, its savepoint
rolls back, and it reports `charge_failed` with the blocker OMITTED. No 500,
and no enrollment on money that did not move.

### L.5 What changed for existing clients

One statement-visible change reaches even clients that never send
`allow_partial`: **a failed enrollment now releases a hold instead of refunding
a capture.** An owner who used to see "charged $360" followed by "refunded $360"
now sees a pending authorization that quietly disappears. Strictly safer; flagged
to Allison as Q4 of the design.

Consequently the claim that "the existing enrollment suite runs unmodified" is
**false**, and three of its tests were amended rather than deleted or skipped:
the full-cohort unwind and the post-capture in-tx failure now assert
`cancelPaymentIntent` + **zero** refunds, and the declined-plus-processing test
asserts **one** cancel, not two — no cancel is attempted on a `processing`
intent, which is precisely the call the old unwind made and could not complete
(its failure arm was `log.fatal('STRANDED MONEY')`). The round-1 panel ratified
all three amendments: each keeps its subject and TIGHTENS it (`createRefund ===
0` and `capturePaymentIntent === 0` were added where neither existed), nothing
was deleted and nothing was skipped, and the design's §9.10 "unmodified" claim
was the error.

The `charge_blocker` change in §L.2 is the second statement-visible one, and it
reaches `allow_partial` clients only: a `charge_failed` row may now arrive with
no blocker at all. A client that treated `reason === 'charge_failed'` as
"declined" would show a false decline; the field, not the reason, is the cause.

### L.6 The capture reconciler

New scheduler phase (`workers/captureReconciler.ts`), between the verify lane
and the charge lane. Manual capture creates exactly one new state — enrolled,
capture unfinished — and this phase owns it. Per tick it claims group-class
enrollment charges at `'requires_payment'` with a PaymentIntent, older than 5
minutes, retrieves each, and:

- `requires_capture` → capture under `reconcile:charge:<id>:capture` (derived
  from OUR row id, because the client's key may be swept past Stripe's window)
  and flip to `'succeeded'`;
- `succeeded` → already captured; write the missing flip, never a second
  capture;
- `canceled` **and the dog is still enrolled, with no open invoice AND no
  succeeded charge for that (cohort, dog)** → **ERROR alarm, loud once per
  process.** This is money we will never collect for a class we will deliver —
  the "things not getting charged" half of the rule, and the one state here that
  needs a human. The third clause is R6: without it, an ordinary sequence
  (pay-later enroll → Pay now → 3DS/decline writes a dead `requires_payment`
  row → owner retries on another card and the invoice is paid) pages a human
  about money already in the bank, and an alarm that fires wrongly stops being
  read;
- anything else → left alone, quietly. `POST /invoices/:id/pay` writes
  `'requires_payment'` group-class rows too, on automatic-capture intents it
  then cancels; a phase that shouted about another lane's rows once a minute
  would bury the alarm that matters. The `succeeded` arm above is the one
  deliberate exception: it is lane-agnostic, because if a foreign row's intent
  really did succeed then `'succeeded'` is the honest status for it and the
  webhook would have written the same flip.

**The worklist has a lease and an exit** (R3). The claim takes the oldest rows
by `updated_at` and bumps them, so working a row sends it to the back of the
queue — the lease IS the rotation, and no row can hold the front. A row still
stuck 24 hours after it was minted stops being claimed and is REPORTED instead:
named individually the first time this process sees it, split by whether a human
actually has money to collect (an enrolled, uninvoiced, uncollected dog) or the
row is bookkeeping (withdrawn, invoice-covered, or paid on another row), with a
re-alarm when the population GROWS past what this process last announced.
Neither existed in the first build, and without them a `lost-hold` — which
writes nothing, by design — held the front of a `created_at`-ordered page
forever while newer capturable holds were never scanned. Both halves mirror
`duplicateRefundRetry`. The 24h bound here is about ATTENTION, not key safety:
the capture key is derived from our own row id and every capture retrieves
first, so nothing about age makes a retry dangerous — it just makes it futile.

**The claim cannot fully separate the lanes, and does not pretend to.** It
filters `purpose = 'group-class'`, but the invoice lane writes rows with the
same purpose and the same cohort/dog stamps and `charges` has no `invoice_id`
to discriminate on. The retrieve is therefore the authority for what gets acted
on, and the abandon window is what stops a foreign row from occupying the
worklist forever. Closing it properly is DDL work and deliberately out of scope.

**No DDL.** `'requires_payment'` is an existing `charge_status`; the envelope is
response shape only; the reconciler reads existing columns (`status`,
`stripe_payment_intent_id`, `cohort_id`, `dog_id`, `created_at`, `updated_at`).

### L.7 Per-dog copy — APPROVED AS DRAFTED (Allison, 2026-08-20)

The backend emits **no** per-dog prose: `EnrollmentDogResultWire` carries a
reason code and structured detail, and the sentences are mobile's to render.

**Allison ruled on this table 2026-08-20: approved as drafted, and it is the
copy OF RECORD, verbatim.** Implemented client strings conform to these rows;
an approved next action that turns out to be technically impossible is stopped
on and reported to her, never quietly substituted. (The round-1 panel found all
nine implemented mobile strings diverging from this table, two of them swapping
the approved next action — that is a mobile-repo finding, recorded here because
this table is where the ruling lives.)

One row this table does not yet cover, added by R5: a `charge_failed` with
`charge_blocker` OMITTED. It needs a neutral sentence that asserts no cause —
drafted by the mobile lane and flagged for Allison, not approved here.

| reason | sentence | next action |
|---|---|---|
| `not_found` | "We couldn't find this dog on your account." | Back to dog picker |
| `already_enrolled` | "Already in this class." | none — a calm fact, not an error |
| `eligibility_missing` | "{Dog} needs to finish {Class} first." | Deep-link to that class |
| `vaccine_missing` | "{Dog} is missing {Vaccine}." | Deep-link to add that vaccine |
| `seat_shortfall` | "Only {n} seats left — choose which dogs take them." | Back to select-dogs, survivors preselected |
| `charge_failed` (`declined`) | "{Dog}'s card was declined." | Change card |
| `charge_failed` (`authentication_required`) | "{Dog}'s card needs verification." | Change card |
| `charge_unverified` | "Still checking with the bank — no charge will complete. Try again in a minute." | Retry later; **never** "try a different card" |
| `payment_state: 'pending'` | "{Dog} is enrolled — payment is still completing." | none; never a green check on money |


### L.8 What this does NOT close (round-1 fix round, 2026-08-20)

Named rather than implied, because every one of these looks like coverage from
the outside.

- **A confirm that LANDS at Stripe and then loses its response** strands that
  one dog's authorization. The registry can only hold ids Stripe told us; a
  `StripeConnectionError` raised after the intent exists never gives us one, so
  nothing can cancel it and it expires on the card network (~7 days,
  documented, never probed on this account). Recovering it would mean
  re-issuing the confirm under the same key purely to learn the id, which can
  CREATE the intent when the first attempt never landed. Not built.
- **A losing same-key request leaks the holds it minted for dogs the winner
  never authorized.** The `idempotency_inflight` / replayed carve-out is
  wholesale (§L.4), so a loser whose survivor set is a superset of the winner's
  — a dog whose vaccine cleared between the two advisory pre-flights — leaves a
  hold nobody will capture or cancel. It expires. Narrowing it to "release the
  fresh ones" was tried and rejected: it re-opens the enrolled-and-never-charged
  race the carve-out exists for, which was proven against the suite.
  **"Tried and rejected" is true of the PROVENANCE-based narrowing only.** A
  second narrowing remains AVAILABLE and unimplemented: the winner's stored
  envelope enumerates the dogs it actually sent to Stripe, so a registered hold
  for a dog ABSENT from that list cannot be the winner's capture target and is
  safe for the loser to release — which is a fact about the outcome rather than
  about who executed a confirm, and so does not re-open the race above.
  Defence-in-depth only, left at the round cap (design ADDENDUM 2, 2026-08-20);
  the hold it would recover expires on its own either way.
- **Per-intent provenance rests entirely on `Idempotency-Replayed`.** That
  header's real spelling was measured live (2026-08-13); nothing re-measures it.
  If it regressed to unread, every replay would read as `fresh`. The two arms
  above release nothing at all, which is what keeps that regression from
  becoming a cancelled hold the winner needed.
- **The reconciler's worklist still cannot exclude the invoice lane** (§L.6).
  Foreign rows are leased, resolve to `released` / `not-capturable` each tick,
  and age out at 24h into the bookkeeping half of the abandon report.
- **The abandon report's uncollected/bookkeeping split is computed for the
  capped page only.** The total is unbounded and honest; the split is not, and
  says so. Since the round-2 fix the ERROR-class growth re-alarm keys off the
  UNCOLLECTED count rather than the total (it fired for pure bookkeeping
  otherwise), so this bound now also bounds that alarm: uncollected money
  arriving BEHIND the page cap raises the total, not the split, and is
  reported at INFO instead of ERROR. Closing it needs a SQL-side count of the
  three-part `owed` predicate, which does not exist.
- **A crash between the enroll commit and the capture leaves the STORED
  idempotency body understating the money.** The transaction stores
  `payment_state: 'pending'` + `total_captured_cents: 0`; the post-commit
  capture amends it. If the process dies in between — or the amend itself
  throws, which is now swallowed rather than 500ing — the capture reconciler
  takes the money minutes later and **never touches the stored body**, so a
  same-key replay keeps replaying the pre-capture snapshot until the 24h
  idempotency sweep drops the row. Mobile renders its pending line for a card
  that WAS charged. Transparency residual only: the money cell holds (one
  capture, one charge row), `GET /enrollments` and the charges rows are
  correct throughout, and a fresh key gets fresh truth. Not fixed — amending
  another request's stored body from a worker means the worker owning a
  response shape it has no other reason to know.
- **Nothing here has been run against real Stripe, real concurrency, or a
  device.** Manual-capture behavior, the ~7-day authorization expiry, and
  Stripe's ~24h key lifetime are documented and stub-modelled, never measured.

## M. Withdraw settlement under manual capture (wire 1.12.0, 2026-08-21)

The withdraw arm's money settlement, respecified. Design of record:
`designs/partial-success-enrollment.md` ADDENDUM 3. This section AMENDS the
2026-06-09 amendment's item 2 (§ "group-class enrollment payments + per-dog
withdraw"), which described a two-arm settlement written for automatic capture.

**Why it had to change.** Manual capture (1.11.0) changed what a
`'requires_payment'` group-class charge row MEANS — from a dead attempt to a
live authorization on the owner's card — and the withdraw arm was never
respecified for it. Proven end-to-end on 2026-08-20: enroll pay-now with both
capture attempts failing → withdraw returns `200 {refunded_cents: 0}` having
cancelled nothing → the next capture-reconciler tick CAPTURES 12000c for a dog
with zero live bookings, reports it as an ordinary `'captured'`, raises no
alarm, and no verb can recover it. Allison's ruling the same day: *"as a user it
should be very clear what is happening with my money. no uncertains"*.

### M.1 The response

`POST /enrollments/:cohortId/withdraw` → 200 `EnrollmentWithdrawResultWire`
(the shape's first appearance in `wire.ts`; it lived as an inline route type
until now, a DRIFT-26-class gap this partially closes):

```
{ withdrawn: true, refunded_cents: integer, money_outcome, released_cents? }
```

`money_outcome ∈ 'refunded' | 'released' | 'release_pending' | 'voided' |
'refund_manual' | 'none'` — exactly one per withdraw. `released_cents` is
present **iff** the outcome is `'released'` or `'release_pending'`;
`owed_cents` **iff** `'refund_manual'`. `refunded_cents` keeps its R30
semantics exactly (cents on their way back to the card) and is 0 for every
non-`'refunded'` outcome.

**Two invariants the arms enforce structurally, not by discipline** (§A3.15,
2026-08-21):

- **`'refunded'` is asserted iff THIS request minted a pending refund**, and
  `refunded_cents` equals that mint. A computed `maxRefund` of 0 mints nothing
  and reports `'none'` — true, nothing is left to return — rather than "your
  $0.00 refund is on its way". Every arm reads its outcome off the mint's
  return value, so the wire's own `refunded ⇒ refunded_cents > 0` rule cannot
  be violated by adding an arm.
- **Row flips are independent of the envelope.** An arm that specifies a status
  flip applies it whatever the mint decides: ledger honesty is not contingent
  on what the owner is told.

Strictly additive: old clients read the old two fields unchanged, and mobile
≤1.11.0 discards the body entirely, so the degrade is a non-event. Reusing bare
`refunded_cents` was rejected because `0` is the same byte for "never charged",
"hold released", "invoice voided", and "we captured your money and told no one"
— and the last of those was the bug.

### M.2 The settle table, exhaustive by charge-row state

Priority order; **at most one arm fires**, which is why the two `${K}:refund`
mint sites cannot collide inside one request.

| In-tx state (authoritative) | Action | Envelope |
|---|---|---|
| Open invoice, `markVoid` flips it | void (unchanged, R29/R11) | `voided`, refunded 0 |
| Succeeded charge **already covered** by non-failed refunds | **SKIP — already settled.** Continue the priority order | (falls through to the next row) |
| Succeeded charge, PI non-null | mint pending refund, `maxRefund = amount − sumNonFailed` (R9), stored key `${K}:refund`; fired post-commit, sweep re-fires | `refunded`, refunded `maxRefund` |
| Succeeded charge, PI NULL | one ERROR naming owner/charge/amount — the tripwire; **nothing is minted** (see M.5) | `refund_manual`, `owed_cents` = R9 remainder, refunded 0 |
| Capture-pending row, pre-tx verdict `released` | flip the row `'failed'` — the established canceled→failed mapping (`stripe.ts` `stripeIntentStatusToChargeStatus`), which also ends the reconciler's claim on it | `released`, `released_cents` = amount |
| Capture-pending row, pre-tx verdict `refunded` | flip the row `'succeeded'` (the money DID move), then mint the refund exactly as the succeeded arm does | `refunded`, refunded `maxRefund` |
| Capture-pending row, pre-tx verdict `release_pending` | row LEFT at `'requires_payment'` deliberately — the reconciler must keep claiming it (M.4) | `release_pending`, `released_cents` = amount |
| None of the above | — | `none`, refunded 0 |

**No DDL.** The release flip reuses `'failed'`; `refunds.stripe_idempotency_key`
already exists. A `'canceled'` arm on `charge_status` was rejected: it is
permanent enum surgery, it forks the established mapping, and every reader of
`'failed'` already means "no money moved on this charge" — exactly true of a
released authorization.

### M.3 Request order, and where the Stripe calls live

1. **Peek** (`peekCompletedIdempotency`) before any Stripe call. A replayed
   withdraw returns its stored answer with ZERO Stripe traffic instead of
   re-deriving a verdict against state its own first attempt moved.
2. **Advisory guards** on the pool — cohort live, dog owned, live bookings
   exist, pre-start window open. The same four the transaction re-checks
   authoritatively under the cohort lock (R22); running them first is the money
   rule that **no Stripe verb ever fires for a request the tx would refuse**.
3. **Advisory money-state read**, in the table's priority order. Only a live
   authorization needs Stripe.
4. **Pre-tx Stripe settle** (`lib/withdrawSettlement.ts`): retrieve, then act on
   the LIVE status. Cancellable → cancel now; the cancel returning IS the
   release. Cancel throws → re-retrieve once: `succeeded` ⇒ refunded,
   `canceled` ⇒ released, `processing` ⇒ release_pending.
5. **The transaction** — unchanged skeleton (lock → guards → soft-cancel
   bookings → `bumpFilled(-1)`) plus the M.2 table.

Every Stripe verb is pre-tx or post-commit: R5 (no Stripe call inside a DB
transaction) holds. Cancelling INSIDE the tx was rejected for that reason —
Stripe's own cancel/capture mutual exclusion already buys the same
exactly-one-of-two without a Stripe call under a held cohort lock.

**The race.** Cancel and capture are mutually exclusive terminal transitions on
one PaymentIntent and Stripe serializes them; that is the lock, and no DB lock
is added. Cancel wins ⇒ any capture meets `canceled` and refuses ⇒ the owner was
told `released`, truthfully. Capture wins ⇒ the cancel throws, the re-retrieve
reads `succeeded`, the withdraw takes the refund leg ⇒ the owner was told
`refunded`, truthfully. The pre-tx placement is also what closes the
enroll-commit → withdraw → `captureHeldDogs` amplification: by the time any
capture reaches Stripe the intent is already terminal. `captureHeldDogs` itself
needs no change, and should not be "fixed".

**Abort rule.** A retrieve or cancel with no readable answer ABORTS the whole
withdraw (rethrow; the tx has not run, so nothing changed and the owner
retries). Named residual: a cancel that LANDED before its response was lost
leaves a released hold on a still-enrolled dog — the reconciler's
`canceled`+owed arm pages that as LOST HOLD (loud, never silent), and the
owner's retry heals it (`canceled` at retrieve ⇒ released).

### M.4 The capture reconciler gains a precondition and two arms

- **`requires_capture` asks `enrollmentStillOwesMoney` FIRST.** Owed → capture,
  exactly as before. **Not owed → release**: cancel, flip the row `'failed'`,
  outcome `'withdrawn-released'`. A cancel that genuinely fails is
  `'still-failing'` and retried; **capture is never attempted on a not-owed
  row.** ~~The predicate itself is unchanged — it is asked at two new
  moments.~~ **SUPERSEDED (§A3.16, 2026-08-22): the predicate's succeeded
  clause IS respecified** — it consumes
  `chargesRepository.findUnsettledSucceededCharge` (the ONE succeeded-class
  money read: newest-first, first positive-remainder row), so a
  fully-refund-covered charge reads NOT collected and the shadow-window
  re-enrollment is captured, never released. The raw
  `findSucceededForCohortDog` is DELETED — a read that can answer "paid" for
  money already returned must not stay reachable. Consumer walk and the
  design record: `designs/partial-success-enrollment.md` §A3.16.
  _(This supersession was typed by the orchestrator per Allison's 2026-08-20
  scale-down ruling — the §A3.16 builder was stopped before its doc pass;
  the code and tests it describes were verified landed: scoped 115/115,
  gate 1194/1194.)_
- **AMENDED AGAIN (§A3.17, 2026-08-22) — the predicate is ENROLLMENT-scoped,
  and so is every arm that consumes it.** §A3.16 unified the read but left it
  keyed on `(cohort, dog)`, and a `(cohort, dog)` is **not an enrollment**:
  withdraw + re-enroll mints a second one under the same key, and the read fell
  through a fully-covered newest row to ANY older remainder-positive one —
  including the previous enrollment's. Two legitimate old-remainder shapes
  reach it, neither anomalous: a `refund_manual` NULL-PI row (remainder-positive
  forever, §A3.15 finding 1) and a refund the bank terminally FAILED (drops out
  of `sumNonFailedForCharge`, R18/R19). Measured end-to-end: an enrolled dog's
  live authorization was CANCELLED, the class delivered, nothing collected, and
  the LOST-HOLD alarm could not fire because it lives behind the same predicate
  that lied.
  - **Identity, not time.** Every group-class charge now stamps
    `charges.booking_id` with its enrollment's **anchor** (the
    earliest-scheduled booking row minted in the same tx/savepoint) at all four
    mint sites — both enroll paths and both invoice-lane paths, the latter
    resolving the anchor at mint time and writing NULL under the R11
    worker/withdraw race. A charge belongs to an enrollment iff its anchor is in
    the current live booking set, or — for legacy NULL-anchor rows only —
    `created_at >= min(created_at)` over that set (`>=` is inclusive because
    Postgres `now()` is transaction-start-stable, so a legacy enroll tx's
    bookings and its charge carry EQUAL timestamps). One rule, one module:
    `src/lib/enrollmentIdentity.ts`. **No DDL, no migration, no backfill** — the
    column already existed and the time rule retires itself as those rows age
    out. `invoices.booking_id` is deliberately NOT stamped.
  - `findUnsettledSucceededCharge` takes a **required** `enrollment` argument
    (the compiler migrated every consumer); within-enrollment newest-first
    fall-through survives, cross-enrollment fall-through is abolished, and the
    read's own doc-comment promise — "an older partial remainder … is not this
    withdraw's business" — is true for the first time.
    `findPendingCaptureForCohortDog` refuses a STAMPED row of another
    enrollment; its documented bounded-failure window narrows to
    within-enrollment rows and is otherwise unchanged.
  - **All three reconciler arms ask a ROW-SCOPED question first** — "is the
    enrollment THIS CHARGE belongs to still live?" — before any money question.
    Capture arm: dead enrollment ⇒ release, never capture, **regardless of what
    the current enrollment owes** (this closes a double-collect: a withdrawn
    enrollment's `release_pending` hold was captured beside a re-enrollment's
    own failing one). LOST-HOLD arm: a canceled row of a dead enrollment is
    quiet `'released'`; a canceled row of the LIVE enrollment pages even when an
    old remainder exists. Abandon split: uncollected iff the row's own
    enrollment is live AND owed. `settlePostWithdrawRefund`'s `stillEnrolled` is
    row-scoped too, so an old `release_pending` capture completing after a
    re-enroll now REFUNDS instead of silently paying for the new class (Q-E,
    default YES — Q-B extended to the re-enrolled case). The release arm's log
    line was reworded to state the branch's actual basis.
  - **The withdraw settle** takes THIS withdraw's identity (the pre-cancel live
    set), advisory and in-tx from the same source so they cannot diverge. A
    second withdraw after a re-enroll now falls through to the capture-pending
    class and reports `'released'` + `released_cents` instead of re-answering
    `'refund_manual'` for a previous enrollment's money and re-firing its ERROR
    page. A bank-failed old refund is never auto-re-minted — that remainder
    belongs to the `stripe-failed` human queue by R18/R19's own ruling.
  - **`GET /enrollments.payment_status`** (a sixth consumer no round had named)
    gained the same membership rule in SQL: a re-enrolled dog resting on a
    pending hold reads `'pending'`, not `'paid'` off the previous enrollment's
    charge. **Enum values, wire shape, and mobile are unchanged** — the fix
    makes the documented meaning true. Remainder-awareness of `'paid'` stays out
    of scope (portal surface, Adjudication 8).
  - **Wire delta: NONE.** No `wire.ts` edit, no version bump, no CHANGELOG
    entry, no mobile change. Design record:
    `designs/partial-success-enrollment.md` §A3.17.
- **AMENDED AGAIN (§A3.18, 2026-08-22) — the adversary round's five rulings.**
  The §A3.17 build gated GREEN and every R4-3 probe path stayed dead; both
  enroll mint sites were unbreakable and the `booking_id` consumer sweep found
  exactly one true positive, already guarded. What survived was design-level:
  - **D1 (BLOCKER) — the invoice learns its enrollment at MINT time.** §A3.17
    resolved a group-class charge's anchor from the CURRENT live set at settle
    time. The webhook lane deliberately settles VOIDED invoices, so
    `pay-later enroll → PI in flight → withdraw ('voided') → re-enroll → late
    settle` filed E1's money under E2: E2 read `'paid'` off E1's charge, a
    terminally-failed duplicate refund reopened the remainder and the
    reconciler cancelled E2's live hold (**R4-3's shape, resurrected**), and
    E2's own withdraw refunded E1's money while leaving E2's hold standing.
    Stamping NULL was executably refuted too — a late settle post-dates E2's
    birth, so the legacy time rule claims it by construction. **Both
    group-class `createOpen` sites now stamp the anchor, every invoice-lane
    charge copies `invoice.booking_id`, and the settle-time resolver is
    DELETED.** A late settle anchors to E1's CANCELLED row: membership false,
    row-scoped dead, and the pre-existing void-arm refund returns the money
    with no new rule anywhere. `ledgerRepository`'s invoice-branch join gains
    the same `ne(purpose,'group-class')` exclusion the charge branch already
    had, so ledger output stays byte-identical.
  - **D2 (HIGH) — R9's cap is a read-modify-write and now holds the row
    lock.** Two genuinely overlapping transactions (API withdraw vs the
    scheduler's `settlePostWithdrawRefund`) both read `sumNonFailed = 0` and
    both committed a full refund under DISTINCT keys — Stripe would execute
    both. One shared helper (`refundsRepository.mintCappedPendingRefund`:
    `SELECT … FOR UPDATE` → sum → cap → `createPending`, one transaction)
    replaces the open-coded sequence at all six mint legs. R5 preserved: no
    Stripe call under the lock; R35 unchanged.
  - **D3 (HIGH) — one precision, the database's.** Membership instants are DB
    MICROSECONDS end to end (`created_at_us` on every identity-feeding
    projection, `EnrollmentIdentity.bornAtUs`, integer compares); `new Date()`
    is off the membership path. `Date`'s millisecond truncation had JS calling
    a charge a member that Postgres said PREDATED the enrollment, and a live
    hold was released for a dog with four live sessions. SQL sites keep native
    `timestamptz`.
  - **D4 (MEDIUM, Q-F default shipped) — the race-won surplus refunds
    itself.** When the reconciler decided NOT to capture and its release lost
    to a capture on a still-live enrollment, the build KEPT the money
    (`'already-captured'`, 24000c for one 12000c class, nothing paged). It now
    mints an R9-capped, D2-locked refund and reports `'refunded-surplus'` with
    a loud ERROR. **Worker-internal `CaptureReconcileOutcome`, not a wire
    value.**
  - **D5/D6/D7** — `findPendingCaptureForCohortDog` gains the FULL membership
    rule (a legacy foreign hold was being reported as this withdraw's
    `released_cents`; it now answers `'none'` and the reconciler releases the
    foreign hold row-scoped); a partial index
    `charges_booking_id_idx … WHERE booking_id IS NOT NULL`; and the three
    "NULL = legacy-only" comments become TRUE under D1 and say so, with the
    `23503` FK edge documented for ops.
  - **Wire delta: NONE, verified.** No `wire.ts` edit, no version bump, no
    CHANGELOG entry, no mobile change. Migrations: **one additive partial
    index** ⇒ `docker compose down -v` before the gate. Design record:
    `designs/partial-success-enrollment.md` §A3.18.
- **AMENDED AGAIN (§A3.19, 2026-08-22) — the last two, both from the design's
  own sentences.** §A3.18 gated GREEN and every round-1 finding is executably
  dead; two design-level findings survived.
  - **F1 (HIGH) — the surplus is a STATE, not a producer.** §A3.18.4's ruling
    sentence ("when the reconciler ITSELF decided not-owed and its release lost
    the race") was implemented faithfully as a flag, and that literal scope was
    the defect: the succeeded-at-retrieve caller reached the IDENTICAL state
    (row's enrollment live, not owed, money in hand) and returned
    `'already-captured'` silently. Its ordinary producer is the invoice pay
    route's async arm — a `processing` intent survives its cancel, the charge
    rests `requires_payment`, the invoice stays open, the intent succeeds later.
    Result: 12000c held, the covering invoice still OPEN so `invoiceAutoCharge`
    would collect the same class again at `due_at`, `payment_status` reading
    `'paid'`, no page — **and a withdraw from that state answering `'voided'`
    ("you were never charged") while 12000c sat succeeded with zero refunds.**
    Now both callers reach one state-scoped decision, and the disposition
    follows the not-owed SOURCE, which is exhaustive by construction: **open
    invoice ⇒ this money is the invoice's own payment arrived late ⇒ SETTLE it**
    (outcome `'settled-invoice'`, atomic `markPaid` claim, `paidChargeId`, the
    "Payment received" receipt, payment-due teardown — the settle-half of
    `settleInvoiceCharge` factored so this arm and the pay lane share ONE
    implementation); **collected elsewhere ⇒ true duplicate ⇒
    `'refunded-surplus'`**, R9-capped under the D2 lock, now from both callers.
    Claim returns 0 ⇒ re-read state ⇒ the existing arms. Belt-and-braces: the
    invoice's anchor must belong to the charge's enrollment, else it is treated
    as collected-elsewhere and WARN'd. **Q-F updated in place (Q-F′, still
    default-shipped, still awaiting Allison): money in hand pays the open
    invoice; true duplicates refund themselves.**
  - **F2 (MEDIUM) — "no post-deploy path mints a NULL anchor" was false through
    two doors**, both executed: group-class invoices minted BEFORE the §A3.18
    stamp existed (a population draining over WEEKS on `due_at` horizons), and
    `invoices.booking_id`'s `ON DELETE SET NULL` silently orphaning an invoice
    when an ops script hard-deletes an anchor row. Either way the settle copies
    NULL, the charge is minted NOW, and the legacy time rule hands it to
    whatever enrollment is live — the adjudicated-BLOCKER shape. Closed at every
    invoice-lane mint by an exact **same-transaction witness**: bookings of
    `(cohort_id, lead_dog_id)` whose `created_at` EQUALS the invoice's
    `issued_at` (ANY status; `issued_at` is the invoice's transaction stamp —
    `invoices` has no `created_at`), earliest `scheduled_at` is the anchor. One
    mechanism covers both doors: a legacy invoice resolves its own CANCELLED
    rows exactly, an orphan resolves the surviving siblings of the same enroll
    tx. Miss ⇒ NULL + **WARN naming the invoice**, with the legacy time rule as
    the net. No backfill (rejected: a data migration in a repo with no migration
    machinery, for benefit the settle fallback already delivers).
  - **Riders:** the capped-mint helper's deadlock comment corrected to the TRUE
    invariant — three of four legs hold other locks first, so the charge is the
    LAST contended lock, and safety rests on **the helper never waiting on an
    existing `refunds` row** (a future refunds-row lock or blocking unique index
    would create a live deadlock pair with the webhook's reverse-order write);
    plus a note that the cap is serialized against MINTERS only, the webhook's
    `pending → failed` flip being unlocked with under-refund as the safe stale
    direction. The µs projections drop their float hop
    (`::numeric * 1000000`). The overlap barrier's timeout now FAILS instead of
    silently degrading an overlap proof to a sequential one.
  - **Wire delta: NONE, verified** — `'settled-invoice'` joins
    `CaptureReconcileOutcome` (worker-internal); the receipt rides the EXISTING
    `payment-succeeded` notification type. **Mobile untouched** —
    `payment_status` becomes true where it was false, same enum, same shapes.
    Migrations: none beyond §A3.18's index. Design record: §A3.19.
- **The `succeeded` arm** still flips the row (the honest ledger) and then asks
  whether the enrollment is GONE (live bookings only — an enrolled dog with an
  open invoice owes money and must never be refunded here). If gone:
  `maxRefund = amount − sumNonFailed` (R9 — a withdraw that already minted the
  refund makes this 0 and the arm a no-op), minted with a ROW-DERIVED stored key
  `withdraw-refund:<refundId>` and fired immediately; the sweep re-fires it
  under the same key. Outcome `'refunded-post-withdraw'`. Allison ruled this
  unattended refund YES (Q-B, 2026-08-21).
- Tick result gains `withdrawnReleased` and `refundedPostWithdraw`.

`withdraw-refund:<uuid>` is **not** a member of `STRIPE_DERIVED_KEY_SUFFIXES`
(§K, `db/mutation.ts`): that list is the suffixes appended to a CLIENT's
`Idempotency-Key`, and this key is minted whole from a uuid we own — exactly
like `reconcile:charge:<id>:capture` and `dup-settle-refund:<id>`, neither of
which is in the list either. The client-keyed withdraw refund (`${K}:refund`)
was already counted there and is unchanged, so **§K's arithmetic is untouched by
1.12.0**.

Round-2 semantics are preserved point by point: the claim's lease/ordering/
abandon bounds, the grace, the page caps, the loud-once sets, the
uncollected-vs-bookkeeping split and both high-water re-alarms. §L.8's residuals
stand unchanged; the capped-page split is if anything RELIEVED, since
post-withdraw rows now resolve instead of aging into the bookkeeping population.
The LOST HOLD alarm gains one new legitimate producer (the crash-after-cancel
window above), whose printed instruction — "withdraw the dogs" — is already the
right one.

### M.5 `retry_of` — re-verify before minting (§A3.13, amended by §A3.14)

`POST /enrollments` body gains optional `retry_of: string` — **the client
`Idempotency-Key` under which this dog's latest EXECUTED payment attempt ran**,
sent by mobile on an automatic retry. Request bodies remain outside `wire.ts`
(the §1.2 known gap, unchanged); the field is documented in the [1.12.0]
CHANGELOG entry beside the response shapes. Bounded by
`IDEMPOTENCY_KEY_MAX_LEN` for the same reason the header is —
`${retry_of}:dog:${dogId}` goes to Stripe, and the ADOPTED hold's capture key is
derived from the REQUEST's own key, so neither derived key can exceed 255.
**Omitting it hashes identically to a pre-1.12.0 body**, so no in-flight key
changes meaning; a body that carries it is a different request (both directions
pinned in the suite).

**It is NOT "the original request's key"** (§A3.14 supersedes §A3.13 on this
point, after the mobile builder proved the flaw): a chain that always names the
FIRST attempt re-verifies a dead intent the moment any attempt mints a fresh
one, and mints a third hold beside the live second. Naming the PREVIOUS
attempt's key is broken too — an attempt that found the prior intent still
`processing` minted nothing, so its key names a never-used derived key, which
confirms FRESH. The client does not infer it at all: **the server names the live
attempt per dog** (M.5.1), and the client echoes that value.

It exists because Allison overruled the `charge_unverified` exclusion (Q-D:
*"retry 3 times before settling for yes or no"*), and a retry that simply
re-authorized under a fresh key would mint a SECOND hold while the first was
still verifying. So for each dog the authorize step FIRST re-issues the confirm
under `${retry_of}:dog:${dogId}`, which replays the original intent inside
Stripe's key window, then RETRIEVES live truth and classifies:

- live `requires_capture` — the verification settled: **adopt** the original
  hold, enroll on it, capture it. **Zero new intents.**
- `processing` — still verifying: `charge_unverified` again, nothing minted.
- `succeeded` — §4 row 3 unchanged: never captured again, never cancelled.
- terminal (`canceled`, or a refusal resting state) — the prior attempt is dead,
  so a fresh attempt is minted under `${K2}:dog:${dogId}` and classified
  normally. The blockerless `charge_failed` arm converges here, unchanged.

**The re-verify is KEY-AGNOSTIC by construction.** The server re-verifies
whatever `retry_of` arrives and never assumes which attempt that key names; the
classify matrix above is byte-identical before and after §A3.14. That is what
makes the echo rule safe to change without touching the money path.

**Cross-owner:** a forged `retry_of` cannot replay another owner's intent — the
confirm carries THIS principal's customer and payment-method ids, so Stripe
answers same-key-different-params with `idempotency_error` and no money moves.
Belt-and-braces, every arm that ADOPTS an intent asserts its `metadata.owner_id`
against the principal (422 `invalid_payload` otherwise); an ABSENT owner_id is
refused too, because adoption requires evidence.

**Stripe's idempotency answer is MAPPED, not leaked** (2026-08-21). `retry_of`
is a client-supplied Idempotency-Key, so the re-verify confirm's
`idempotency_error` is answered in this API's existing vocabulary for its own
key store — no new error code, no wire change:

| `stripeIdempotencyErrorKind` | route answer | why |
|---|---|---|
| `params-mismatch` | **422 `idempotency_mismatch`** | the key was first used with different parameters, so it is not this request's own earlier attempt; the client must stop, never re-send under a fresh key |
| `concurrent-request` | **409 `idempotency_inflight`** | two of the owner's own taps racing; the outcome is unknown, the other request owns it, "ask again" is the honest answer |

Non-idempotency errors (transport, configuration) are rethrown untouched and
remain whole-request failures — unchanged, and deliberately: we do not know
whether an authorization exists. **Only the re-verify lane is mapped.** A
params-mismatch on a FRESH mint under this request's own key means our
bookkeeping and Stripe's disagree about our own attempt, which is not a
client-input error and keeps its existing loud handling.

Before this, an unhandled `StripeIdempotencyError` reached Fastify, which
answered with Stripe's own HTTP status (400 or 409) and a body reading
`{"error":{"code":"internal","message":"Internal Server Error"}}` — a status and
an envelope that contradicted each other, on a field the client supplies.

**Known, bounded disclosure:** a `retry_of` naming a key Stripe has never seen
executes fresh; one it HAS seen with other parameters is refused. The two are
distinguishable, as they were before this mapping. Reaching it means guessing a
36-char uuid, and what it reveals is only "some request used this string" —
never whose, never what it bought.

### M.5.1 `verify_key` — the server names the live attempt (§A3.14)

`EnrollmentDogResultWire` gains optional `verify_key: string`, present **iff
`reason === 'charge_unverified'`** — the only refusal that leaves a LIVE,
non-terminal intent for this dog. Every other refusal leaves nothing live: a
decline holds nothing, `requires_action` is cancelled per R2, a found-canceled
hold is terminal, and an R4 collision is another request's money.

Its value is the client key under which that live intent EXECUTED:

- **this request's own `Idempotency-Key`** when the mint happened now — a fresh
  authorize whose intent rests at `processing`;
- **the incoming `retry_of`, carried** when a re-verify found the prior intent
  still `processing`, because this request minted nothing to name.

The client rule collapses to an echo: `retry_of := the verify_key on that dog's
latest result row; omitted when absent`. Consequence, superseding §A3.13's "both
arms" sentence: **blockerless `charge_failed` retries send NO `retry_of`** —
nothing live exists to re-verify and the fresh mint IS the repair.

The distinction cannot be inferred client-side, which is why it is on the wire:
a FRESH mint whose own intent goes `processing` is reported `charge_unverified`
byte-identically to a no-mint still-processing re-verify, so a client carrying
`retry_of` forward on both would re-verify a dead intent and mint beside a live
one. The constructor takes `verifyKey` as a REQUIRED parameter for the same
reason — a caller that had to remember would eventually not.

The value is always a key this client itself minted, so echoing it discloses
nothing. **Invariant guaranteed:** at any instant along an envelope-carrying
retry chain, at most one live non-terminal PaymentIntent exists per dog. The
lost-response path (no envelope arrives, so the loop stops) inherits §L.8's
stranded-hold residual — named, bounded, money-safe, and not created here.

### M.6 Cross-note to §L.8 — what 1.12.0 does NOT close

Every §L.8 residual stands. Additionally:

- **The withdraw's advisory money-state read is single-row and newest-first.** A
  (cohort, dog) can carry both an enrollment hold and an invoice-lane
  bookkeeping row, and this query cannot tell them apart (§L.6). Newest-first
  picks the live attempt in every ordinary sequence; when it does not, the
  withdraw truthfully reports on the row it settled and the reconciler's
  not-owed arm releases the other within a tick. Bounded, covered, not
  eliminated.
- ~~**The NULL-PI succeeded arm still cannot return money.** The queued
  withdraw-NULL-PI design owns the fix; the interim is one ERROR line at the
  moment it becomes true, so the gap is loud rather than silent. Since
  §A3.15 the OWNER is told the truth about it too — `'refund_manual'` with
  `owed_cents` commits to the refund and is honest that a human makes it —
  but no machinery was added, and `'refund_manual'` stays the correct outcome
  value when the queued design lands.~~ **CLOSED 2026-08-24 by §N.2.** The arm
  mints a terminal `'unroutable'` refunds row for the LOCKED remainder, so the
  obligation is a record rather than a log line and R9's cap is no longer left
  open. `'refund_manual'` stayed the correct outcome value, exactly as
  predicted; the wire did not move. A human still sends the money — that half
  was never the defect.
- **An out-of-band PARTIAL refund plus the re-enroll shadow** yields a true
  `'refunded'` sentence for the OLD charge's remainder while the new live hold
  is released later by the reconciler (`'withdrawn-released'`) without being
  mentioned in the withdraw response. Four conditions must coincide;
  money-correct, statement-quiet. Accepted at this round, same class as the Q4
  statement-visibility flag.
- **A `retry_of` whose original CRASHED before settling its own
  `requires_action` refusal** leaves an intent that can still advance to a hold
  nobody owns. It belongs to the original request (provenance `'replayed'`), so
  R1 forbids cancelling it; it expires on the card network. Same class as §L.8's
  first bullet.
- **Real-Stripe cancel semantics per status, and the cancel-vs-capture race at
  the real API, are stub-modelled and unmeasured.** So are the copy's
  timeframes (5–10 business days for a refund; ~a week for a hold release),
  which are card-network norms Allison approved as drafted, not probe results.
  The §12 Stripe probe extension now has three questions worth adding:
  cancel-of-`processing` refusal, the cancel-vs-capture race, and statement
  visibility of a released hold.

## N. Money residue — the three lanes where money could still strand (2026-08-24)

`designs/money-residue.md`, Phase 1 of the completion plan. **Wire delta: NONE
in shape, all three lanes** — no `wire.ts` edit, no version bump. One doc-only
correction rides Phase 2's 1.13.0 skeleton (§N.2). Backend only: mobile
untouched, portal untouched.

### N.1 The memberships month-1 orphan — the invariant

> **A membership month-1 charge row never commits `'succeeded'` without either
> its membership or its refund row in the same transaction. A
> `'requires_payment'` membership charge is an adjudication PENDING, and whoever
> flips it terminal adjudicates the money — under the charge row's lock.**

THE DEFECT, walked: `POST /memberships` requires a synchronously-succeeding
charge (the ruled §J.1 v1 constraint). The non-succeeded arm cancelled the
PaymentIntent BEST-EFFORT inside a swallowing `catch`, and **Stripe refuses to
cancel a `processing` PaymentIntent** — the same fact the withdraw machinery
(§M) is built on. So an ordinary slow card network produced: cancel throws, catch
swallows, owner gets 402 "try a different card", **no `charges` row is written at
all** (the route only writes inside `withMutation`, which the throw never
reaches), and hours later the PI settles. The webhook then found no charge row,
the invoice arm passed (a month-1 PI carries no `invoice_id`), the package
reconstruct deliberately skips `purpose: 'membership'`, and the event dropped as
`orphan-event`. **Money captured at Stripe; no membership, no credits, no charge
row, no refund, no notification, no record anywhere** — and an owner who obeyed
the 402 and used a second card was double-charged with one membership.

What landed:

- **The cancel arm RESOLVES** (`routes/memberships.ts`,
  `resolveUnsettledMonthOneIntent`). Cancellable statuses go through the shared
  `withdrawSettlement.cancelAndConfirm`, so the cancel/capture race has ONE
  reading in the codebase. `canceled` → today's 402, byte-compatible.
  **`captured` → fall through and COMPLETE the subscribe** (the owner asked to
  subscribe and paid). `processing` → the recorded arm below. An unreadable
  cancel PROPAGATES: nothing recorded, nothing claimed (§A3.2 abort posture),
  the webhook backstop covers it.
- **`processing` is RECORDED before the 402.** `insertIfAbsentByPaymentIntent`
  at `'requires_payment'` (through `stripeIntentStatusToChargeStatus`), with
  `dog_id`, **in its own `withActor` transaction** — not `withMutation`'s, which
  the 402 rolls back; a failure record that exists only when the request
  succeeds records nothing. No cancel is attempted, because Stripe would refuse
  it. `charge_blocker: 'processing'` (wire 1.8.0, already on the wire) is the one
  blocker that refuses a retry.
- **The success path resolves the charge row FIRST, under `SELECT … FOR UPDATE`**
  (`chargesRepository.findByStripePaymentIntentIdForUpdate`, new). No row →
  today's flow. `'requires_payment'` → **ADOPT** (flip + continue; this was a
  unique-violation 500). `'succeeded'`/`'refunded'` → the webhook already
  adjudicated, so assert a refund exists (else throw loud) and answer **409**:
  *"that subscription payment didn't complete in time and has been returned to
  your card — please start again."* `'failed'` + succeeded intent → contradiction,
  throw loud. The uniqueness lost-race branch uses the same resolved row.
- **The webhook gained two month-1 arms** (`webhooks/stripeEventHandlers.ts`),
  outcome `'refunded-orphaned-membership-charge'`. The FLIP arm fires on a
  non-terminal `purpose='membership'` row whose event carries no `invoice_id`;
  the ORPHAN arm fires in the charge-missing path on
  `purpose: 'membership'` + no `invoice_id` + non-empty `owner_id`/`dog_id`,
  through `insertIfAbsentByPaymentIntent` (`created === false` ⇒ another writer
  owns the PI ⇒ decide by its status). Both converge on
  `adjudicateMonthOneMembershipCharge`: lock the charge, flip `'succeeded'`, mint
  through the ONE capped-mint helper (§A3.18 D2) with reason
  `'membership-month1-orphan'` and the ROW-DERIVED stored key
  `membership-orphan-refund:<refundId>` (sweep lane 1 by construction), enqueue
  the owner push, and **log at ERROR** — unattended money movement always pages
  (Q-B).
- **Disposition is REFUND, never reconstruct** (Q-M1 default, the ruled §J.1 v1
  stance applied to the async tail). Reconstructing would make the delivered 402
  retroactively false, double-subscribe whoever obeyed it, and invent a period
  anchor the owner never chose.
- **The `invoice_id` guard is load-bearing.** Membership RENEWAL charges are also
  `purpose='membership'` at `'requires_payment'` (the invoice pay route's async
  arm) but their PIs carry `invoice_id`. They keep today's flip untouched and the
  §A3.19 webhook-flip residual stays exactly as queued — neither widened nor
  claimed fixed.
- **Owner push** (Allison's copy nod): type `payment-failed`, trigger
  `membership-orphan-refund`, dedupe `membership-orphan-refund:<chargeId>` (one
  per charge, ever), deep link `credits`/`dog_id`, title **"Subscription payment
  returned"**, body **"Your $X subscription payment didn't complete — we've sent
  it back to your card. No subscription was started and no credits were added.
  You can start again anytime from Buy Credits."**

**Pre-deploy stranded orphans are a HUMAN step**, not code: a month-1 PI already
dropped as `orphan-event` is marked processed and will not redeliver. Ops search
the Stripe dashboard for succeeded PIs with `purpose: membership` metadata and no
matching charge row. No backfill (the no-rewrites posture).

### N.2 The withdraw NULL-PI gap — one mint call, three honest answers

The group-class withdraw's `refund_manual` arm answered the owner honestly since
§A3.15 and **recorded the obligation NOWHERE**: one ERROR line, no row, and R9's
cumulative cap left open forever (`chargesRepository`'s own comment said
"remainder-positive forever, by design"). Two costs: the promise was invisible to
every report and forgotten by every restart, and any future leg — the portal's
staff-refund verb (Adjudication 8) — would see the full remainder with no record
that a manual refund was already promised. `owed_cents` was also computed outside
any charge lock, from the pool-read remainder.

The arm stops branching on `stripe_payment_intent_id` and calls the ONE capped
helper, which answers all three cases under the charge row's lock:

| answer | what the arm does |
|---|---|
| `'minted'` | the existing refunded outcome, byte-identical |
| `'no-payment-intent'` | `createUnroutable` under that same lock + `logUnroutableRefundMint` **in-tx** (the ruled placement — post-commit is lost permanently on crash-then-replay); `money_outcome: 'refund_manual'`, `owed_cents` = the **LOCKED** cap |
| `'nothing-to-refund'` | `'none'` — unreachable via `findUnsettledSucceededCharge`'s positive-remainder contract, kept because the invariant is the wire's |

This is `cancelBookingService`'s money-back branch transplanted verbatim — same
helper, same terminal row, same in-tx announcement, same `reason: 'cancel'` — so
"money owed with no Stripe route" has ONE shape codebase-wide.

**What closes structurally:** the unroutable row counts in
`sumNonFailedForCharge`, so no leg present or future can double-mint against that
charge; `findUnsettledSucceededCharge` sees the charge as covered, so a later
withdraw of a re-enrollment can never re-answer `refund_manual` for the same
money; the abandon report excludes unroutable rows by construction and
`markUnroutable`'s batch never touches a born-terminal one, so announced-once
holds. `refunds` reached three mint sites for `'unroutable'`; `mintRefund` in
`routes/enrollments.ts` now returns the helper's VERDICT rather than a cent
figure, because `'nothing-to-refund'` and `'no-payment-intent'` have opposite
consequences and both used to be `0`.

**Wire: unchanged. Mobile: ZERO changes.** `'refund_manual'` still means "a refund
is owed and will be made BY HAND — no automatic machinery exists for this
charge", and every clause survives: the row RECORDS the hand-made promise, a
human still moves the money. **One doc-only correction is owed on
`wire.ts:878-881`** — it says the remainder is "computed for the owner's
sentence, NOT minted; the manual step owns the mint", and after this lane the
mint happens at withdraw time and the manual step owns only the SEND. Patch-class
content, deliberately NOT minted as its own bump: it rides Phase 2's 1.13.0
skeleton with the CHANGELOG line *"doc: `owed_cents` remainder is recorded as a
terminal `unroutable` refunds row at withdraw time (money-residue 1.2); semantics
of the sentence unchanged."*

### N.3 Out-of-band resolution — the exit two terminal classes never had

Two refund classes were terminal with no exit. A `'failed'` row (Stripe created
the refund and then failed it — closed card account, R18/R19) shouts on the
abandon report FOREVER, unbounded by age, and its amount drops back OUT of the
cap (`ne('failed')`) — so an automatic leg could re-mint money a human already
returned. An `'unroutable'` row is terminal at birth with no way to record the
promise as KEPT. And the likeliest resolution mechanism was itself broken: a
staff dashboard refund fires `charge.refund.updated` with a `re_*` we never
minted, and the handler's not-found arm threw `WebhookRetryError` → 500 → Stripe
redelivered for days while the returned money reached neither ledger nor cap.

**DDL (the phase's only schema change).** `refund_status` gains
`'resolved-external'`; `refunds` gains `resolution_note text` (NULL for every
pre-existing row). Hand-mirrored into `src/db/schema/schema.ts` — `db:introspect`
is broken, the `'unroutable'` precedent. **Deploy-checklist rider** (rides beside
the `REFUND_SWEEP_FLOOR` advance; the live DBs are hand-ALTERed and no gate can
prove them):

```sql
ALTER TYPE refund_status ADD VALUE 'resolved-external';
ALTER TABLE refunds ADD COLUMN resolution_note text;
-- MR-A1.1 (§N.5), same window:
ALTER TABLE refunds ADD COLUMN resolved_by_staff_id uuid REFERENCES staff(id);
ALTER TABLE refunds ADD COLUMN resolved_at timestamptz;
```

**The complete state machine — nothing else transitions:**

| From | To | Actor | Mechanism |
|---|---|---|---|
| `pending` | `succeeded` / `failed` | Stripe webhook | `charge.refund.updated` (unchanged) |
| `pending` | `unroutable` | system | born terminal (`createUnroutable`) or `markUnroutable`'s flip |
| `failed` | **`resolved-external`** | **staff only** | `markResolvedExternal` (note required) |
| `unroutable` | **`resolved-external`** | **staff only** | same verb |
| `resolved-external` | — | nobody | terminal; webhook events on it no-op |

`'resolved-external'` means exactly: **the money behind this row was returned
outside our Stripe machinery, attested by a named human.**

- **`refundsRepository.markResolvedExternal(tx, {id, note, staffId?})`** — one
  guarded UPDATE with the guard re-asserted at write time (`markUnroutable`'s
  discipline), **under the charge row's lock**. Non-empty `note` REQUIRED at the
  verb: it is the human's evidence ("dashboard re_…", "check #1042").
  ~~Actor attribution via `withActor` into the audit log; **no
  `resolved_by`/`resolved_at` columns** — `updated_at` + the audit log already
  carry both.~~ **REVERSED by MR-A1.1 (§N.5).** `refunds` is excluded from
  `audit_capture` by name, so this verb wrote ZERO audit rows; WHO and WHEN are
  now first-class columns. Two riders in the same tx: **the cap closes**
  (`'resolved-external'` counts in `ne('failed')`, so returned money blocks future
  mints) and **the ledger finishes the story** (returned coverage ≥ charge ⇒
  charge flips `'refunded'`, through the ONE shared helper all three cumulative
  tails use).
- **The abandon report gets its exit.** Its WHERE selects `pending`/`failed`
  only, so a resolved row leaves the page and `totalByClass['stripe-failed']`
  drops — the round-6 alarm can finally clear. Sweep claim (`status='pending'`)
  and `markUnroutable` (`status='pending'`) are untouched by construction.
- **Webhook stale-event guard.** `handleChargeRefundUpdated` no-ops on a row at
  `'resolved-external'`. A redelivered terminal event must never overwrite a
  human's attestation — flipping it back to `'failed'` would silently REOPEN the
  remainder.
- **The adoption arm** (`maybeAdoptOutOfBandRefund`, outcome
  `'adopted-out-of-band-refund'`). When both lookups miss: no PaymentIntent on the
  event → `WebhookRetryError`, unchanged; no charge for the PI →
  `WebhookRetryError`, unchanged; **any `'pending'` refund on the charge at ANY
  amount** → `WebhookRetryError`, unchanged (never adopt over an in-flight
  automatic refund — a guard that now lives INSIDE the repo verb, under the
  charge lock, per §N.5); otherwise **ADOPT** via `adoptExternalRefundCapped` — born
  terminal at the event's mapped status, `stripe_refund_id` stored, reason
  `'out-of-band'`, `stripe_idempotency_key` **NULL** (nothing will ever fire it;
  the refund already exists AT Stripe). On `succeeded` the existing cumulative
  flip tail runs. Idempotent by the `stripe_refund_id` UNIQUE + `stripe_events`
  dedupe. **This is the money-correctness half:** the cap closes the moment
  Stripe confirms, independent of whether the human flips anything. If both
  happen the sums can exceed the charge; the cap's direction is
  refuse-further-refunds, the safe one — **and the exceed case is alarmed at
  ERROR (MR-A3.3, tested), never silent.**
- **Named residual, disclosed not fixed:** a dashboard refund issued while an
  automatic pending refund of a DIFFERENT amount is in flight on the same charge
  stays unadopted (retried until Stripe's redelivery window expires, then
  unrecorded). The guard is deliberately conservative; the resolve verb still
  records the return.
  *Δ 6.0.0 (P22; §U; Fable H2): superseded, with the any-`pending` guard above. From P22 a
  staff card refund can sit `pending` for days, so the guard would refuse Shanthi's
  dashboard refund on every delivery and the cap would never learn of that money. A
  refund nothing here minted is adopted whatever else is pending on the charge, at its
  live status (a `pending` one counts in the cap at once), money only; over the cap it is
  recorded and alarmed, never refused. `maybeAdoptOutOfBandRefund` is gone: every arm
  decides whose refund it is in one function (§U).*
- **The dangerous verb is a WRONG resolution** — staff attesting a return that
  did not happen closes the remainder and strands the owner's money. Mitigated by
  staff-only + required note + **the attribution columns** (§N.5 — *not* audit
  attribution, which this table never had) + the two live-coverage guards + the
  guarded state machine. Named, not waved off; any second-approver policy belongs
  to the portal wave.

**NO HTTP ROUTE this phase** (Q-M2 default). The verb's production caller is the
portal wave's resolve endpoint, behind the Shanthi gate. Until then the abandon
report is the worklist and resolution-by-ops means SQL — **interim ops SQL must
mirror the verb's WHERE guard** (`status IN ('failed','unroutable')`) and must
write a note. The portal-surface contract is DEFINED in `designs/money-residue.md`
§4.6 (`GET /staff/refunds?status=failed,unroutable`,
`POST /staff/refunds/:id/resolve`, additive minor when it lands, NOT in 1.13.0)
so that build is a transcription rather than a design.
*Δ 6.0.0 (P22; §U): built, not as §4.6 drew it. The verb is
`POST /staff/refunds/:id/resolve-external` (a role on `staff.refund_role_list`, seeded owner and manager),
with `markResolvedExternal` rebuilt to a result decided under the charge lock and
`staffId` required; `GET /staff/refunds?status=` and `POST /staff/refunds/:id/resolve`
are never built (End of day, P25, is the worklist's surface). Until then a failed refund
is on the family's payment history, and the abandon report names the route.*

### N.4 What no gate can prove here

- Real Stripe's `processing` lifecycle and cancel-refusal semantics — asserted
  from the withdraw build's established premise and stub-modelled, never
  re-probed live.
- That production PAGES on the new ERROR lines. Round 6 proved the worker tick
  channel; the webhook receiver logs through the same pino fd, but nothing pages
  anywhere until Day-20 lands.
- Dev/prod schema equality for the N.3 DDL — the live DBs are hand-ALTERed;
  `db:dev:check` before any dev-DB read, and the rider above is a human step.
- Whether any pre-deploy month-1 orphans exist — findable only in the Stripe
  dashboard (§N.1).

### N.5 Amendment MR-A1 (attack round 1, fix round 1 — 2026-08-24)

Attack round 1 returned no blocker and four MEDIUMs, all **claim-vs-delivery**:
the money mechanics held under execution (the month-1 invariant under both entry
shapes, the D2 capped mint, sweep lane 1 re-firing under stored keys, the
adoption dispositions, the resolved-external overwrite guard, replay/dedupe).
What broke were five things the build *claimed*. All are ruled in
`designs/money-residue.md` § MR-A1 and built here.

**MR-A1.1 — attribution: §4.8.5 REVERSED, two nullable columns added.** The
design rested on "the audit log + `updated_at` already carry WHO and WHEN".
`schema.sql` excludes `refunds` from `audit_capture` **by name**, and the attack
lane executed it: `markResolvedExternal` under `withActor` writes ZERO
`audit_log` rows. So `refunds` gains `resolved_by_staff_id uuid REFERENCES
staff(id)` (NULL = resolved before the portal route existed; the note names the
human by convention) and `resolved_at timestamptz` (stamped by the verb,
always). `updated_at` stops being claimed as the WHEN of record. Rejected
alternatives, for the record: adding `refunds` to the audit trigger records
nothing for ops-mediated SQL (a psql session sets no `app.actor`) and mints
noise rows for every system-actor status flip; an app-code attestation INSERT
breaks the trigger-only convention and still is not queryable for the §4.6
worklist. The audit-exclusion comment gains one honest clause: `refunds` is not
immutable, it is *system-written*, and its one human-attested transition now
carries its own attribution.

**MR-A1.2 — serialization: one global lock order, charges → refunds.**
`markResolvedExternal` moved a row INTO `sumNonFailedForCharge` with no charge
lock and no coverage guard. Executed: interleaved with an open
`mintCappedPendingRefund`, both commit — **16000c of non-failed refunds on a
10000c charge** — and `claimStalePendingForRetry` CLAIMED the over-minted
pending row. Stripe cannot bound that: the `resolved-external` 6000c moved
outside Stripe, so Stripe would send the full 10000c again. Money leaves twice.
The naive fix (a charge lock inside the verb alone) would have constructed AB-BA
against `handleChargeRefundUpdated`'s refunds-then-charges order, so the ruling
is broader:

- **(i) The cap-entering rule.** Any transaction that INSERTs a row into, or
  moves a row INTO, the non-failed set must hold that charge's row lock at the
  time of the write. Cap-LEAVING flips (`pending → failed`) stay lock-free on
  purpose — an opening cap can only defer a refund, never double one.
- **(ii) One global order.** `handleChargeRefundUpdated` is CONVERTED: match the
  refund row unlocked (both existing reads), resolve the `chargeId`, `SELECT
  charges FOR UPDATE`, **re-read the refund row under the held lock**, guarded
  write, cumulative tail under the same lock. The adoption arm's guard AND
  insert move inside `adoptExternalRefundCapped`, which takes the lock itself.
  Inventory after conversion — mint `C→(insert R)`, resolve `C→R`, webhook
  `C→R`, adoption `C→(guard, insert R)`. Refunds-ONLY writers
  (`claimStalePendingForRetry` with `FOR UPDATE SKIP LOCKED`, `markStripeId`,
  `markUnroutable`) never subsequently take a charges lock. **This RETIRES the
  §A3.18-era carve-out** ("the mint helper never waits on refunds rows, so the
  webhook's reverse order is safe") in favour of the stronger uniform order;
  both comment sites are corrected.
- **(iii) Two live-coverage guards on the verb,** under the held lock — refuse
  (count 0 here, **409** on the future §4.6 route) when a `'pending'` refund is
  in flight on the charge, or when the row's amount exceeds the charge's live
  remainder. **The remainder is computed IGNORING the row's own contribution**,
  because `'failed'` sits outside the non-failed set and `'unroutable'` sits
  inside it: resolving an unroutable row is a RELABEL that changes the cap by
  nothing, and the naive comparison would refuse every one of them.

**MR-A1.3 — the retry arc: replays return the ORIGINAL snapshot.** §2.2(b)
premised the 409 on a same-key retry receiving a now-`succeeded` PaymentIntent
from Stripe's cache. This repo documents the opposite
(`enrollmentPartial.ts:343-344`), and the attack lane executed the cost: after
the webhook returned the money, the owner's same-key tap replayed `processing`,
the idempotent record no-op'd, and they were told **"try a different card" over
money already going back**. Arm (a) now READS THE ROW BACK when `created ===
false` and answers from it: terminal + non-failed refunds → **409**
(`MONTH_ONE_RETURNED_SENTENCE`, the same string arm (b) throws); terminal with
NO refunds → loud invariant throw; `'failed'` → 402 `declined`;
`'requires_payment'` → 402 `processing`. A plain read suffices — the arm writes
no cap state, so MR-A1.2's lock rule does not apply. **The ADOPT arm's real
door**, named so the false one cannot be cited again: request 1's confirm yields
a CANCELLABLE snapshot, the cancel is refused mid-race, the live re-retrieve
reads `processing` → recorded row + 402; the same-key retry REPLAYS the
cancellable snapshot, forcing the cancel again → refused → the live re-retrieve
now reads `succeeded` → `{kind:'captured'}` → the locked read finds the recorded
row → ADOPT → 201. The live RETRIEVE, never the replay, carries current truth.

**MR-A1.4 — the flip arm demands POSITIVE month-1 evidence.** The gate was
`purpose='membership'` + `invoice_id` ABSENT: negative evidence over a
third-party-mutable input. Executed — a renewal-shaped charge whose succeeded
event arrived with an EMPTY metadata bag took the month-1 adjudication: an
unattended 9900c refund of money a renewal invoice was owed, the invoice left
open for a second collection, zero pushes. (`metadataString` reads `''` as
missing, so blanking one field sufficed.) The arm now requires the fingerprint
the route actually stamps: `purpose='membership'` AND no `invoice_id` AND
**`package_key` PRESENT** (`memberships.ts` stamps it on every month-1 PI; no
renewal minter stamps it). **Metadata loss degrades to the GENERIC flip** —
money still recorded, invoice machinery still owns settlement, §A3.19's
webhook-flip residual neither widened nor claimed fixed. Fold: the push and deep
link key `dog_id` off the **locked charge row** (`ChargeRow` gains `dogId`),
with event metadata as fallback only — a push keyed off absent metadata simply
never fired, which is how an unattended refund happened with no notification.

**MR-A1.5 — the alarm nets against returned coverage.** New quiet class
`'covered'`: a `'failed'` row whose charge's RETURNED COVERAGE meets its amount
is owed nothing, so it leaves `stripe-failed`, is counted in the summary,
INFO-logged, and never on the named page or in the ERROR totals — which is what
finally lets the round-6 alarm clear. `AbandonedRefundRow` gains
`remainingCents` (the charge's live remainder), and the worklist sentence names
it: *"return the OWED REMAINDER named on each row — that figure, not the row
amount"*. Its old safety clause ("safe because … Stripe refuses over-refunding")
is CORRECTED: Stripe bounds only Stripe-side refunds, and `resolved-external`
money is invisible to it — which is precisely why the netting must be ours.

**MR-A1.6 — folded corrections.** (1) **402, not 422** — `payment_failed` maps
to 402 (`errors.ts:101`); the §2 echoes are corrected. (2) The
nothing-to-refund branch returns the honest handler-internal literal
`'membership-orphan-already-covered'` instead of claiming a refund it did not
make. (3) **One definition of coverage** — `sumReturnedCoverageForCharge`
(succeeded + resolved-external) now feeds ALL THREE charge→`'refunded'` tails;
before, resolve-then-adopt left a fully-returned charge reading `'succeeded'` in
the owner ledger. (4) **The route-create loser is mapped, not a 500** —
`resolveChargeRow`'s no-row branch uses `insertIfAbsentByPaymentIntent` and
re-dispatches `created === false` through the same terminal arms as the locked
read, so the webhook winning the sub-millisecond gap yields a definite answer
in-request instead of a transient unique-violation 500.

**Wire delta: still NONE**, re-verified — every literal touched is
`WebhookHandlerResult`-internal, and the two new columns reach no wire shape
until §4.6's future `RefundWire` lists them as optionals.

### N.6 Amendment MR-A2 (attack round 2, fix round 3 — 2026-08-24)

Round 2 confirmed every MR-A1 ruling closed **by the finders' own unmodified
probes**, proved the AB-BA the uniform lock order prevents is real (a live
40P01), and held guard (b) under every composition. What it found were the two
writers the MR-A1.2 inventory missed, one predicate conflating two questions,
and instruction figures that did not match their own rule. All ruled in
`designs/money-residue.md` § MR-A2 and built here — the last fix round in the
cap. **No DDL this round**; wire delta still NONE.

**MR-A2.1 — the loser fall-through RE-LOCKS before it re-dispatches.**
MR-A1.6.4 dispatched from `insertIfAbsentByPaymentIntent`'s conflict fallback,
which is a PLAIN read. Executed: the webhook's locked flip+mint commits inside
the loser's read→dispatch window, the route adopts the stale
`'requires_payment'` answer and grants — **membership AND refund both stand and
the school eats one month's fee.** §2.2 always said the adjudication happens
"under the charge row's lock"; A1.6.4's text omitted it and the build followed
the text. The fall-through now re-takes `findByStripePaymentIntentIdForUpdate`
and answers from the locked row. **The plain fallback inside the repo verb stays
as-is**, with the rule stated at the seam and all four callers re-verified in
its doc: the package reconstruct ignores the status entirely; the webhook orphan
arm re-reads under the lock inside `adjudicateMonthOneMembershipCharge` (and a
plain read can only lag, while the terminal statuses are absorbing, so
"terminal" is never a stale lie); arm (b)'s fall-through is the fix; arm (a)'s
read-back is answer-only and writes no cap state (ruled sufficient at MR-A1.3).

**MR-A2.2 — adjudication counts refund ROWS, not the non-failed sum.** Both
dispatch sites asked "did a writer already decide this money?" with
`sumNonFailedForCharge > 0`, which EXCLUDES `'failed'`. So a month-1 orphan
whose refund Stripe failed — the R18/R19 class the abandon report exists for —
read as "never adjudicated" and took the invariant throw: **a 500 with no
idempotency record, re-500ing on every retry forever** while an operator chased
corruption that did not exist. Executed on both arms (Q4-D, Q7-b). The two
questions now use two verbs: **adjudication** = `countAnyForCharge > 0` (a row
exists at ANY status — a failed refund still proves a writer decided, and its
DELIVERY is the refund machinery's problem, with its own worklist and alarms);
**money** = `sumNonFailedForCharge`, unchanged. The invariant throw survives for
the one genuinely broken state: terminal charge, ZERO refund rows.

**MR-A2.3 — the worklist figure is the per-row obligation clipped by the cap.**
MR-A1.5's sentence ordered "return the OWED REMAINDER named on each row", and
the figure printed was the CHARGE-level remainder: a 6000c failed partial on an
untouched 10000c charge printed 10000c, and obeying it over-returns 4000c the
row never promised. One actionable number now: `actionableCents =
min(row.amountCents, remainingCents)`, plus `clippedByRemainder` so the human
sees which input won. Remainder above the row → the row wins (the rest was never
promised back; minting more is the automatic machinery's decision). Remainder
below the row → the cap wins (returning the row's figure would pass it).

**MR-A2.4 — the failed→succeeded flip: FLIP AND ALARM, never refuse.**
`markStatus` in the succeeded branch has no prior-status guard, so `failed →
succeeded` re-enters the cap over money a re-mint may already have spent
(staged: 20000c on a 10000c charge). The arm RECORDS: the event is
signature-verified Stripe truth, so if Stripe says the refund succeeded the
money LEFT, and writing "10000c returned" while 20000c left is the false ledger
this design exists to kill. Refusing would also protect nothing — the cap is
already fully covered before the late event lands. The surplus sits with the
OWNER, so nothing self-corrects server-side and **the alarm IS the remedy** (the
F′ record-and-page family): an ERROR naming charge, owner, amounts, the delta
and the contributing rows, deduped by delivery, with the charge still flipping
`'refunded'`. The arm's comment cites why the arc is believed unreachable from
real Stripe (a refund's `failed` is documented terminal) **and** why the guard
exists anyway — the cap-entering invariant is universal and the input is
third-party-shaped, which is the MR-A1.4 lesson applied to ourselves.

**MR-A2.5 — copy and comment truth.** (a) The `covered` instruction is
rewritten: "resolve each with a note" could not be obeyed, because guard (b)
correctly refuses resolving any row on a fully-covered charge; a covered row
needs **no action** — the reclassification IS its resolution. (b) **`'covered'`
is the CAP question and the doc moved to the code**, with the false
"equivalently" deleted: classification gates a HUMAN INSTRUCTION whose safety
bound is the cap (a failed row whose remainder is closed by a PENDING re-mint
must be quiet — ordering a human to act mid-automation is the double-movement
invitation — and it self-heals, re-shouting if that refund fails). RETURNED
coverage remains the LEDGER question and only that: `'covered'` = live
non-failed remainder ≤ 0; ledger-refunded = returned coverage ≥ amount. (c)
MR2-F5 confirmed a **disclosed-by-design residual** (below). (d) Six cosmetics:
the audit-exclusion clause moved after the closing paren with the list intact;
the `MONTH_ONE_RETURNED_SENTENCE` tense flagged to the §6 copy bundle (string
unchanged until Allison rules); `markUnroutable`'s `remainingCents: 0` comment
corrected to say the row itself now covers the remainder rather than that
nothing is owed; `monthOneAnswerForExistingCharge`'s jsdoc updated to the new
predicate; `abandonedTruncated` computed over SHOUTING classes only (a page
overflow of `covered` rows is not a truncation worth alarming); and the month-1
orphan arm's unstated premise pinned — **no renewal minter stamps
month-1-shaped metadata**, so a future renewal-lane change trips over the
sentence instead of discovering it in production.

**Named residuals leaving this cycle (complete, nothing silent):** MR2-F5 — an
adopted dashboard refund covering the money of a coexisting `unroutable` row
leaves that row open-but-quiet (excluded from the report by construction, and
guard (b) refuses resolving it at remainder 0); the money story is closed and
the promise row awaits the portal wave, because closing it now would mean
auto-resolving a human-promise row on machine evidence — the attestation
shortcut MR-A1.1 exists to prevent. Plus: §4.4's different-amount
adoption-during-pending; the §A3.19 webhook-flip door; pre-deploy stranded
month-1 orphans (ops dashboard search); and the `MONTH_ONE_RETURNED_SENTENCE`
tense (copy bundle, Allison).

### N.7 Amendment MR-A3 (attack round 2 fix-round-3 close → round 4 — 2026-08-24 late)

Round 3 returned BLOCKED from both lanes at the cap; **Allison authorized round
4 the same evening.** MR-A3 rules exactly the blocking set from
`attack-fable-p1c/` + `attack-opus-p1c/` (all executed) and nothing else — an
authorized continuation, not a reopening. **No DDL; wire delta NONE.**

**MR-A3.1 — the last uncapped cap-entering write.** The duplicate-subscribe
winner branch called `createPending` RAW at `intent.amountCents`. The charge
LOCK was held (via `resolveChargeRow`) — the AMOUNT was unguarded, and
MR-A1.2(i)'s inventory listed the site as compliant on the lock and missed the
cap. Executed: a charge already carrying an adopted 4000c dashboard refund → the
lost-race minted 9900c → **13900c of non-failed refunds on a 9900c charge**, and
the post-commit fire sent it. The branch now routes through
`mintCappedPendingRefund` with the CLIENT-KEYED factory (`() =>
refundIdempotencyKey`, the withdraw-leg precedent — the factory ignores the row
id, so replay semantics are unchanged; re-locking the already-held row is a
no-op and nothing about lock order moves). Three answers: `'minted'` → today's
flow at `minted.amountCents` (a partial clip means part of this charge's money
was already returned or promised, so the refund that MOVES is the remainder);
`'nothing-to-refund'` → **still 201 winner + `charge_refunded: true`, no mint,
no fire, one WARN** — not the 409, because the winner membership EXISTS and the
dog IS subscribed, so "start again" would be false, while `charge_refunded`
stays true in substance (full prior coverage means the return is already
recorded and the card nets one charge); `'no-payment-intent'` → unreachable,
asserted with a loud throw.

**MR-A3.2 — the actionable figure: per-row remainder EXCLUDING SELF, plus greedy
allocation.** MR-A2.3's `min(row.amount, remainingCents)` was wrong in BOTH
directions, each executed: (a) the charge-level remainder excludes ALL failed
rows, so failed SIBLINGS were invisible to each other and Σ over-instructed by
+10000c (two 10000c failed rows on a 10000c charge) and +3000c (three 3000c
partials on a 9000c charge); (b) it INCLUDES the row itself when the row is
pending, so a full-amount pending by-hand row printed **$0** — an instruction to
return nothing on the one row whose whole point is a by-hand return. Now, in the
report's assembly pass: **joint cap** = `amount − Σ non-failed rows NOT in the
shouting set`, floored at 0 (computed as `remainderRaw + Σ shouting non-failed`
— no new SQL); **allocation** over the shouting set in `created_at ASC, id ASC`
order, `actionable_i = max(0, min(row_i.amount, jointCap − Σ allocated))`. The
properties are the ruling: every printed figure ≤ its row's obligation, and **Σ
printed ≤ the true cap, always** — a human who robotically obeys every row
returns at most what the charge can owe, with no cross-referencing required.
Chosen over a "one live return per charge" note because a note's safety depends
on a tired reader noticing a cross-row warning and doing the arithmetic
themselves. `clippedByRemainder` generalizes to `clipped` + a reason enum
(`covered-elsewhere` | `allocated-to-older`), and each row renders an
`instruction` in words — a fully-clipped row reads **"return NOTHING on this
row"** plus the reason, never a bare $0, because on a worklist a bare 0 reads as
a bug and a reader resolves a bug by guessing.

**MR-A3.3 — the adoption tail gets the identical surplus alarm.** MR-A2.4's
check + ERROR lived only in the ordinary flip tail, so an adopt that pushed
returned coverage past the charge was SILENT. The Fable lane executed it with no
Stripe anomaly at all (resolve 6000c by hand, then adopt a dashboard refund):
20000c returned on a 10000c charge, zero alarm lines, the resolved row already
off the abandon report, the charge reading a truthful `'refunded'` — nothing
would ever surface it. The check-and-log is now ONE shared helper
(`settleReturnedCoverage`) called from BOTH tails under their already-held charge
locks, so the two cannot drift again. Its log object carries per-row `status`
(A3.5(b)) so the narrative names WHICH rows compose the surplus — a Stripe
refund, an adopted dashboard refund and a hand-attested return are three
different reconciliations.

**MR-A3.4 — one movement, one alarm.** The early return fired only when
`backfillStripeId === undefined`, computed from the UNLOCKED match, so a
race-recovery delivery skipped it even when the LOCKED re-read showed the row
already at the target status with its `re_*` backfilled by a concurrent
delivery — re-running the flip and the surplus check. Executed: two identical
ERRORs for one movement of money. Both no-op conditions are now recomputed from
the locked re-read: a backfill is needed only while the locked row's
`stripe_refund_id` is still NULL, and a locked row already at `mappedStatus`
with an id present early-returns as the no-op it is. Chosen over an
idempotent-alarm key because the second delivery genuinely IS a no-op — making
it one is smaller and truer than deduplicating its noise.

**MR-A3.5 — recorded and folded.** Opus F5 is **RECORDED as a residual, not
built**: the generic-flip-door composition (a partial adopted refund + a
metadata-blanked `payment_intent.succeeded` that MR-A1.4 correctly degrades to
the generic flip + a same-key retry answering 409 over 8900c still held, with no
worklist row) is the already-queued §A3.19 webhook-flip door composing with
MR-A1.4's deliberate conservative fallback; its fix belongs to that family's own
design, and the residual entry below gains this executed composition as its
citation so the eventual design inherits the probe. Folded: the covered-class
message names both substates (covered by a COMPLETED return vs by an IN-FLIGHT
return that re-shouts if it fails); the surplus helper's per-row `status`. The
push/sentence tense item is unchanged — MR-A2.5(d)2, §6 copy bundle, Allison's.

**Residual list, amended:** MR2-F5 now cites the round-3 executed composition
(partial adopted refund + blanked metadata + same-key 409 over held money, no
worklist row) as its inherited probe. Otherwise unchanged: §4.4's
different-amount adoption-during-pending; the §A3.19 webhook-flip door;
pre-deploy stranded month-1 orphans; the `MONTH_ONE_RETURNED_SENTENCE` tense.

## O. The wire contract completed — 1.13.0 (2026-08-24/25; lanes MERGED)

`designs/wire-contract-completion.md` (the rulebook; Phase 2 of the
completion plan). Skeleton landed on backend branch
`wire-1.13.0-contract-completion`; the 13 domain lanes fill the fenced
sections next (read-only patch artifacts, orchestrator splices), then the
2.3b endpoint builds, mobile mirror deletion (2.4), portal sync (2.5), and
the two-lane adversary (2.6). This section gains the lane roll-up at close.

- **THE error contract is contractual** (rulebook §3): `ApiErrorCode` (the
  23 thrown codes + `'internal'`, the serializer fallback),
  `API_ERROR_STATUS` (one table — a status change is a wire change),
  `ApiErrorWire`/`ApiErrorEnvelope`, and the closed 13-arm
  `ApiErrorDetailWire` union, item shapes promoted under their existing
  `lib/bookingErrors.ts` names. Fold-in: `lib/errors.ts` imports all three
  from wire.ts, so an invented details literal is a `tsc` error at the
  construction site (mutant proven). Envelope byte shape pinned by
  `test/contracts/error-envelope.test.ts` (three serializer branches,
  red-first: the details-null variant failed before the true
  key-absent pin landed).
- **Shared enums promoted** (rulebook §5.3): `BookingMode`,
  `EvaluationStatus`, `GroupClassKey` + pgEnum pins in `conformance.ts`
  (member-removal mutant proven); value tuples `API_ERROR_CODES`,
  `BOOKING_MODES`, `GROUP_CLASS_KEYS`, `NOTIFICATION_TYPES`,
  `MEDIA_PURPOSES`, `CHARGE_BLOCKERS`, `WITHDRAW_MONEY_OUTCOMES`; and
  `WireTupleConformance` (§16 in-file set-equality pins).
- **WC-A1 (design amendment, instrument):** tuples use
  `as const satisfies readonly [X, ...X[]]` — the old annotated form made
  every tuple↔union pin TAUTOLOGICAL (a missing member passed `tsc`;
  executed). Six pre-1.13.0 tuples changed FORM only; values identical.
- The §N.2 `owed_cents` doc correction landed with this skeleton, its
  CHANGELOG line verbatim.

Merge of record (2026-08-25): all 13 lane patches spliced + 143 domain-file
edits applied; four new pgEnum pins (RefundStatus proven red-first);
`GetStaffReportsQuery` minted with `dog_id` REQUIRED (WC-A5). Gate evidence:
merged tree GREEN 1337/1337 (0 skipped/todo/cancelled, fresh volume,
`backend-gate-merged-rerun.log`) minutes after the pristine base's control
GREEN 1320/1320 in the same window. FILED FINDING, not absorbed: two
small-hours gate runs each dropped ONE money-count test (`§9.23b`
enrollment-partial; `MR-A3.2 (v)` refund-retry-client-keyed — different test
each run, both solo-green, both green in the morning runs) — a
flake class clustered ~01:30–02:10, queued for the shifted-clock/flake
sweep (phase 3.2) with all four gate logs preserved in the session
scratchpad. The 17 net-new suite tests over 1.12.0's 1320 = 1337.

## P. The order engine (wire 4.0.0-lg3.2, 2026-11-05)

Plan unit P15, slice S20; PAY-U04, PAY-U05, PAY-U07, PAY-U01; design
`designs/fetchd-v1-technical-design.md` §2.7:3799-4050; M3.02, M3.03;
DECISIONS 142. The shapes are in `src/contracts/wire.ts`; this section is what
they do not say. Code: `src/lib/confirmCharge.ts`, `src/lib/cancelOrder.ts`,
`src/lib/orderRows.ts`, `src/workers/orderSweeper.ts`, `src/db/locks.ts`.

- **One order, one charge, one PaymentIntent, automatic capture.** tx1 commits the
  claim (with `order_id`), the order, the caller's locks and the one `charges` row
  at `requires_payment`, carrying K0 (`order:<id>`, never derived from the client's
  key), the frozen create parameters and the lease `attempting_until`. Then, with no
  transaction open: create with `confirm: false`, commit the intent id in one
  conditional write, confirm off-session. **A charge with no stored intent id is a
  charge no card was tried on.** Then the settle, under the charge lock.
- **`orders` stores no status.** A credits-only Confirm is an order with no charge,
  and never enters the engine.
- **The lease.** `attempting_until` is the request's column and `next_sweep_at` the
  sweeper's. The lease is renewed conditionally before every Stripe call, on Postgres's
  `now()` unless a test injected a clock. A request that finds it gone, or finds the
  sweeper's claim on the row, stops for good: the sweeper never writes
  `attempting_until`, so a lease once lost stays lost. `invoice_payment_in_flight`
  reads "inside its lease" (DECISIONS 142(b)): past it a second tender goes through,
  and PAY-35 refunds the loser.
- **`failed` means no intent, a dead intent, or watched.** A `failed` charge with a live
  intent carries `next_sweep_at`, and the sweeper looks again until Stripe says
  `succeeded` (one capped refund, automatically) or `canceled`. No clock ends the watch.
  Past seven days from `charges.created_at` it raises one alarm per charge per process
  and keeps looking.
- **"Failed" waits until nothing can still be running.** A last confirm that goes
  unanswered and reads back as never landed is not a failure: the charge stays
  `requires_payment` and the request answers 409 `idempotency_inflight`. The sweeper
  cancels an unfinished intent before it says "failed", so a confirm still running
  either beats the cancel or is refused.
- **Retries.** A transient `processing_error` or a network failure spends another
  try, up to `pay.card_attempts_max_count`: a confirm of the same intent, one key per
  attempt, `attempt_count` committed with the renewal, before the call. A timed-out
  call is answered by a retrieve on the stored id, never by a second intent.
- **Every settler ends in `settleChargeInTx` or `failChargeInTx`,** whether it is the
  request, the webhook, the sweeper or a *Cancel order*. Each is state-guarded, so a
  second settler is a no-op. Whoever settles records the final 201, or the committed
  402, on the claim, and the request reads its answer from there.
- **The stored 402.** `idempotency_keys.response_body` holds the envelope
  `auth/plugin.ts` sends. A replay returns it and tries no card. An open claim
  answers 409 `idempotency_inflight`, before any pre-validation.
- **The webhook (ownership is `charges.order_id`).** Retrieve with no transaction
  open, lock, act on the retrieved status. `payment_failed` writes
  `last_stripe_error` and nothing else. `canceled` is the failure policy. A success
  on a charge already `failed` is refunded in full, one `refunds` row with reason
  `late-success-refund`, and grants nothing. `payment-refunded` is born with M7.09,
  so no notice goes until LG7. **`payment_intent.canceled` must be enabled on the
  webhook endpoint in test and live: an ops step no gate sees.**
- **The sweeper (`workers/orderSweeper.ts`) is forward only and never tries a card.**
  Its verbs are retrieve and cancel. No intent id: the order is abandoned, with the 402
  `{outcome: 'abandoned', attempts: 0}` and one failed-payment notice, which reads
  `Booking cancelled` when rows came down. An intent id: retrieved, then `succeeded` settles, `processing` and `requires_capture` wait,
  `canceled` takes the failure policy, and the other three are cancelled first. A
  cancel refused with 429 `lock_timeout` is a confirm holding the intent: nothing is
  written, and the next look reads what it did.
- **A redelivery of an unfinished event.** `processed_at IS NULL` cannot tell a dead
  first delivery from a slow one, so `redispatchUnfinishedEvent` re-runs only the arms
  safe against one still alive: the engine's three and `charge.refund.updated`. Every
  other arm answers 200 `duplicate`, as it always did.
- **A pending row cancels the whole order**, owner or staff, through
  `cancelBookingService`, and asks Stripe first with no transaction open. The class
  refusal runs before everything. Nothing is forfeited on an order-wide cancel, and
  only `upcoming` and `payment-pending` rows go: a `past` row is a day attended. Lock
  order: charge → booking → pool (`db/locks.ts`).
- **What a pending order tells the owner.** A cancel Stripe answered `canceled`, or
  one with no intent id, sends the failed-payment notice (`order-cancelled`). A cancel
  of a charge still `processing` sends no notice until LG7: the true word is
  `payment-refunded`'s `cancel-while-processing`, and "payment failed" may be false.
  Its stored 402 carries `charge_blocker: 'processing'`.
- **Every notice in a money transaction runs in its own savepoint**
  (`lib/noticeInSavepoint.ts`): a failed notice rolls back alone, one alarm names it,
  and the money commits.
- **Reach at this step (DECISIONS 142(c)).** `POST /invoices/:id/pay` is the one live
  caller. tx1's booking arm and the settle's top-up and pack arms are P18's, so a
  charge whose order names no invoice reaching `succeeded` raises one named alarm and
  commits nothing. The cancel side runs on seeded rows until then.

## Q. Memberships, the auto-charge lane and the alumni scan left (wire 5.0.0-lg4.1, 2026-11-06)

Plan unit P17, slice S28; CRED-U29, PAY-U15, MSG-U35, ALUM-U16, ALUM-U17, ALUM-U01;
design `designs/fetchd-v1-technical-design.md` §2.4:2834-2855; M4.01-M4.04; DECISIONS
162. A dated entry: what §J, §K.2, §N and the sections before them say about these
stands as the record of what was built, and this says what left. The shapes are in
`src/contracts/wire.ts`.

- **No membership product.** `POST`/`GET /memberships`, `DELETE /memberships/:id`,
  `POST /staff/memberships/:id/pause` and `/resume`, the `memberships` table and
  `invoices.membership_id` are gone. A pack is a one-time purchase (CRED-50).
- **No worker bills a card on its own.** The auto-charge worker, the attempt-verify
  lane, the dunning ladder, `invoice_charge_attempts`, `invoices.next_attempt_at`,
  `invoices.auto_charge_attempts`, `GET /staff/invoices?parked` and the overdue scan are
  gone (q87's default). This is narrower than "no off-session charge": staff may charge
  the card on file through a custom invoice (PAY-41). `POST /invoices/:id/pay` and
  `settleInvoiceCharge` stay. `invoices.payment_method_id` is nullable, and nothing
  writes a NULL until P25.
- **The webhook's invoice-orphan arm left too** (§K.2's `metadata.invoice_id` reconciler;
  DECISIONS 167(b)). Nothing stamps `invoice_id` on an intent, so a succeeded one naming
  an invoice with no `charges` row answers `orphan-event` and writes nothing.
- **Class `pay_later` stays until P29 and nothing bills it** (DECISIONS 162(a),
  Blocked #16). The arm keeps minting open invoices, and the owner pays through
  `POST /invoices/:id/pay`.
- **The labels.** M4.02 rebuilt `charge_purpose` without `membership` and `payg`,
  `ledger_reason` without `membership-grant`, and `notification_type` without
  `membership-ended` and `alumni-attendance`, first snapshotting every row it deleted
  into `audit_log` (`op 'MIGRATION-DROP'`, actor `system:migration:M4.02`). A row another
  money row references fails the step. `invoice-overdue` keeps its label and has no
  writer (C5). `InvoiceDeepLinkReason` lost `payment-unconfirmed`; a stored path is not
  rewritten.
- **Alumni.** One status, no lapse, exempt from the three-month clock (ALUM-U01). The
  attendance scan, `dogs.alumni_attendance_flagged_at` and
  `POST /staff/dogs/:dogId/clear-alumni-flag` are gone, and alumni credits expire like
  everyone's: no grant site branches on it and becoming alumni moves no lot (ALUM-U16).
- **The tick** has eight phases (`SchedulerTickResult`), pinned by name, with its
  completion log line, in `test/contracts/scheduler-tick-shape.test.ts`.

## R. Credits are the owner's (wire 5.0.0-lg4.2, 2026-11-07)

Δ 2026-11-07 (P18, DECISIONS 174 to 180). Wire is the contract; this records what the
sections above no longer say. Everything here supersedes §B Credits, §I's 2026-06-20
amendment, and J.3's "credits never expire".

- **The pool.** `credit_ledger` is keyed by owner: one pool per `(owner, location, mode,
  tier)`, and a debit's `dog_id` is the dog served, not whose credit it was (M4.10). A row
  can only name a lot of its own pool. `GET /credits?location=` replaces
  `GET /dogs/:id/credits`.
- **Every lot has a date.** `expires_at` = the grant's anchor + the row's `expiry_months`
  whole America/Chicago months, through `addChicagoMonths`, the one helper. The purchase's
  anchor is the PaymentIntent's created instant, so a late settle stamps what the route
  would have. A single-day row and an alumni row are dated like any other. M4.09 retires
  the never-expiring class: `grant_has_expiry`, `debit_names_lot` and `one_expiry_copy`.
- **Liveness is computed at read.** `lot_is_live` answers "does it count now", and
  `lot_pays_date` "can it pay that day" (M4.08). `cred.expiry_enforced_enabled` false makes
  every stamped lot live.
- **`credit_expiry_settings` is gone** (M4.07, its rows in `audit_log`), with
  `/staff/credit-expiry-settings` and its resolvers. The lead is
  `cred.expiry_warning_lead_days`; a return's fresh month is
  `cred.returned_credit_expiry_months`; a hand add's is `cred.manual_grant_expiry_months`.
- **The purchase is on the order engine.** One order, one charge written before Stripe with
  `package_id` and `credits_count` frozen on it, and metadata `{order_id, charge_id}` only.
  The route, the webhook and the sweeper share one settle, which writes the paid invoice and
  the lot. A second purchase lot on a charge is refused by M4.09's partial index, and the
  grant's `ON CONFLICT (charge_id) WHERE reason = 'purchase' DO NOTHING` keeps the first. A
  decline is a 402, not a 201.
- **The top-up is live.** `POST /bookings` with `payment.top_up` is one order and one charge,
  and a decline books nothing and returns every debit.
- **Staff hand edits.** `GET /staff/owners/:ownerId/credits` for any role;
  `POST /staff/owners/:ownerId/credit-adjustments` and `PATCH /staff/credit-lots/:id` on
  `staff.credit_hand_edit_role_list`. Each change is a ledger row with a staffer and a note,
  or a `credit_lot_expiry_edits` row for a date. `credit_ledger` stays off the audit list.
- **Alumni is stored.** `dogs.is_alumni` is set when the fifth level is recorded and never
  cleared (M4.11).

## S. The check-in log and one dog of several (wire 6.0.0-lg5.1, 2026-11-10)

Δ 2026-11-10 (P20 backend pass 1; DECISIONS 235, 237, 239; S29: DAY-U29, DAY-U40, CXL-U09).
Wire is the contract; this records what the sections above no longer say. It supersedes
§C's `POST /staff/bookings/:id/attendance` line, §C.1's and §I's `cancel-refund`, and
§D.1's "`booking_dogs.attendance` is captured".

- **Attendance is a log, not a column** (Adjudication 3, "Full event log wins"; M5.01,
  M5.12). `checkin_events` is append-only (a row trigger refuses UPDATE and DELETE except
  from the `booking_dogs` cascade, a statement trigger refuses TRUNCATE). A dog's state on a
  booking is folded from her live events in `seq` order (`src/lib/checkinFold.ts`):
  `expected`, `in`, `out`, `turned-away`, `sent-home`, `no-show`. `booking_dogs.attendance`,
  `checked_in_at`, `checked_in_by_staff_id` and the `booking_attendance` type are dropped,
  and `POST /staff/bookings/:id/attendance` is a 404.
- **The board.** `GET /staff/checkin-board?location&date` (any staff role; date today or
  earlier) and `POST /staff/bookings/:id/dogs/:dogId/{check-in | check-out | undo}`, each
  with an `Idempotency-Key`, answering `AttendanceWire {status, events}`. A check-in moves
  `dogs.last_seen_on`; its undo recomputes it from the log. A check-out's *Re-issue the
  credit* box returns the credit and a later same-day re-check-in takes it back.
- **The settling verbs** (S30; DAY-U33, DAY-U34; M5.02). `turn-away` (no body) and
  `send-home {training_completed?}` take today's session, `no-show` (*Didn't come*) today's or
  an earlier one from `day.pickup_close_time` on its date (409 `no_show_too_early
  {recordable_from}` before). One settling event per share (a partial unique index); none can
  be undone. Each returns `round(day.sent_home_{before,after}_training_return_fraction × 1)`
  credits (both 0 or 1 by the PATCH) through the one return writer, to the live debit's lot or
  a fresh lot, and queues the owner's notice; a finished send-home returns and sends nothing.
  Always a credit, never money. A sent-home dog is on site until her check-out; a turned-away
  share frees its seat for the day.
- **The cancels' new refusals** (CXL-U09). A day-school or day-care session's whole-session
  cancel, owner or staff, is 409 `session_ended` once Chicago now reaches the campus's
  `day.pickup_close_time` on its date, and 409 `session_checked_in` while any dog still on
  it is past `expected`. `BookingWire.can_cancel` and `dog_shares[]` read the same fold and
  clock. The 48-hour forfeit stays on the whole-session cancel until P21 (D21). *(It ended
  at 6.0.0-lg5.2: no cancel forfeits, §T.)*
- **One dog of several** (s11). `POST /bookings/:id/dogs/:dogId/cancel` (owner, refused 409
  `per_dog_cancel_off` while `cxl.per_dog_cancel_enabled` is off) and
  `POST /staff/bookings/:id/dogs/:dogId/cancel {reason}` (any role): her share's
  `expired_at` is stamped, her one live debit comes back, the session is cancelled with its
  last dog. Always the credit, never money, no window.
- **One return label** (M5.03, M5.10). Every return writes `settlement-return` with
  `reverses_entry_id` naming the one debit it reverses (a CHECK enforces it); a share's live
  debit is the newest no return names. `cancel-refund` stays in the type, is no longer
  written, and reads as `settlement-return` on `CreditLotDetailWire`.
- **M5.07's tables are stored only.** `cancellation_policy_settings` (one row per service
  category) and `cancellation_global_settings`, audited, no settings route until P21; the
  owner's one-dog cancel reads `per_dog_cancel_enabled`. *(P21 serves both as the `cxl`
  settings domain, `GET|PATCH /staff/settings/cxl`, §T.)*

## T. A cancel returns a credit; the after-school opt-in; the `cxl` settings (wire 6.0.0-lg5.2, 2026-11-13)

Δ 2026-11-13 (P21 backend; DECISIONS 263-269; S31: DAY-U43, DAY-U44; S33: CXL-U02, CXL-U04,
CXL-U05, STAFF-U45; CXL-U01 kept; NOTIF-U17; migrations M5.04, M5.08). Wire is the
contract; this records what the code does now and what the sections above no longer say.
It supersedes §I whole, item 5 of the 2026-05-22 Day-10 amendment (`cancelWindow.ts`), the
group-class enrolment's `cancel_deadline_at = scheduled_at − 48h`, §C's
`/staff/cancel-window` line and its cancel-branching lines, §C.1 Model 1's
after-school bullet and `POST /bookings/:id/after-school` (which does not exist), §D.1's
`after_school_optins`, and §S's "the 48-hour forfeit stays until P21". Where §K.2 keeps
"Refund is on the way" over a cancel's hand-sent refund, and the 2026-06-09 withdraw
amendment and §N compare the withdraw with the booking cancel's money-back branch, that
branch no longer exists: no booking cancel mints a refund, so the sentence and the
comparison describe deleted code (the withdraw itself is unchanged).

- **No cancel has a window, forfeits, or moves money** (CXL-U04; Allison's 2026-10-12
  money ruling, `product/rebuild/SIGNOFF.md:252`: "you get the credit back, but not
  actual money"; design §2.7:4151-4154). The shared cancel (`POST /bookings/:id/cancel`
  and `POST /staff/bookings/:id/cancel`, any staff role, `cancelBookingInTx`) and the
  two one-dog cancels write `cancel_forfeited = false` on every cancel, a row whose
  `cancel_deadline_at` was stamped before P21 included. An `upcoming` day session returns
  one credit per dog still on it through the one return writer
  (`creditLedgerRepository.refundForBooking`): a `settlement-return` naming her live
  debit, into that debit's lot, or a fresh lot `cred.returned_credit_expiry_months` on
  when the lot can pay no date after today (at key 0 it goes back into its own lot, live
  or dead). A live share with no live debit is a 500 and one alarm naming the booking and
  the dog. Any other cancellable row returns what it debited (nothing, for a row that
  spent no credit). No booking cancel writes a `refunds` row or calls Stripe;
  `chargesRepository.findSucceededForBooking` is deleted. A row a charge paid for keeps
  the charge, with no `refunds` row and no alarm: the one producer is a board-and-train
  booking made through `POST /staff/requests/:id/approve` then
  `POST /requests/:id/confirm-payment` (pay now, or pay later and then
  `POST /invoices/:id/pay`). Both routes are registered; board-and-train is seeded
  `offered: false` at both campuses, and the design calls the request-convert producers
  unreachable in v1 (§2.9, design.md:4546). Whether such a cancel should refuse or alarm
  instead is an open design question, not built. A `payment-pending` row still cancels its
  whole order, where the engine refunds a top-up that won no seat (F4, §P): unchanged. The
  refusals are P20's, unchanged (404, 409 `conflict`, 409 `session_ended`, 409
  `session_checked_in`), and the class cancel is still refused: a `group-class` booking is
  422 `invalid_payload` ("cohort withdraw"), and a class is left through
  `POST /enrollments/:cohortId/withdraw` and its settlement
  (`lib/withdrawSettlement.ts`), untouched (CXL-U01, KEEP); the class-refusal and withdraw tests pass unchanged.
- **Nothing stamps `cancel_deadline_at`** (D3). A day booking, both class-enrolment sites,
  a request approval and a request's card confirm leave it NULL, so a new row omits it on
  the wire; a row stamped earlier keeps an instant nothing reads. M5.08 deleted the seven
  `cancel_window_settings` rows (each pre-image in `audit_log` under actor
  `system:migrate-M5.08`) and dropped the table; `lib/cancelWindow.ts` (the 48-hour
  constant and its fallback table), `cancelWindowSettingsRepository` and
  `routes/staffCancelWindow.ts` are deleted. `GET /staff/cancel-window` and
  `PATCH /staff/cancel-window/:category` are 404.
- **The `cxl` settings domain** (CXL-U02; D4, D5, D7, D15). `GET /staff/settings/cxl`, any
  staff role (an owner principal 403), answers `CancellationSettingsWire {policies,
  global}`: `policies` is every `cancellation_policy_settings` row (seven, one per
  `service_category`, ordered by the `category` text) and `global` the
  `cancellation_global_settings` singleton, each with its audit pair; a NULL (boarding's
  `window_state 'unset'` row) is served `null`, never defaulted. `PATCH /staff/settings/cxl`
  (`Idempotency-Key` required) takes a global column by value and a per-service column as a
  category → value map naming at least one known category; an unknown key or category, an
  empty map, a value of the wrong type, an empty body or a `/:location` segment is 400.
  Then, in order: a role that may not edit class `money` (a trainer) is 403 `forbidden`
  `{kind: 'refused_keys'}`; any key but `per_dog_cancel_enabled` is 422 `setting_inert`
  `{kind, inert_keys}` (every other `cxl` key is stored only); a value out of bounds is 422
  `invalid_payload`. The owner or a manager setting `per_dog_cancel_enabled` gets 200 and
  the whole domain back, and one audit row names the staffer; while it is off the owner's
  one-dog cancel is 409 `per_dog_cancel_off`. Every `cxl` key is in the manifest (class
  `money`; read `{tier: 'global', field: <column>}`, for a per-service key the column on
  each `policies` row; editor `here`; the fractions' spec carries no `nullable`), and
  `StaffCapabilitiesWire.edit_money_policy` covers the domain.
- **Every cancel notice says what came back, and never money** (NOTIF-U17, D13; design
  §2.9:4546). Every `booking-cancelled` body is `cancellationBody`'s. Who: "You cancelled
  {names}'s {program}, {Wed 21 Oct}." (the owner, whole session or one dog); "The school
  cancelled {names}'s {program} on {Wed 21 Oct}: "{reason}"." (staff, the reason quoted
  verbatim; without the quote when a whole-session staff cancel sends none). Then one line
  per landing: "+1 credit, back to your Bentonville day-school credits (expires 10 Nov)."
  (credits that land alike are summed: "+2 credits"); into a dead lot, "1 credit came
  back, but its date, 19 Oct, has passed. Message us if you'd like it extended."; no line
  for a cancel that returned nothing. "Refund is on the way" and "The cancellation window
  has passed — no refund" are gone. An order's rows cancelled after it settled
  (`settled_then_cancelled`) each read their own returns' lines, written after them. The
  failed-payment notice says only what came back: "Your $60.00 payment didn't go
  through, so you weren't charged and your booking is cancelled." or "Your booking and its
  $60.00 payment were cancelled, so you weren't charged.", then the credit lines, or
  nothing ("Any credits it used are back in your account" is gone). Feed rows until P31.
- **The after-school opt-in** (DAY-U43, DAY-U44; D9-D12; M5.04): `POST /bookings`'
  `after_school`, stored as `booking_dogs.after_school`, counted per date in dogs against
  `day.after_school_capacity_count` under the date's capacity lock (422
  `after_school_full {kind, date, capacity, booked}`, the first full date in date order,
  before any charge), with D11's 422 `invalid_payload` and 400 refusals, as §C.1 Model 1
  now says. Read back on every share as `BookingWire.dog_shares[].after_school` (a share
  cancelled alone included) and on the board as `CheckinBoardWire.after_school`; the
  board's 17:30 late-pickup flag is unchanged for her. `after_school_optins` and
  `bookings_id_category_uidx` are dropped. Never charged in v1.
- **The cancel sheet's date** (D1, CXL-U05's server half). `dog_shares[].return_expires_at`
  is on each live share of an `upcoming` day session that holds a live debit: the date the
  credit would carry if it came back now, on `can_cancel`'s clock, computed from her live
  debit (the newest no return names, so a re-check-in's re-debit, never the first)
  through `planReturns`, the rule the return writer writes by. Absent on a share cancelled
  alone, a cancelled or `payment-pending` session, and a share with no live debit.
- **The profile's *Bookings*** (D8, s17). `GET /staff/owners/:ownerId/bookings?from=YYYY-MM-DD`
  (registered as `/staff/owners/:id/bookings`, the same URL), any staff role: an owner
  principal 403, a malformed id 400, an id naming no owner 404, then `from` absent,
  malformed, not a real date, or any other query key 400 (strict). The id is lowercased
  at the parse. It answers `BookingWire[]`: the family's day-school and day-care sessions
  on Chicago dates ≥ `from`, not cancelled, `payment-pending` included, soonest first
  (then by id), each a staff read (`can_cancel` and `dog_shares[].can_cancel` are the
  staff cancels', the owner's one-dog switch ignored). No `Idempotency-Key`: a read.
- **A missing seeded settings row is a 500** (STAFF-U45). Every settings read
  (`settingsRepository`'s seeded rows, `payment_settings`, and `GET /settings`' campus rows
  and `max_sessions_per_booking_count`) throws a plain error naming the row and the step
  that seeds it, so the request is 500 `internal` and the error log names the row; it was
  404 `not_found`. No reader falls back to a number in code. A `PATCH /staff/settings/...`
  whose UPDATE finds no row is still 404 `not_found`.

## U. Staff refunds by Shanthi and Amber only; LG5 closes (wire 6.0.0, 2026-11-13)

Δ 2026-11-13 (P22 backend; DECISIONS 279, 283, 303; PAY-U24, PAY-U25, PAY-U27, PAY-U28,
CRED-U18; s17, s18). Wire is the contract; this records what the code does now and what the
sections above no longer say. It supersedes §N.3's "NO HTTP ROUTE this phase" and its §4.6
surface (`GET /staff/refunds?status=` and `POST /staff/refunds/:id/resolve` are never built),
§N.3's any-`pending` adoption guard and its named residual, and §C's `GET /refunds` line.
Money goes back only when Shanthi or Amber refund it, case by case, at any amount up to what
was paid (`product/rebuild/SIGNOFF.md:252-255`); the one automatic refund is still a charge
that won no seat (§P).

- **Who may refund** (PAY-U25; D6; s18). One gate (`auth/requireRefundRole.ts`), run inside
  `withMutation` after the claim, so a replay returns its stored answer whatever the lists
  say now. `POST /staff/refunds` passes a role on `staff.refund_role_list` (seeded owner and
  manager; bound `ROLE_LIST`: non-empty, the owner always passes) or any role whose
  `amount_cents` ≤ `pay.refund_any_role_limit_cents` (seeded 0, `atLeast(0)`, no ceiling,
  class `money`: the owner and a manager edit it), else 403 `refund_role_required`. Retry
  and resolve-external pass the list alone; the proposal passes `capabilities.refund_money`'s
  rule. Both settings are read per request. An owner principal is 403 `forbidden`, and a 403
  never says whether the payment exists. Each POST takes a REQUIRED `Idempotency-Key` whose
  claim hashes `{staff_id, id, ...body}`, so another staffer sending Amber's key and body is
  422 `idempotency_mismatch`, never her stored `RefundWire`.
- **The proposal**, `GET /staff/payments/:id/refund-proposal` (PAY-U28, CRED-U18; D7),
  computed on each read under the charge lock and storing nothing:
  `{proposed_cents, basis: 'unbooked_credits', unbooked_unspent_credits,
  expired_unspent_credits, booked_ahead: {count, dates}, per_credit_cents, method: 'card'}`.
  `per_credit_cents` is the charge's amount over the lot's grant, rounded down; an expired
  lot's unspent is counted and never proposed as money; `proposed_cents` never exceeds what
  the payment can still return. 404 for an unknown id or a charge that took no money; 422
  `invalid_payload` for a charge that bought no credits (a class or board-and-train
  payment), on which the refund itself stays open at any amount up to the cap.
- **The refund**, `POST /staff/refunds` (PAY-U24, CRED-U18; D1, D3, D4, D8, D9, D11). After
  the claim and the gate, in one transaction: the charge lock; the charge took money
  (`succeeded` or `refunded`), else 404; `enrollment_id` → 422 `invalid_payload` (until
  build 12.0.0); `cash` or `check` → 422 `instrument_unavailable` (until P24); above the cap
  → 422 `over_cap` (a `pending` refund counts); the purchase lot and its pool lock;
  `credits_to_remove` (omitted: the lot's unbooked, unspent count, expired included) above
  that count, or any above 0 on a charge with no purchase lot → 422 `lot_insufficient`. Then
  the `refunds` row (`issued_by_staff_id`, `reason`, `instrument`, the stored Stripe key
  `<request key>:refund`) and, when the count is above 0, ONE `adjustment` row of minus the
  count on that lot naming the refund, `checkin_event_id` NULL. The create fires after
  commit with `metadata.refund_id`, and its reply goes through the one apply function. 201
  is the row as committed, `pending`. A charge with no PaymentIntent mints the row
  `unroutable`, calls no Stripe and logs one level-50 line. A refund removes only unbooked,
  unspent credits (RULING R3), so booked days stand and nothing is paid back twice.
- **Retry to card**, `POST /staff/refunds/:id/retry` (bodyless; D2, D5). Decided from the
  row re-read under the charge lock: 404; not a `failed` `original_card` row → 409
  `conflict`; a row any later retry names → 409 `refund_superseded`, whatever that retry's
  state (only a chain's newest row may be retried or resolved: DECISIONS 279(b)); any
  refund on the payment `pending` → 409 `refund_in_flight`; above the cap → 422 `over_cap`.
  It writes a NEW row for the same payment, amount and instrument, `retry_of_refund_id` the
  row it repeats, issued by the retrier, its `reason` copied, keyed from the retry's own
  key, and no credit row. It takes a row on a charge in any status (a late-success refund's
  row sits on a charge held `failed`).
- **Returned**, `POST /staff/refunds/:id/resolve-external {note, outcome?, instrument?}`
  (PAY-U27's closing verb). `markResolvedExternal` answers a result decided under the
  charge lock: 404; not `failed` or `unroutable` → 409 `conflict`; superseded → 409
  `refund_superseded`; a refund `pending` on the payment → 409 `refund_in_flight`;
  `returned` above what the payment still owes → 422 `over_cap`; a card row closed
  `returned` without `instrument`, `instrument` beside `withdrawn`, or a blank note → 400.
  It writes `resolved_outcome`, `resolved_by_staff_id` (required), `resolved_at`,
  `resolution_note` and, on `returned`, `returned_instrument`. **`withdrawn`** (the family
  keeps the purchase) counts in no sum (`REFUNDABLE_CENTS`, the cap, the returned coverage
  and its rows, the abandon remainder) and puts back what the chain removed, by arithmetic:
  for each lot, the sum of every `credit_ledger` row naming any row of the chain, read after
  ONE `lockPools` over every such lot's pool; where it is below 0, one `adjustment` row of
  its negation naming the chain's first refund, so a second put-back finds 0. It answers
  422 `over_cap` when the payment has nothing left to return and the put-back would write a
  row: that money went back another way, so the credits stay removed.
- **A refund's live status: four events and one backwards edge** (`brief_must_say` 2).
  `charge.refund.updated`, `refund.updated`, `refund.failed` and `charge.refunded` are
  parsed whether or not the account sends them. Each arm retrieves with no transaction
  open (`charge.refunded` lists the PaymentIntent's refunds) and hands the LIVE refund to
  `applyLiveRefund` (`lib/refundApply.ts`), the one apply function the create's reply and
  the sweep also use. Under the charge lock it decides whose refund it is: the row its
  `stripe_refund_id` names; else the row of this charge its `metadata.refund_id` names (its
  `re_` stored); else, with no metadata, the amount fallback onto a `pending` row with no
  `re_` and no `issued_by_staff_id` (rows minted before P22; its residue: a dashboard refund
  of the same amount as an automatic row still waiting for its `re_` is written onto that
  row); else a refund made outside the app, adopted whatever else is pending, at its live
  status (a `pending` one counts in the cap at once), money only, removing no credits, and
  over the cap recorded with a `refund-coverage-surplus` or `refund-adopted-over-cap`
  line, never refused. The machine is `schema.sql`'s `refund_status` block: `pending →
  succeeded | failed` and `succeeded → failed`, which reopens the cap and recomputes a
  `refunded` charge (to `failed` on a late-success charge, to `succeeded` otherwise) while
  the removed credits stay removed. A live `succeeded` on a row held `failed` writes
  nothing and, if one more retrieve still reads `succeeded`, logs "Stripe reports this
  refund succeeded and the app holds it failed; do not retry it." at level 50. In
  production the endpoint needs `refund.failed`, `refund.updated` and `charge.refunded`
  enabled beside `charge.refund.updated` (without `refund.failed` a refund that fails after
  succeeding stays `succeeded` here, and no sweep looks at a `succeeded` row).
- **The refund sweep** (the duplicate-refund retry phase; `brief_must_say` 1, 2; DECISIONS
  145(d), 146(c), 158(b)). (a) A `pending` row holding a `re_` and not looked at for
  `REFUND_STATUS_POLL_MINUTES` (60) is claimed by an `updated_at` lease, retrieved with no
  transaction open and applied; nothing moves a row by the clock. (b) A re-fire Stripe
  answers with a replayed 5xx is that key's permanent answer: nothing more is sent under
  it, one level-50 line the first time a process sees it, and the sweep lists the
  PaymentIntent's refunds for one carrying the row's `metadata.refund_id` (found: stored and
  applied, no create); none: ONE create under the fresh key `refund-rekey:<row id>:<epoch
  seconds>`, written onto the row in a committed UPDATE before it is sent; that answering a
  replayed 5xx too, the row waits in the report. When `REFUND_KEY_WINDOW_HOURS` (24) have
  passed since the last send under the row's key and a complete list holds none carrying
  its id, the row moves `pending → failed` under the charge lock with one level-50 line
  (Retry to card and Returned open); a list that errors or comes back partial moves nothing.
  A staff row Stripe could not be reached for ends the same way, its window from
  `updated_at`. (c) A create answered HTTP 400 `invalid_request_error`, with or without a
  `code` (decided by status and type, never by code or message), created no refund: the
  row is `failed` at once under the charge lock, never re-fired, with one level-50 line
  carrying Stripe's code and message. (d) `refundLateSuccess` mints nothing when its charge
  already carries a `late-success-refund` row in any status. (e) The abandon report follows
  D2: a row a later retry names, or a resolved one, is `covered`; `awaiting-stripe` (sent,
  and Stripe shows no refund yet: send nothing by hand) and `failed-exceeds-owed` (a failed
  head larger than what its payment still owes: refund the figure owed through *Refund*
  with no credits to remove) are new classes; `stripe-failed` names the two exits by route;
  each row carries `seenOn` (the family's payment history, or no portal screen until End
  of day, P25, when its charge is held `failed`).
- **The unfinished-claim alarm** (tick phase 4b, `stripe-events-unfinished`;
  `brief_must_say` 3; DECISIONS 174(b)). Each `stripe_events` row with `processed_at IS
  NULL` received at least 15 minutes earlier on Postgres's clock
  (`UNFINISHED_EVENT_BOUND_MINUTES`) is named at level 50 (id, type, `received_at`) the
  first time a process sees it, then counted at info; a restart names each once more. It
  never names a delivery still running, a released claim or a processed row. The
  sentence: "a Stripe event was received and never finished, so the work it carries may not
  have happened: check the charge or refund it names in Stripe before acting on it. This
  line repeats once after each restart, so a colleague may already have checked".
- **The small wire sites** (D5, D16). The remove arm of
  `POST /staff/owners/:id/credit-adjustments` takes `refund_id?` (normalised; it must name a
  refund of this owner, else the generic 404) and writes it as `credit_ledger.refund_id`.
  `GET /staff/owners/:id/payments` emits `StaffPaymentRefundWire.retry_of_refund_id` and
  `StaffPaymentWire.stripe_payment_intent_id` when non-null; neither is on `StaffInvoiceWire`.
- **The races** (RF3; design.md:3975-3990; `test/contracts/refund-races.test.ts`). One lock
  order: the claim, the charge row, the pool, then `refunds` rows. Pinned on two
  connections, both orders, natural timing and 6 ms jitter, 40 rounds each, and by
  held-lock proofs on real connections: a staff cancel of a top-up day against a refund of
  that top-up's charge (serialised on the charge lock; cancel first → 201 with the credit
  removed, refund first → 422 `lot_insufficient` and the credit back in its lot; no 40P01);
  two refunds on one cap (one 201, one 422 `over_cap`); a refund against a booking on the
  same pool (never both: a credit is never both refunded and booked); a refund against a
  dashboard refund's delivery (both recorded, the dashboard refund once, the cap counting
  both); and every refund status change waits on the charge lock.
- **`GET /refunds` does not exist** (DECISIONS 274(d)). Run 2026-11-13 22:05 CST against a
  real server instance (the production entry `src/index.ts`, `buildApp()`'s whole route
  table, on the test database) with Tomi's owner principal: 404
  `{"message":"Route GET:/refunds not found","error":"Not Found","statusCode":404}`; the
  same with no principal; `GET /staff/refunds` is 404 too (its verb is POST). The same
  principal on `GET /credits?location=bentonville` answered 200, and that route answered
  401 without one (`units/P22/evidence/backend/get-refunds-run-2.log`).
- **No staff refund tells the family** (design.md:4324-4325, §2.9): no refund, retry or
  resolve enqueues a `notifications` row or a push. Staff tell the family; the owner app
  shows the balance and the invoice as the server holds them.
- **Not built here:** End of day and `CashDayWire` (P25); *No credits to remove* and the
  writer of `credits_settled_by_staff_id` / `credits_settled_at` (no route named); cash and
  check refunds (P24, M6.01); a `custom_invoice` or `class_seat` basis and `enrollment_id`;
  chargebacks and lost disputes (design.md:4487-4490).

## V. After-school places on every date; taking after-school off a booked day (wire 6.2.0, 2026-11-14)

Δ 2026-11-14 (P48 backend; build DECISIONS 396, 402, 407, 408(c); her playground #8,
"After school training caps out at 10 people … say like X/10 for each day … or grey it out
if full", and her 11-14 answer, "i want the capacity shown for each day for the user to see
… i should be able to go into each booking and unselect the after school training if i
want"). Additive: every field is optional and the route is new. Wire is the contract; this
records what the code does.

- **The places on every date** (`DayCapacityWire.after_school_capacity`,
  `.after_school_remaining`). Both on every element of `GET /availability`, and on the
  `PUT`/`DELETE /staff/day-capacity/:location/:date` answers ("present on every element").
  `after_school_capacity` is the campus's `day.after_school_capacity_count` (Fayetteville
  10, Bentonville 5; design §3.4), and 0 when `capacity_dogs` is 0 or the campus does not
  offer day school (`offerings['day-school'].offered`, the flag `POST /bookings` refuses
  `program_not_offered` by; `lib/availability.campusAfterSchoolCapacity`). It is not capped
  by the seats: a 3-seat Fayetteville date reads 10 places, as the 422 counts them.
  `after_school_remaining` is that minus every live client dog opted in on that date at
  that campus, floored at 0, counted by `dayCapacityRepository.countStayingByDate`, the
  ONE function the booking's 422 `after_school_full` is decided by (DAY-U43): the seat
  population (`seatHolders`: a share cancelled alone, a cancelled session and a turned-away
  share hold nothing; a payment-pending session holds its places; staff dogs are exempt)
  with `after_school` true. ADVISORY like `remaining_dogs`, and uncached for the same
  reason. Pinned by `test/contracts/after-school-places.test.ts`.
- **Taking it off** (`POST /bookings/:id/dogs/:dogId/after-school/remove`, owner, no body,
  `Idempotency-Key`, 200 `BookingWire` = `PostBookingsDogsAfterSchoolRemoveResponse`;
  `lib/afterSchoolRemoval.ts`). Her share's `booking_dogs.after_school` goes false, so her
  place is free at once; her share, her seat and her day stay. No credit, lot, order,
  invoice, charge, refund or Stripe call (after-school is priced
  `day.after_school_price_cents`, seeded 0, never charged in v1); the audit trigger records
  the share's `UPDATE`. Refusals in the wire's order: 404 `not_found` (no live booking, not
  hers, or the dog never on it), 422 `invalid_payload` (not day school), then the one-dog
  cancel's refusals without `cxl.per_dog_cancel_enabled`: 409 `session_cancelled`, 409
  `payment_pending`, 409 `session_ended` (the campus's `day.pickup_close_time`), 409
  `session_checked_in` while HER folded state is not `expected` (408(c): "the same line as
  the owner's cancel"). The refusals run first; a share already off then answers 200 with
  no write. Every refusal with a clock in it runs after the claim, so an answer replays
  unchanged (DECISIONS 128(a)). Invalidates `avail:{location}:*`. Staff cannot untick it for
  a family, and no route turns it back on.
- **Its locks**, in the one global order: the claim, her dog (`withDogLocks`, DECISIONS
  123(c)), the session's `(location, date)` lock, then the booking row. The date lock is not
  what keeps the cap (a removal only frees a place); it orders the removal with the bookings
  queued on that date. A day row with no campus takes no date lock; her dog's lock and the
  row lock still order it. The booking row orders it against a check-in or a cancel of the
  same session. Pinned on real connections in `test/contracts/after-school-remove.test.ts`
  ("the locks").
- **`BookingWire.dog_shares[].can_remove_after_school`**. On every share of a day-school
  row (absent on day care), on every read: `true` when that route would take this dog's
  after-school off now, from the same fold and clock the route refuses on
  (`lib/dayCancel.afterSchoolRemovable`); `false` on a staff read and on a share cancelled
  alone.

---

## W. The school's answer to a request, and hers (wire 9.3.0-pre.3, 2026-12-03)

Her #55, #98 and #103 (`designs/approval-system-103.md` R4.5; migrations M5.37, M5.38). Nothing here
moves money: each road makes 0 Stripe calls and writes no charge, invoice or ledger row.

- **The suggestion** (`POST /staff/requests/:id/counter`, any staff role). Staff answer a lesson or a
  Board & Train with their own time, place or dates. The request waits for her
  (`'approved-awaiting-payment'` with `countered_at`), and each new suggestion replaces every term of
  the last and is strictly later. One of her own times is refused while the request is `'submitted'` (that
  is an approve) and taken once an answer waits for her, so staff can correct one. A trainer who already
  teaches then is 409 `trainer_unavailable` (`lib/trainerSchedule.ts`). **The approve refuses nothing new.**
- **Her yes** (`POST /requests/:id/confirm`) sends `countered_at` back, checked first under the row lock,
  so it cannot book terms she did not see. A first Board & Train approval has none; approving a request
  the school has already answered stamps one, because a yes to the earlier approval names nothing. A
  lesson books at the suggested place, a public spot, or else at hers. Her refusal carries no `details`:
  another family's lesson is not hers to read.
- **Her edit** of a suggestion drops all of it and returns the request to `'submitted'`. `{}` names nothing and
  changes nothing.
- **`closed_by`** says who closed a cancelled request, and is the declined rule. A row closed before
  M5.37 has none and keeps the old inference (`approved_by_staff_id`). The deny's `reason` is kept as
  `staff_note` and told to her (DISCREPANCIES NOTE-5, closed).
- **Every answer is told once** (`lib/enqueueApprovalNotice.ts`), keyed `staff-approve:<requestId>:<n>`,
  in the words `lib/requestNotices.ts` holds. `notice_seq`, the `n`, never reaches the wire.
- **Staff read her lesson address** while the request is `'submitted'` or a suggestion waits for her, and a
  place staff suggested only while it waits. Her own place retyped (case, punctuation, spaces) is no new one.
- **The lock:** the lesson approve, the lesson suggestion and her yes to one take `trainer:<staffId>`
  (`db/locks.ts`), pinned by `trainer-lock-order.test.ts`.

---

## X. Staff book and change day sessions for a family (wire 9.3.0-pre.6, 2026-12-04)

Items 85 ("allow CRUD for all booking types") and 60 (a staff member can book, and an owner or
manager can book over a full day); `designs/o-staff-book.md` with its §13 amendments; migration
M5.40 (`bookings.booked_by_staff_id`, `.over_capacity`, `.over_capacity_by_staff_id`, the CHECK
`bookings_over_capacity_by_check`). Nothing here moves money: the four routes take no Stripe
client, write no charge, invoice or refund, and `order.charge_status` is always `'none'`.

- **The create** (`POST /staff/owners/:id/booking-orders`, any staff role; a family principal is 403).
  The body is hers (`PostBookingOrdersRequest`) plus `override_capacity`, `.strict()` (a body naming
  the family is 400). The server runs HER order core (`lib/createDayProgramOrder.ts`) for the family
  `:id`, which must be live (404): the same ownership check, gates, plan, lots and ledger rows as her
  own Confirm, each `booking-debit` also naming the staffer (`credit_ledger.created_by_staff_id`) and
  each session the booker (`bookings.booked_by_staff_id`). Two differences only: the same-day cutoff
  does not bind staff (DAY-08), and a date that is today at or past its campus's pickup close is 409
  `session_ended`. 201 is her answer plus `family_told`.
- **The override** (`override_capacity`, owner and manager; a non-empty list from a trainer is 403
  `capacity_override_role_required`; `GET /me` `capabilities.override_capacity`). A listed cell must
  be one of the order's (campus, date) pairs, listed once (422). Under the cell's lock, a cap of 0 (a
  closed day) still refuses `insufficient_capacity`; otherwise the dogs book, past the cap if they
  must, and a session whose own insert went over is stamped `over_capacity` with the overrider
  (`over_capacity_by_staff_id`). The cap is never written, `after_school_full` is never passed, and
  every unlisted full cell refuses as before, one cell per answer.
- **The change** (`POST /staff/bookings/:id/rebook`): one upcoming day-school or day-care session,
  exactly its live dogs, exactly one date; it must change the day, the campus, the program or an
  after-school tick. One transaction cancels the old session (every credit back through the one
  return writer, no `booking-cancelled` row, its stored reason "Moved to …" / "Changed to …" /
  "After-school changed") and books the new part through her core for the old row's family. The
  new session carries the old one's booker; a change that keeps its day and campus re-takes its own
  seats and never stamps `over_capacity` anew (it keeps the old stamp only while the day is still
  over). 200 answers the cancelled row, the new order and session, `plan`, `returned` and
  `credit_moves` (each unspent credit that changed pool, tier, printed date or liveness, read after
  both writes). A refusal leaves the old session, its debits and its reminders as they were.
- **The checks** run the write's whole transaction and roll it back, notice included; they share
  one 60-a-minute throttle per staffer (`throttle:order-check:staff:<staffId>:<minute>`).
- **The family is told** by one `booking-confirmed` feed row, "Booked by the school" or "Booking
  moved" / "Booking changed", in its own savepoint (`lib/staffBookingNotices.ts`): a failed notice is
  logged and answers `family_told: false`, never un-booking or un-spending.
- **Staff reads only** (`GET /staff/bookings`, the staff answers): `booked_by_staff`,
  `over_capacity: true`, `over_capacity_by_staff`. Her reads never carry them. `GET /availability`
  and the day-capacity answers gain `booked_dogs`, the seat count not floored (17 of 15).
- **The locks:** the create takes her order's (`db/locks.ts`); the change takes claim → dog → both
  cells' capacity → the old order's charge → the old row → the dog rows `FOR SHARE` → one pool call,
  all before any write. Pinned by `test/contracts/staff-booking-lock-order.test.ts`.

---

## X.1 The offerings: create, edit, stop (wire 9.3.0-pre.7, 2026-12-04)

Her item 81, "offerings should have a edit, create, delete - basic crud" (`designs/o-offerings-crud.md`; migration
M5.41). Δ: `GET`, `POST /staff/credit-packages`, `PATCH /staff/credit-packages/:key` widened, and
`POST /staff/credit-packages/:key/retire`; `CreditPackageWire.upcoming`; the purchase's three `expected_*`.

- **A new pack, a name, Popular or Lasts apply at once; a price or credit change sells 30 days later**
  (Chicago, her default 1), as a scheduled row the shop names as `upcoming`. Credits already bought keep
  their date, price and count: a row's price, credits, key, campus, program, tier, single day and first day
  are written once (trigger `credit_packages_terms_fixed`), and one row per key is open-ended.
- **Stop selling** closes the row at today and cancels a scheduled change. Nothing is erased, but a
  scheduled row cancelled or replaced before its first day (which no purchase can reference) is deleted;
  the audit log keeps it whole with its staffer, and `created_by_staff_id` names who made each row.
- **The purchase** compares what the app showed with the row on sale in tx1 (422 `package_terms_changed`),
  refuses a body without the three while that row took effect today or yesterday, and freezes the row's
  months on the charge (`charges.expiry_months`), which the settle stamps.
- **Roles:** create and stop are owner and manager; a PATCH's `expiry_months` the credit hand-edit list, any
  other field owner or manager; the staff read any staff role.
- **Δ 9.3.0-pre.13 (her #114; `designs/o-price-start-date.md`; build DECISIONS 1533, 1560):** a price or credit change
  starts on a day staff pick (`starts_on`, owner or manager), at least 30 days out with no latest day; before this
  change's first allowed day, 422 `package_start_not_allowed` and nothing written; every staff answer carries `start_window`.

---

## Y. Staff book a lesson, enter a Board & Train, cancel one class meeting (wire 9.3.0-pre.9, 2026-12-12)

Item 85 part 2 (`designs/o-staff-book-2.md` with its §13 amendments). No migration: the lesson stamps
`bookings.booked_by_staff_id` (M5.40), the entry writes existing `pending_requests` columns, and the class
cancel writes the columns every cancel writes. **Nothing here moves money:** the two new routes take no Stripe
client, and none of the three writes an order, charge, invoice, refund or ledger row.

- **The lesson** (`POST /staff/owners/:id/lessons`, any staff role; a family principal is 403). One private
  lesson for the family `:id`, booked at once, with no request from them. The server reads the trainer's lesson
  price under the staff row's `FOR SHARE` as `quoted_price_cents` (no price is sent), defaults the length to 60
  minutes, and books through her yes's own core (`lib/lessonBooking.ts`): the trainer's lock and calendar (409
  `trainer_unavailable` with the lesson in the way), then the booking gates (a card on file, vaccines, the
  agreements; no evaluation gate), then the insert and the reminders. Before the core, under the dogs' locks,
  each dog is read again (404 if removed since) and may hold no other live lesson over the hour, with any trainer
  (409 `conflict`, no `details`, the sentence naming that lesson), so a second staff tap is refused, never a
  second billable lesson. The booking carries `booked_by_staff` on staff reads. The family is told at once,
  "You're booked!", queued to her phone under the key `staff-booked-lesson:<bookingId>`; a cancel before the tick
  cancels it. The offerings switch is not read.
- **The Board & Train entry** (`POST /staff/owners/:id/board-and-train`, any staff role). It books nothing: it
  writes a request shaped as a school suggestion (`'approved-awaiting-payment'`, `countered_at` and `approved_at`
  now, the trainer, the two instants, 200000, the note as `staff_note`; `length_weeks` 2; no preferred dates,
  no lesson columns, nothing of hers invented). The hand-back is on a later Chicago day (422). Under the dog's
  lock: the dog read again (404), an open Board & Train for the dog (422 `already_requested`), a stay over the
  dates (422). She is told on the suggestion's queue (`staff-approve:<requestId>:1`). Her yes books it as any
  suggestion; staff may take it back or suggest other dates before she answers. The booking gates run at her
  yes.
- **Her edit of a request with no dates of hers** (`PATCH /requests/:id`): a body that names anything but
  `preferred_dates`, on a request with no live preferred date, is 422 `invalid_payload` "preferred_dates is
  required: the school set up this request, so it has none of yours yet". `{}` still answers 200 unchanged.
- **The staff cancel of one class meeting** (`POST /staff/bookings/:id/cancel` on a `'group-class'` row, any
  staff role; her own cancel of a class row keeps its 422). Claim → the cohort → the row, both `FOR NO KEY
  UPDATE`. Refused: a row with no run, or its run gone (404); already cancelled, not upcoming, or started (409);
  the dog's earliest live row of the run, which the class's charge is filed under (409), so only a withdraw ever
  cancels it. Otherwise the row is cancelled with who and why, her feed row names the class and says the dog is
  still in it, and the meeting's reminder goes. The dog stays enrolled and keeps her seat; nothing comes back and
  Stripe is not called. On staff reads, a class row's `can_cancel` says whether this cancel would be taken.
- **The locks:** the lesson takes claim → the trainer's staff row `FOR SHARE` → its dogs ascending → the
  trainer; the entry claim → the staff row → its dog; the meeting cancel claim → cohort → row (`db/locks.ts`).
  Pinned by `trainer-lock-order.test.ts` and `class-meeting-lock-order.test.ts`.
