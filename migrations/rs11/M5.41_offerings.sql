-- M5.41 (her item 81; wire 9.3.0-pre.7; designs/o-offerings-crud.md §2.1, §2.3) — who wrote each catalog row, one
-- open row per key, a row's terms written once, and a purchase's months frozen on its charge. The id is a proposal; the orchestrator rules it at landing and
-- renames this file and rs11-steps.test.ts together.
-- Additive: no column dropped, no row moved. Existing rows get created_by_staff_id NULL (seed and migration
-- rows have no staffer). The index needs at most one open row per key, which every writer so far keeps; a
-- database that breaks it fails here and nothing is applied.
-- Rev.: DROP TRIGGER credit_packages_terms_fixed ON credit_packages; DROP FUNCTION credit_packages_terms_fixed();
--       DROP INDEX credit_packages_one_open_row_uidx; ALTER TABLE credit_packages DROP COLUMN created_by_staff_id;
--       ALTER TABLE charges DROP COLUMN expiry_months (its CHECK goes with it); and the table's COMMENT as it read
--       before: 'Effective-dated catalog of purchasable credit packages: each row names one campus, program and tier,
--       and a key names one campus. Repricing or retiring closes effective_to; an expiry_months edit opens a new row,
--       or corrects a row opened that same Chicago day in place. Never edit a price.'
SET LOCAL lock_timeout = '5s';

ALTER TABLE credit_packages
  ADD COLUMN created_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL;

-- A pack's or top-up's months, frozen at tx1 like amount_cents and credits_count (M4.10). NULL on every charge
-- written before this step and on every charge that buys no credits; the settle then reads the row's months.
ALTER TABLE charges
  ADD COLUMN expiry_months integer,
  ADD CONSTRAINT charges_expiry_months_check CHECK (expiry_months IS NULL OR expiry_months > 0);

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
-- As every function a step creates (M4.08, M5.01, M5.29): EXECUTE is PUBLIC's by default, and no API role may hold it.
REVOKE ALL ON FUNCTION credit_packages_terms_fixed() FROM PUBLIC, anon, authenticated;

-- schema.sql's wording: the catalog says what this step made it.
COMMENT ON TABLE credit_packages IS 'Effective-dated catalog of purchasable credit packages: each row names one campus, program and tier, and a key names one campus. Price, credits, key, campus, program, tier, single_day and effective_from are written once (trigger credit_packages_terms_fixed); a price or credit change is a new row selling 30 days on; a name, Popular or expiry_months edit opens a new row today or corrects today''s row in place; a stop closes effective_to. Rows are never deleted, with one exception: a scheduled row (effective_from after today) that is cancelled or replaced before its first day, which no purchase can reference; the audit trigger keeps it whole with its staffer.';
