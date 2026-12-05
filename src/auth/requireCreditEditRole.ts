import type { FastifyRequest } from 'fastify';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import { ApiError } from '../lib/errors.js';
import { passesRoleList } from '../lib/staffCapabilities.js';
import type { Principal } from './principal.js';

/**
 * The guard on the credit editors, whose roles are data (STAFF-U07; design §2.1:2074,
 * §2.4:3079-3083): a role passes when it is `owner` or on
 * `staff.credit_hand_edit_role_list`, read at the verb so an owner's edit of the list
 * binds the next request. Any other role is 403 `credit_edit_role_required`, and a
 * non-staff principal the plain 403 `forbidden`. `capabilities.edit_credits` mirrors it
 * through the same `passesRoleList`.
 */
export async function requireCreditEditRole(request: FastifyRequest): Promise<void> {
  await assertCreditEditRole(request.principal);
}

/**
 * The same check on a principal, for a verb that judges it after the body parses: the
 * catalog PATCH asks it only of a body that carries `expiry_months` (item 81;
 * designs/o-offerings-crud.md §2.9).
 */
export async function assertCreditEditRole(principal: Principal | null | undefined): Promise<void> {
  if (!principal) {
    throw new ApiError('unauthenticated', 'requireCreditEditRole used without authenticate');
  }
  if (principal.kind !== 'staff') {
    throw new ApiError('forbidden', 'staff role required');
  }
  const { credit_hand_edit_roles: roles } = await settingsRepository.staff();
  if (!passesRoleList(principal.role, roles)) {
    throw new ApiError(
      'credit_edit_role_required',
      `the ${principal.role} role is not on the credit edit list`,
    );
  }
}
