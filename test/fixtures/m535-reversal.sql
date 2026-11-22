-- The reversal of M5.35 (plan one-off O-FAY-ALUMNI, her bug #73; designs/fayetteville-daycare.md
-- Amendment A1.2 "The reversal"). A fixture, NEVER a step file: the rehearsal applies every
-- `M*.sql` under `migrations/`. Run it the way the runner runs a step (one transaction, the
-- actor set); on production, the same text as a forward step (729 L5's form).
-- Rev.: run M5.35 again; its last statement reopens the key's latest row.
--
-- It closes every row of `daycare-alumni-10-fayetteville` with `effective_to = effective_from`,
-- never a DELETE (a purchase's ledger row names its `package_id`). On its own, with day care
-- still on at Fayetteville, it strands nothing, so it carries no guard (unlike M5.25's
-- reversal): lots already bought keep paying, because the order plan's alumni pass reads lots,
-- not rows; the shop stops listing the pack, no alumni day there is askable, and the desk's
-- third check (`assertPoolBookable`, "no alumni package sells") refuses an alumni add there
-- again.
--
-- Switching day care off at Fayetteville is two reversals in a fixed order: this one FIRST,
-- then M5.34's (its header's `Rev.:`). M5.34's alone leaves the $320.00 pack on sale for a
-- program that answers `program_not_offered`; and M5.34's guard (d) refuses its own re-run
-- while this row is live. Re-opening goes in landing order: M5.34, then M5.35.
--
-- It mirrors the step: the same `lock_timeout`, the same catalog lock.
SET LOCAL lock_timeout = '5s';

LOCK TABLE credit_packages IN SHARE ROW EXCLUSIVE MODE;

UPDATE credit_packages
   SET effective_to = effective_from
 WHERE key = 'daycare-alumni-10-fayetteville';
