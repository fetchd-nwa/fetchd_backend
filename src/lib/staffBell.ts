import {
  LOCATIONS,
  type LocationKey,
  type StaffBellCountsWire,
  type StaffBellWire,
} from '../contracts/wire.js';
import { db } from '../db/client.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { staffSeenRepository } from '../db/repositories/staffSeenRepository.js';
import { threadsRepository } from '../db/repositories/threadsRepository.js';
import { isAddressedTo, type StaffReader } from './wireManyThreads.js';

/**
 * `GET /staff/notifications/summary` (9.2.0 `StaffBellWire`; design 7.1.0 NOTIF-U33, signed
 * §2.9:4554; her answer 5: the desk is told by the bell and the tab title). Both campuses for
 * every caller, keyed by the FAMILY's `location` (CR36):
 *   · `unread_client_threads`: the threads addressed to the reader with anything unread for HER,
 *     read off the same rows and the same rule as `GET /staff/threads` (`isAddressedTo`,
 *     `staff_unread_count`), so a read clears only the reader's bell (question 72);
 *   · `pending_requests`: live `submitted` requests, the read behind
 *     `GET /staff/requests?status=submitted` (`requestsRepository.findLive`, A2.3);
 *   · the three `new_*` (9.3.0-pre.18; her #132; designs/o-portal-badges.md §3.3): the bookings new
 *     to the reader since their own last look (`staff_seen`), keyed by the BOOKING's campus
 *     (`bookingsRepository.countNewForStaff`, one predicate with what a look lists).
 * A family with no campus (`owners.location` NULL) counts on BOTH campuses, threads and requests
 * alike: a family with no campus belongs to either (her precedent, DECISIONS 494 (f); the Opus
 * pass-2 seat's M2, default ruled in MB42, pending her answer). So a sum over both campuses counts
 * her twice, and `all` counts each thread, request, order and booking once. Nothing about money
 * (RULING §10 item 8).
 */
export async function staffBell(reader: StaffReader, now: Date): Promise<StaffBellWire> {
  const [threads, submitted, fresh] = await Promise.all([
    threadsRepository.findLiveForStaff(),
    // Item 103 Slice 2 (R5.1a.2, Fable N3): through the standing, so the bell never counts a
    // request past its `reply_by` that the tick has not closed yet.
    requestsRepository.findLive('submitted', now),
    countNew(reader.staffId),
  ]);
  const [unread, families] = await Promise.all([
    threadsRepository.findStaffUnreadCounts(
      threads.map((t) => t.id),
      reader.staffId,
    ),
    ownersRepository.findNamesByIds([
      ...threads.map((t) => t.ownerId),
      ...submitted.map((r) => r.ownerId),
    ]),
  ]);
  const countsOf = (at: LocationKey | 'all'): StaffBellCountsWire => ({
    unread_client_threads: 0,
    pending_requests: 0,
    new_bookings: fresh[at].bookings,
    new_lodging: fresh[at].lodging,
    new_lessons: fresh[at].lessons,
  });
  const by = { fayetteville: countsOf('fayetteville'), bentonville: countsOf('bentonville') };
  const all = countsOf('all');
  // MB42's default, pending her answer: no campus → both. Counting her on neither is `[]` here.
  const campusesOf = (ownerId: string): readonly LocationKey[] => {
    const campus = families.get(ownerId)?.location ?? null;
    return campus === null ? LOCATIONS : [campus];
  };
  for (const thread of threads) {
    if (!isAddressedTo(thread, reader) || (unread.get(thread.id) ?? 0) === 0) continue;
    all.unread_client_threads += 1;
    for (const campus of campusesOf(thread.ownerId)) by[campus].unread_client_threads += 1;
  }
  all.pending_requests = submitted.length;
  for (const request of submitted) {
    for (const campus of campusesOf(request.ownerId)) by[campus].pending_requests += 1;
  }
  return { by_location: by, all };
}

async function countNew(staffId: string) {
  const seen = await staffSeenRepository.thresholds(db, staffId);
  return bookingsRepository.countNewForStaff(db, { staffId, seen });
}
