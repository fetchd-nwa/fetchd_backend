import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePrincipal, resolveAuthHook, type AuthRouteOptions } from '../auth/plugin.js';
import type {
  AnnouncementSignupStatusWire,
  DeleteAnnouncementSignupResponse,
  PostAnnouncementSignupRequest,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { lockAnnouncement } from '../db/locks.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { announcementSignupsRepository } from '../db/repositories/announcementSignupsRepository.js';
import { announcementsRepository } from '../db/repositories/announcementsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import type { Tx } from '../db/tx.js';
import {
  toAnnouncementSignupStatusWire,
  type AnnouncementSignupColumn,
} from '../lib/announcementWire.js';
import { ApiError } from '../lib/errors.js';
import { requireOwner } from '../lib/principalNarrows.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * `GET /announcements/:id/signup` · `POST /announcements/:id/signup` ·
 * `DELETE /announcements/:id/signup` `[auth, owner]` — a family signs her dogs up on a Class or
 * Event announcement that takes sign-ups, changes them, or withdraws (item 66, wire 9.3.0-pre.8;
 * design `designs/o-announce-signup.md` §2.7). Staff get 403 on all three: they read the list at
 * `GET /staff/announcements/:id/signups`.
 *
 * A sign-up is a list for staff: it charges nothing, spends no credit, holds no class seat and
 * is not an enrolment (§2.8, §2.9). No booking gate applies (no card, vaccine, evaluation or
 * agreement check).
 *
 * **The write.** One `withMutation` transaction: (1) every requested dog a live dog of hers (not
 * hers and not existing answer the same 404, so ids cannot be probed across families); (2)
 * `lockAnnouncement` (`SELECT … FOR UPDATE`), the row live and taking sign-ups, else 404; (3) her
 * counted set and the live count read UNDER that lock, so two families racing for the last place
 * are served one at a time and a staff edit that locks first sees every sign-up committed before
 * it (M4). A change that only removes dogs is always allowed; one that adds a dog is 422
 * `signup_closed` when staff have closed it, and 422 `signup_full` when the live dogs, less hers,
 * plus her requested dogs would pass `capacity`. (4) Her dropped dogs' rows expire; the added
 * dogs get rows; a kept dog keeps its `signed_up_at`. Every count passes `liveSignup` (the row,
 * its dog and its owner live, D24).
 *
 * **Never cached.** The family read's `signup` carries only what a staff write changes; the
 * count and her own sign-up are read fresh here, so a family's sign-up never bumps the
 * announcements cache (SU12).
 */

const idParamSchema = z.object({ id: uuidId() });

// D10: up to 10 dogs in one sign-up (a body cap, not a household limit).
const MAX_SIGNUP_DOGS = 10;
// Lowercased at the parse (`uuidId`), so the distinct check compares one spelling.
const postBodySchema = z
  .object({ dog_ids: z.array(uuidId()).min(1).max(MAX_SIGNUP_DOGS) })
  .strict();

/**
 * The contract type and this schema are one shape, or `tsc` fails here (the
 * `PostEventsRsvpBodyConformance` pattern). If this goes red, the WIRE TYPE moves.
 */
export type PostAnnouncementSignupBodyConformance = Expect<
  Equal<z.input<typeof postBodySchema>, PostAnnouncementSignupRequest>
>;

export function registerAnnouncementSignupsRoute(
  app: FastifyInstance,
  opts: AuthRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);

  // --- GET /announcements/:id/signup ---------------------------------------------------
  app.get(
    '/announcements/:id/signup',
    { preHandler: [authHook] },
    async (request): Promise<AnnouncementSignupStatusWire> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'read an announcement sign-up');
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const row = await announcementsRepository.findSignupById(id);
      if (row === undefined || row.expiredAt !== null || row.signupState === 'none') {
        throw notTakingSignups(id);
      }
      return statusOf(id, row.signupState, row.signupCapacity, principal.ownerId);
    },
  );

  // --- POST /announcements/:id/signup --------------------------------------------------
  // Her sign-up becomes exactly `dog_ids` (a replace). Idempotent, owner-only, the capacity and
  // the closed state checked under the announcement's lock.
  app.post(
    '/announcements/:id/signup',
    { preHandler: [authHook] },
    async (request, reply): Promise<AnnouncementSignupStatusWire> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'sign up for an announcement');
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const body = parseOrThrow(postBodySchema, request.body, 'body');
      const dogIds = distinctDogs(body.dog_ids);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

      // cache-noop: announcement_signups are never read through the cache (the family read's
      // `signup` holds only what a staff write changes; the counts are read fresh).
      const outcome = await withMutation<AnnouncementSignupStatusWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /announcements/:id/signup',
          requestHash: hashRequestBody({ id, dog_ids: dogIds }),
        },
        async (tx) => {
          // 1. Every dog a live dog of hers: not hers and not existing are one 404.
          for (const dogId of dogIds) {
            const owned = await dogsRepository.findOwnedExists(dogId, principal.ownerId, tx);
            if (!owned) throw new ApiError('not_found', `dog ${dogId} not found`);
          }
          // 2. The announcement's row: sign-ups and staff edits serialize here.
          const locked = await lockAnnouncement(tx, id);
          if (locked === undefined || locked.expiredAt !== null || locked.signupState === 'none') {
            throw notTakingSignups(id);
          }
          // 3. Under the lock: her counted set, and what she adds.
          const current = await announcementSignupsRepository.countedForOwner(
            id,
            principal.ownerId,
            tx,
          );
          const currentIds = new Set(current.map((row) => row.dogId));
          const added = dogIds.filter((dogId) => !currentIds.has(dogId));
          if (added.length > 0) {
            if (locked.signupState === 'closed') {
              throw new ApiError('signup_closed', `announcement ${id}: sign-ups are closed`);
            }
            if (locked.signupCapacity !== null) {
              const liveDogs = await announcementSignupsRepository.countDogs(id, tx);
              if (liveDogs - current.length + dogIds.length > locked.signupCapacity) {
                throw new ApiError('signup_full', `announcement ${id}: sign-ups are full`);
              }
            }
          }
          // 4. Expire her dropped dogs, insert the added; a kept dog keeps its row.
          await announcementSignupsRepository.replaceForOwnerTx(tx, {
            announcementId: id,
            ownerId: principal.ownerId,
            dogIds,
            added,
          });
          return {
            status: 200,
            body: await statusOf(
              id,
              locked.signupState,
              locked.signupCapacity,
              principal.ownerId,
              tx,
            ),
          };
        },
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- DELETE /announcements/:id/signup ------------------------------------------------
  // Withdraw: whatever the announcement's state, removed or closed included; a no-op when she
  // has none. 404 only for an id that never existed.
  app.delete(
    '/announcements/:id/signup',
    { preHandler: [authHook] },
    async (request, reply): Promise<DeleteAnnouncementSignupResponse> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'withdraw an announcement sign-up');
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

      // cache-noop: announcement_signups are never read through the cache (as POST).
      const outcome = await withMutation<DeleteAnnouncementSignupResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'DELETE /announcements/:id/signup',
          requestHash: hashRequestBody({ id }),
        },
        async (tx) => {
          const locked = await lockAnnouncement(tx, id);
          if (locked === undefined) {
            throw new ApiError('not_found', `announcement ${id} not found`);
          }
          await announcementSignupsRepository.expireForOwnerTx(tx, id, principal.ownerId);
          return { status: 200, body: { ok: true as const } };
        },
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );
}

/** Unknown, removed, or taking no sign-up: one 404 to a family (§2.7). */
function notTakingSignups(id: string): ApiError {
  return new ApiError('not_found', `announcement ${id} not found, or it takes no sign-ups`);
}

/** The same dog twice in one sign-up is a client defect: refused distinctly. */
function distinctDogs(dogIds: string[]): string[] {
  if (new Set(dogIds).size !== dogIds.length) {
    throw new ApiError('bad_request', 'invalid body: dog_ids: must be distinct');
  }
  return dogIds;
}

/** Her status: the live count, `full`, and her counted dogs; inside the write's tx when given. */
async function statusOf(
  id: string,
  state: Exclude<AnnouncementSignupColumn, 'none'>,
  capacity: number | null,
  ownerId: string,
  tx?: Tx,
): Promise<AnnouncementSignupStatusWire> {
  const dogsSignedUp = await announcementSignupsRepository.countDogs(id, tx);
  const mine = await announcementSignupsRepository.countedForOwner(id, ownerId, tx);
  return toAnnouncementSignupStatusWire({ announcementId: id, state, capacity, dogsSignedUp, mine });
}
