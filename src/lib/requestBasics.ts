/**
 * What `lib/requestNotices.ts` words its sentences with. A leaf: it imports nothing, so the notices
 * load with no environment.
 */

/** The two services staff answer before anything is booked (`lib/requestServices.ts`). */
export type RequestServiceCategory = 'private-lesson' | 'board-and-train';

export function isRequestService(category: string): category is RequestServiceCategory {
  return category === 'private-lesson' || category === 'board-and-train';
}

/** "Pepper", "Bao and Luna", "Bao, Luna and Pepper". */
export function namesOf(dogNames: readonly string[]): string {
  if (dogNames.length <= 1) return dogNames[0] ?? 'your dog';
  return `${dogNames.slice(0, -1).join(', ')} and ${dogNames[dogNames.length - 1]}`;
}

/** "$150", "$2,000", "$150.50": whole dollars when there are no cents. */
export function dollars(cents: number): string {
  const whole = cents % 100 === 0;
  return `$${(cents / 100).toLocaleString('en-US', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}
