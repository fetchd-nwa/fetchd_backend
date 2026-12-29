import type { PendingRequestFullRow } from '../db/repositories/requestsRepository.js';
import { ApiError } from './errors.js';

/**
 * A request's `revision` (O-REQ-EDIT-ORDER; wire 9.3.0-pre.82; designs/req-edit-order.md Revision 3
 * §1.2). The rule: `revision` moves when what a person decides on moves: what she asked, the
 * school's answer, or the status; bookkeeping no reader decides on does not. The repository's
 * writers move it (`requestsRepository`), each in its own UPDATE. Her edit and the staff approve,
 * counter and deny may send the one they were opened on; it is checked here, under the row's lock.
 */

/** Any key but `revision`: `{revision}` alone is `{}`, and neither changes a thing. */
export function namesAnEdit(body: object): boolean {
  return Object.keys(body).some((key) => key !== 'revision');
}

type StaleRow = Pick<PendingRequestFullRow, 'revision' | 'status' | 'closedBy'>;

/** 409 `stale_revision` + `RequestChangedDetails`: where the request stands now. */
export function staleRequestError(row: StaleRow): ApiError {
  return new ApiError(
    'stale_revision',
    'This request changed after you opened it, so nothing was done. Read it again.',
    {
      kind: 'request_changed',
      revision: row.revision,
      status: row.status,
      ...(row.closedBy !== null ? { closed_by: row.closedBy } : {}),
    },
  );
}

/**
 * The verb was opened on this revision, or names none (no check). Run after `assertNotRanOut`, so a
 * request the clock closed says so in one sentence, ticked or not, and the row's stored status is
 * its standing; and before the state guard, since a change of state is what the person needs to see.
 */
export function assertOpenedOn(row: StaleRow, revision: number | undefined): void {
  if (revision !== undefined && revision !== row.revision) throw staleRequestError(row);
}
