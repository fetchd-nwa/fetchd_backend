import { ApiError } from './errors.js';
import { dollars } from './requestBasics.js';

/**
 * A lesson is booked only at the price the desk showed (O-REQ-EDIT-ORDER; wire 9.3.0-pre.17;
 * designs/req-edit-order.md Revision 3b §3). Shared by the two staff roads that fix a lesson's
 * price: the approve (`routes/staffRequests.ts`) and the staff book (`bookStaffLesson`).
 */

/** 409 `lesson_price_changed` + `LessonPriceChangedDetails`: what this would book at now. */
export function lessonPriceChangedError(trainerStaffId: string, priceCents: number): ApiError {
  return new ApiError(
    'lesson_price_changed',
    `The trainer's lesson price changed to ${dollars(priceCents)} after this was opened, so nothing was booked.`,
    { kind: 'lesson_price_changed', trainer_staff_id: trainerStaffId, price_cents: priceCents },
  );
}

/** The price the desk showed is the one this books, or the body names none (no check). */
export function assertPriceShown(
  trainerStaffId: string,
  priceCents: number,
  shownCents: number | undefined,
): void {
  if (shownCents !== undefined && shownCents !== priceCents) {
    throw lessonPriceChangedError(trainerStaffId, priceCents);
  }
}
