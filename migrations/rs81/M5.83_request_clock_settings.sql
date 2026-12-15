-- M5.83 (item 103, Slice 2; wire 9.3.0-pre.81 (placeholder; main assigns); designs/approval-system-103.md
-- 5.4): the four settings the clock and the lesson reminders read, each LIVE through `lib/settingsRegistry.ts`.
-- The DEFAULTs fill the seeded rows. Slice 2 creates no table, so this, the folder's last step, revokes nothing.
--
-- Rev.:
--   ALTER TABLE notification_settings DROP COLUMN lesson_prep_text, DROP COLUMN lesson_second_reminder_lead_hours;
--   ALTER TABLE messaging_settings DROP COLUMN request_expiry_hours, DROP COLUMN request_staff_reminder_hours;
-- A revert loses the four values. Reverse the three steps last to first.
SET LOCAL lock_timeout = '5s';

ALTER TABLE messaging_settings
  ADD COLUMN request_staff_reminder_hours integer NOT NULL DEFAULT 12
    CONSTRAINT messaging_settings_request_staff_reminder_hours_check
      CHECK (request_staff_reminder_hours BETWEEN 1 AND 48),
  ADD COLUMN request_expiry_hours integer NOT NULL DEFAULT 48
    CONSTRAINT messaging_settings_request_expiry_hours_check
      CHECK (request_expiry_hours BETWEEN 24 AND 48);

ALTER TABLE notification_settings
  ADD COLUMN lesson_second_reminder_lead_hours integer NOT NULL DEFAULT 2
    CONSTRAINT notification_settings_lesson_second_reminder_lead_hours_check
      CHECK (lesson_second_reminder_lead_hours BETWEEN 0 AND 12),
  ADD COLUMN lesson_prep_text text NOT NULL DEFAULT 'Bring treats and a 6 ft leash.'
    CONSTRAINT notification_settings_lesson_prep_text_check
      CHECK (char_length(lesson_prep_text) BETWEEN 1 AND 120);
