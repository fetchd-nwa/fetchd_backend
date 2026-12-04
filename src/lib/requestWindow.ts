import { settingsRepository } from '../db/repositories/settingsRepository.js';
import type { Tx } from '../db/tx.js';
import { beyondBookingHorizonError } from './bookingErrors.js';
import { lastBookableDate } from './bookingHorizon.js';
import { bucketToChicagoDate } from './chicagoDate.js';
import { ApiError } from './errors.js';

/**
 * Every date of a request, hers or one the school suggests, is in the future (`invalid_payload`)
 * and no later than the horizon (`beyond_booking_horizon`), reckoned on the Chicago day the instant
 * falls on, as `POST /bookings` reckons it. Shared by `POST` and `PATCH /requests` and the staff
 * counter (`key` names the date in the refusal). It reads the clock and a setting, so it runs
 * inside `withMutation`, after the claim (DECISIONS 128(a)).
 */
export async function assertDatesWithinWindow(
  tx: Tx,
  key: 'preferred_dates entry' | 'scheduled_at' | 'dropoff_at',
  dates: readonly string[],
  now: Date,
): Promise<void> {
  const { booking_horizon_months: months } = await settingsRepository.dayGlobal(tx);
  const last = lastBookableDate(now, months);
  for (const iso of dates) {
    if (Date.parse(iso) <= now.getTime()) {
      throw new ApiError('invalid_payload', `${key} ${iso} is in the past`);
    }
    const date = bucketToChicagoDate(iso);
    if (date > last) throw beyondBookingHorizonError(date, last);
  }
}
