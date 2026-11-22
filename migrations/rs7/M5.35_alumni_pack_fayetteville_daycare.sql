-- M5.35 (plan one-off O-FAY-ALUMNI, her bug #73; build DECISIONS 871, 881, 902) — the alumni
-- Fayetteville Day Care 10-pack, "Alumni Fayetteville Day Care 10 Visits": 10 credits for
-- $320.00, sold at Fayetteville day care as `daycare-alumni-10-bentonville` is at Bentonville.
-- One catalog row, in the runner's one transaction; `schema.sql`'s seed says the same
-- (`rs7-steps.test.ts` holds the two equal, and the rehearsal compares `credit_packages`).
-- Rev.: close the key with `effective_to = effective_from` (never a DELETE: a purchase names
-- its row; `test/fixtures/m535-reversal.sql`). To switch day care off at Fayetteville, the
-- order is fixed: M5.35's reversal FIRST, then M5.34's. M5.34's alone leaves this $320.00 pack
-- on sale for a program that answers `program_not_offered`, and M5.34's guard (d) refuses its
-- own re-run while this row is live (designs/fayetteville-daycare.md, Amendment A1.2).
--
-- Her words: "also fayetteville has alumni fayetteville 10 credits day care for $320 (needs to
-- be an option)" (#73). It overrides 704 (3)'s "alumni credits Bentonville-only"; alumni
-- credits still pay day care only at the campus that sold them (one pool per campus).
--   0. `lock_timeout` first, so a step queued behind a long transaction fails in 5 s and runs
--      again, instead of stalling the catalog behind its lock.
--   1. The catalog locked against writers before the guard reads it (M5.34's form): a row
--      another connection commits while the step runs waits for its commit, and one already
--      in flight is waited for and then read. Readers (the shop, a purchase's row read) do not
--      wait. The ledger is not locked: the guard reads no lot. The order plan's alumni pass
--      already spends any Fayetteville day care alumni lot, row or no row
--      (`orderCreditPlan.ts`, `findPayableLots(tx, poolOf(group, 'alumni'), ...)`), so this
--      step changes nothing about one. A non-zero runner exit (a lock timeout) means nothing
--      was applied: run it again.
--   2. The guard, naming keys and dates only:
--      a. M5.34's world. Fayetteville offers day care (`offerings -> 'day-care' -> 'offered'`),
--         else the pack would sell for a program not on offer. And
--         `single-day-daycare-fayetteville` is live today: with no live regular single day the
--         order plan's `cheaper` is empty (`planGroup`), so no alumni day there is askable and
--         the pack would sell beside a question nobody is asked. The regular 10-pack
--         `daycare-10-fayetteville` is NOT required (Fable r1 N3): neither askability nor the
--         desk reads it, and requiring it would refuse a run after a reversal, for no stated
--         reason, once a later step retires that pack.
--      b. The catalog at Fayetteville day care's alumni tier holds no row but this step's,
--         live or to come (another key, another date, or this step's key and date on other
--         terms), and no closed row of this key is on other terms (the reopen in 4 could open
--         it): so the step never leaves two live alumni rows there, or a price that is not
--         Bentonville's. A row whose window is over, and a row the reversal closed
--         (`effective_to = effective_from`), do not block.
--   3. The row: every column `daycare-alumni-10-bentonville`'s but key, campus and label. The
--      label is not Bentonville's form, because "Alumni Fayetteville 10 Visits" names the
--      day-school row M5.25 closed, still shown by any history row naming it.
--   4. The key's latest row is open: run again after the reversal, the insert above finds the
--      row the reversal closed and does nothing, so this reopens it rather than leave the pack
--      off sale. On a first run it changes nothing.
SET LOCAL lock_timeout = '5s';

LOCK TABLE credit_packages IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  today date := (now() AT TIME ZONE 'America/Chicago')::date;
  offered_note text;
  single_note text;
  other_rows text;
BEGIN
  PERFORM 1 FROM day_program_settings
   WHERE location = 'fayetteville'
     AND COALESCE((offerings -> 'day-care' ->> 'offered')::boolean, false);
  IF NOT FOUND THEN
    offered_note := 'not offered';
  END IF;

  PERFORM 1 FROM credit_packages
   WHERE key = 'single-day-daycare-fayetteville'
     AND location = 'fayetteville' AND mode = 'daycare' AND tier = 'regular' AND single_day
     AND effective_from <= today
     AND (effective_to IS NULL OR effective_to > today);
  IF NOT FOUND THEN
    single_note := 'not live on ' || today::text;
  END IF;

  SELECT string_agg(r.key || ' from ' || r.effective_from::text
                      || COALESCE(' to ' || r.effective_to::text, '')
                      || CASE WHEN r.on_step_terms THEN '' ELSE ' (not this step''s terms)' END,
                    ', ' ORDER BY r.key, r.effective_from)
    INTO other_rows
    FROM (
      SELECT cp.key, cp.effective_from, cp.effective_to,
             (cp.key = 'daycare-alumni-10-fayetteville'
              AND cp.location = 'fayetteville' AND cp.mode = 'daycare' AND cp.tier = 'alumni'
              AND cp.credits = 10 AND cp.price_cents = 32000 AND NOT cp.single_day)
               AS on_step_terms,
             (cp.effective_to IS NULL OR cp.effective_to > GREATEST(cp.effective_from, today))
               AS live_or_to_come
        FROM credit_packages cp
       WHERE (cp.location = 'fayetteville' AND cp.mode = 'daycare' AND cp.tier = 'alumni')
          OR cp.key = 'daycare-alumni-10-fayetteville'
    ) r
   WHERE (r.live_or_to_come AND NOT (r.on_step_terms AND r.effective_from = '2026-01-01'))
      OR (r.key = 'daycare-alumni-10-fayetteville' AND NOT r.on_step_terms);

  IF offered_note IS NOT NULL OR single_note IS NOT NULL OR other_rows IS NOT NULL THEN
    RAISE EXCEPTION 'M5.35 refused: the alumni Fayetteville Day Care 10-pack goes on sale only in M5.34''s world, as the one alumni row at Fayetteville day care. Day care at fayetteville: %. single-day-daycare-fayetteville: %. Catalog rows at Fayetteville day care''s alumni tier, or of this step''s key, other than this step''s: %. Run M5.34 first (it offers day care there and opens its single day), close or correct those rows, then run the step again.',
      coalesce(offered_note, 'offered'), coalesce(single_note, 'live'), coalesce(other_rows, 'none');
  END IF;
END $$;

INSERT INTO credit_packages (key, location, mode, tier, credits, price_cents, label, is_popular, single_day, expiry_months, effective_from) VALUES
  ('daycare-alumni-10-fayetteville', 'fayetteville', 'daycare', 'alumni', 10, 32000, 'Alumni Fayetteville Day Care 10 Visits', false, false, 1, '2026-01-01')
ON CONFLICT (key, effective_from) DO NOTHING;

UPDATE credit_packages
   SET effective_to = NULL
 WHERE id = (SELECT id FROM credit_packages
              WHERE key = 'daycare-alumni-10-fayetteville'
              ORDER BY effective_from DESC
              LIMIT 1)
   AND effective_to IS NOT NULL;
