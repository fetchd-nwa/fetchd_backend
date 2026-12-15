import type { NotificationType } from '../contracts/wire.js';

/**
 * D3 push-preference enforcement for the scheduler. The in-app feed entry is
 * ALWAYS written by the delivery tx — the DB is the source of truth; this module
 * decides only whether the PUSH channel fires for a given delivery, honoring the
 * owner's account toggles.
 *
 * Two gates, both opt-OUT (the default is "send"):
 *   1. `push_notifications_enabled = false` — the master switch mutes every push.
 *   2. `push_notification_categories[category] = false` — the owner muted the one
 *      category this notification belongs to. The jsonb column defaults to '{}',
 *      so a MISSING key means "send"; only an explicit boolean `false` opts out.
 */

/**
 * The account screen exposes six per-category push toggles — the mobile
 * `NotificationCategoryKey` union (mobile/src/types/user.ts), rendered by
 * `NotificationCategoryPanel`: booking-confirmations, booking-reminders,
 * report-cards, session-photos, urgent-updates, announcements. Four of them
 * gate a scheduled type the worker actually pushes today (`announcements` since
 * item 115), so `PUSH_TYPE_CATEGORY` below is total over exactly the push-capable
 * scheduled types and no others — `Record<PushCapableType, …>` is what enforces
 * that, so adding an arm to the union without a category is a compile error
 * rather than a silent ungated push.
 */
type PushCategoryKey =
  | 'booking-confirmations'
  | 'booking-reminders'
  | 'urgent-updates'
  | 'announcements';

/**
 * The notification types a per-category toggle governs. Every other arm of
 * `NotificationType` is feed-only (or never enqueued to `scheduled_notifications`),
 * with ONE deliberate exception: `class-meeting-moved` (item 110 Slice 2, wire
 * 9.3.0-pre.11) is queued and pushed, and is left out
 * of this union ON PURPOSE, so no category switch mutes it (P28's rule; tech
 * design q70): a class meeting somewhere else is news a family must not miss. The
 * master switch still mutes it (`shouldSkipPush`'s first gate). Do not "fix" the
 * omission by mapping it.
 */
type PushCapableType =
  // Her #50: queued since staff approval of her lesson or boarding stay started
  // pushing it (`lib/enqueueApprovalNotice.ts`). The app's *Booking confirmations*
  // switch mutes it from the day it pushes (plan unit P31's G4, told to her as T7,
  // DECISIONS 731); before #50 that switch gated nothing.
  | 'booking-confirmed'
  | 'booking-reminder'
  | 'boarding-profile-check'
  | 'payment-failed'
  // Wire 1.9.0. Only the credit-purchase webhook flip enqueues this type (the
  // invoice receipt is feed-only and never reaches the scheduler), and it is
  // the promised follow-up to a `processing` purchase. It sits in the same
  // category as its `payment-failed` twin ON PURPOSE: the two are one event
  // with two outcomes, and an owner who muted one must not be told only the
  // bad half. Without a mapping here it would push UNGATED — the map is total
  // over the push-capable types by construction, so omitting an arm is a
  // silent opt-out of the owner's own switch, not a neutral default.
  | 'payment-succeeded'
  | 'payment-due'
  | 'credits-expiring'
  | 'spay-neuter-reminder'
  | 'invoice-overdue'
  | 'card-expiring'
  // 9.0.0 (plan unit P49; design request-services-v1 §5.2): staff approved a Board & Train
  // and it waits on the family's yes. Only she can act on it, so it is urgent.
  | 'request-approved'
  // 9.3.0-pre.3 (her #103; designs/approval-system-103.md R4.3): the school declined a request
  // or took an answer back, and nobody answered one in time. An unmapped type would push past
  // her own switch.
  | 'request-declined'
  | 'request-expired'
  // Item 115 (design o-announce-fixes §4.4): a staff announcement, one row per family. Its
  // category is `announcements`, except an Urgent post's (trigger `announcement-urgent`),
  // which reads `urgent-updates`: see `categoryOf`.
  | 'announcement';

/**
 * The trigger an Urgent announcement's row carries (`lib/announcementPush.ts` writes it): the
 * one trigger that moves its type to another category.
 */
export const URGENT_ANNOUNCEMENT_TRIGGER = 'announcement-urgent';

const PUSH_TYPE_CATEGORY: Record<PushCapableType, PushCategoryKey> = {
  'booking-confirmed': 'booking-confirmations',
  'booking-reminder': 'booking-reminders',
  'boarding-profile-check': 'booking-reminders',
  'payment-failed': 'urgent-updates',
  'payment-succeeded': 'urgent-updates',
  // R3: the cash/check "bring payment at drop-off" reminder is action-required.
  'payment-due': 'urgent-updates',
  'credits-expiring': 'urgent-updates',
  'spay-neuter-reminder': 'urgent-updates',
  // Allison 2026-07-29: both mean money is about to stop moving and only the
  // owner can fix it — the definition of urgent-updates. Nothing enqueues
  // `invoice-overdue` since its scan left at M4.04; a row already queued still
  // delivers under this category.
  'invoice-overdue': 'urgent-updates',
  'card-expiring': 'urgent-updates',
  'request-approved': 'urgent-updates',
  'request-declined': 'urgent-updates',
  'request-expired': 'booking-confirmations',
  announcement: 'announcements',
};

const PUSH_CAPABLE_TYPES: ReadonlySet<string> = new Set(Object.keys(PUSH_TYPE_CATEGORY));

function isPushCapable(type: NotificationType): type is PushCapableType {
  return PUSH_CAPABLE_TYPES.has(type);
}

/**
 * The two owner columns the skip decision reads. `pushNotificationCategories` is
 * a jsonb column, so it arrives as `unknown` and is narrowed at the point of use.
 */
export interface OwnerPushPrefs {
  pushNotificationsEnabled: boolean;
  pushNotificationCategories: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True only when the owner has explicitly muted `category` (value `=== false`).
 * A missing key, a non-boolean, or `true` all fall through to "send" — the jsonb
 * is untyped at the DB seam, so we narrow rather than trust its shape.
 */
function categoryMuted(categories: unknown, category: PushCategoryKey): boolean {
  return isRecord(categories) && categories[category] === false;
}

/**
 * The category one delivery belongs to: its type's, except an Urgent announcement
 * (`announcement-urgent`), which an owner mutes with *Urgent updates*, not *Announcements*
 * (item 115, §4.4): a closure reaches the family that muted the school's news.
 */
function categoryOf(type: PushCapableType, trigger: string | undefined): PushCategoryKey {
  if (type === 'announcement' && trigger === URGENT_ANNOUNCEMENT_TRIGGER) return 'urgent-updates';
  return PUSH_TYPE_CATEGORY[type];
}

/**
 * Should the scheduler SKIP the push for this delivery? Pure — no DB, no clock.
 * The feed INSERT has already happened by the time this is consulted. `trigger`
 * is the queued row's (`deliverOne` passes it); only an announcement reads it.
 */
export function shouldSkipPush(
  type: NotificationType,
  prefs: OwnerPushPrefs,
  trigger?: string,
): boolean {
  if (prefs.pushNotificationsEnabled === false) return true;
  if (!isPushCapable(type)) return false;
  return categoryMuted(prefs.pushNotificationCategories, categoryOf(type, trigger));
}
