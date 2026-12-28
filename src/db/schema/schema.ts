import { pgTable, text, doublePrecision, boolean, timestamp, uniqueIndex, foreignKey, unique, uuid, jsonb, index, check, date, integer, smallint, bigint, primaryKey, pgView, pgEnum, numeric, time } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import type { NotificationDeepLinkKind } from "../../lib/notificationWire.js"
import type { AnnouncementSubtype, ClassTutorialWire, CreditTier, StaffSeenScreen } from "../../contracts/wire.js"

export const announcementCategory = pgEnum("announcement_category", ['urgent', 'team', 'class', 'event', 'promo', 'report'])
export const bookingMode = pgEnum("booking_mode", ['school', 'daycare'])
export const bookingStatus = pgEnum("booking_status", ['upcoming', 'past', 'cancelled', 'payment-pending'])
export const classAttendanceMark = pgEnum("class_attendance_mark", ['present', 'absent'])
export const chargePurpose = pgEnum("charge_purpose", ['package', 'board-train', 'group-class'])
export const chargeStatus = pgEnum("charge_status", ['requires_payment', 'succeeded', 'failed', 'refunded'])
// M5.01 (DAY-U29, DAY-U33): the six kinds of the check-in log.
export const checkinEventKind = pgEnum("checkin_event_kind", ['check-in', 'check-out', 'undo', 'turn-away', 'sent-home', 'no-show'])
export const evaluationStatus = pgEnum("evaluation_status", ['not-evaluated', 'pending', 'passed', 'failed'])
export const groupClassKey = pgEnum("group_class_key", ['puppy', 'manners-1', 'manners-2', 'public-pups'])
export const invoiceStatus = pgEnum("invoice_status", ['open', 'paid', 'void'])
export const ledgerReason = pgEnum("ledger_reason", ['purchase', 'booking-debit', 'cancel-refund', 'adjustment', 'settlement-return'])
// Locations are a table since the Δ 2026-06-08 (was the `location_key`/`app_location`
// enums). `slug` is the natural key + the wire value; `LOCATION_SLUGS` is the TS
// tuple for z.enum validation (replaces the old LOCATION_SLUGS).
export const LOCATION_SLUGS = ['fayetteville', 'bentonville'] as const;
export type LocationKey = (typeof LOCATION_SLUGS)[number];
export const mediaDerivativeJobStatus = pgEnum("media_derivative_job_status", ['pending', 'processing', 'done', 'failed'])
export const mediaKind = pgEnum("media_kind", ['image', 'video'])
export const mediaPurpose = pgEnum("media_purpose", ['dog-profile', 'owner-avatar', 'report-photo', 'report-video', 'message-attachment', 'class-week', 'announcement-image'])
export const notificationType = pgEnum("notification_type", ['booking-confirmed', 'report-published', 'booking-cancelled', 'announcement', 'message-received', 'booking-reminder', 'boarding-profile-check', 'credits-expiring', 'payment-failed', 'payment-succeeded', 'spay-neuter-reminder', 'payment-due', 'invoice-overdue', 'card-expiring', 'waitlist-spot-open', 'request-approved', 'request-declined', 'request-expired', 'class-meeting-moved'])
export const rateUnit = pgEnum("rate_unit", ['per-day', 'per-night', 'per-session', 'per-week', 'flat'])
export const recordSource = pgEnum("record_source", ['app', 'gingr', 'seed'])
export const refundStatus = pgEnum("refund_status", ['pending', 'succeeded', 'failed', 'unroutable', 'resolved-external'])
export const reportProgram = pgEnum("report_program", ['foundation', 'advanced', 'loose-leash', 'house-manners', 'cgc', 'private-lesson', 'boarding-session', 'group-class-session', 'board-train-session'])
export const requestStatus = pgEnum("request_status", ['submitted', 'approved', 'approved-awaiting-payment', 'converted', 'cancelled'])
export const scheduledStatus = pgEnum("scheduled_status", ['pending', 'sent', 'cancelled'])
export const senderKind = pgEnum("sender_kind", ['owner', 'staff'])
export const serviceCategory = pgEnum("service_category", ['day-school', 'day-care', 'group-class', 'private-lesson', 'board-and-train', 'boarding', 'evaluation'])
// Δ 2026-07-14: where a PRIVATE LESSON happens — owner-picked at request time,
// copied onto the booking at approve. NULL on every other category.
export const lessonSetting = pgEnum("lesson_setting", ['home', 'public'])
// M1.19 (STAFF-U02): rebuilt from ['owner-shanthi', 'trainer', 'office'].
export const staffRole = pgEnum("staff_role", ['owner', 'manager', 'trainer'])
export const threadCategory = pgEnum("thread_category", ['sessions', 'billing', 'enrollment', 'other'])


export const locations = pgTable("locations", {
	slug: text().primaryKey().notNull(),
	displayName: text("display_name").notNull(),
	address: text(),
	latitude: doublePrecision(),
	longitude: doublePrecision(),
	timezone: text().default('America/Chicago').notNull(),
	active: boolean().default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const owners = pgTable("owners", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	supabaseUid: uuid("supabase_uid").notNull(),
	name: text(),
	email: text().notNull(),
	phone: text(),
	location: text().$type<LocationKey>(),
	avatarImagePath: text("avatar_image_path"),
	emergencyName: text("emergency_name"),
	emergencyRelationship: text("emergency_relationship"),
	emergencyPhone: text("emergency_phone"),
	addressLine1: text("address_line1"),
	addressLine2: text("address_line2"),
	addressCity: text("address_city"),
	addressState: text("address_state"),
	addressZip: text("address_zip"),
	pushNotificationsEnabled: boolean("push_notifications_enabled").default(true).notNull(),
	pushNotificationCategories: jsonb("push_notification_categories").default({}).notNull(),
	emailNotificationsEnabled: boolean("email_notifications_enabled").default(true).notNull(),
	emailNotificationCategories: jsonb("email_notification_categories").default({}).notNull(),
	showDogsOnWelcome: boolean("show_dogs_on_welcome").default(true).notNull(),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		sourceRefUidx: uniqueIndex("owners_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("text_ops"), table.externalRef.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		ownersLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "owners_location_fkey"
		}),
		ownersSupabaseUidKey: unique("owners_supabase_uid_key").on(table.supabaseUid),
	}
});

export const staff = pgTable("staff", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	// NULL only on the system row (M5.26; the CHECK below).
	supabaseUid: uuid("supabase_uid"),
	name: text().notNull(),
	role: staffRole().notNull(),
	imagePath: text("image_path"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M1.20 (STAFF-U03): a non-empty set of locations.slug (no FK on an array).
	homeLocations: text("home_locations").array().$type<LocationKey[]>().notNull(),
	// M5.21 (P49): her flat lesson price (NULL = no lessons) and Board & Train eligibility,
	// written by `npm run staff:provision`'s roster alone.
	lessonPriceCents: integer("lesson_price_cents"),
	boardTrainEligible: boolean("board_train_eligible").default(false).notNull(),
	// M5.26 (P45, MSG-U03): the school's own row, *NWA School for Dogs*. Never a principal:
	// `livePrincipal(staff)` (staffRepository) is the default staff read.
	isSystemAccount: boolean("is_system_account").default(false).notNull(),
}, (table) => {
	return {
		staffSupabaseUidKey: unique("staff_supabase_uid_key").on(table.supabaseUid),
		staffHomeLocationsCheck: check("staff_home_locations_check", sql`cardinality(home_locations) > 0`),
		staffLessonPriceCentsCheck: check("staff_lesson_price_cents_check", sql`lesson_price_cents > 0`),
		staffSystemAccountUidCheck: check("staff_system_account_uid_check", sql`is_system_account = (supabase_uid IS NULL)`),
		staffOneSystemAccountUidx: uniqueIndex("staff_one_system_account_uidx").using("btree", sql`(true)`).where(sql`(is_system_account AND (expired_at IS NULL))`),
	}
});

export const dogs = pgTable("dogs", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id"),
	staffOwnerId: uuid("staff_owner_id"),
	name: text().notNull(),
	breed: text().notNull(),
	birthdate: date(),
	ageMonthsOverride: integer("age_months_override"),
	profileImagePath: text("profile_image_path"),
	specialNotes: text("special_notes").default('').notNull(),
	evaluationStatus: evaluationStatus("evaluation_status").default('not-evaluated').notNull(),
	evaluationDate: timestamp("evaluation_date", { withTimezone: true, mode: 'string' }),
	boardingEnabled: boolean("boarding_enabled").default(false).notNull(),
	// Shanthi 2026-07-14: profile question. NULL = unanswered. No booking path
	// reads it until the refusal lands (S11, LG2b).
	spayedNeutered: boolean("spayed_neutered"),
	spayNeuterPlannedOn: date("spay_neuter_planned_on"),
	fieldOverrides: jsonb("field_overrides").default({}).notNull(),
	primaryVetId: uuid("primary_vet_id"),
	capacityExempt: boolean("capacity_exempt").generatedAlwaysAs(sql`(staff_owner_id IS NOT NULL)`),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M2.16: nothing stamps it until P20's check-in; omitted on DogWire while NULL.
	lastSeenOn: date("last_seen_on"),
	// M4.11: stored, set when the fifth level is recorded, and never cleared.
	isAlumni: boolean("is_alumni").default(false).notNull(),
}, (table) => {
	return {
		ownerIdx: index("dogs_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		primaryVetIdx: index("dogs_primary_vet_idx").using("btree", table.primaryVetId.asc().nullsLast().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("dogs_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("text_ops"), table.externalRef.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		staffOwnerIdx: index("dogs_staff_owner_idx").using("btree", table.staffOwnerId.asc().nullsLast().op("uuid_ops")),
		dogsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "dogs_owner_id_fkey"
		}).onDelete("restrict"),
		dogsStaffOwnerIdFkey: foreignKey({
			columns: [table.staffOwnerId],
			foreignColumns: [staff.id],
			name: "dogs_staff_owner_id_fkey"
		}).onDelete("restrict"),
		dogsPrimaryVetFk: foreignKey({
			columns: [table.primaryVetId],
			foreignColumns: [vets.id],
			name: "dogs_primary_vet_fk"
		}).onDelete("set null"),
		dogsCheck: check("dogs_check", sql`(birthdate IS NOT NULL) OR (age_months_override IS NOT NULL)`),
		dogsCheck1: check("dogs_check1", sql`(owner_id IS NOT NULL) <> (staff_owner_id IS NOT NULL)`),
	}
});

export const vets = pgTable("vets", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	phone: text(),
	email: text(),
	address: text(),
	notes: text(),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		sourceRefUidx: uniqueIndex("vets_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("text_ops"), table.externalRef.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
	}
});

export const dogVaccines = pgTable("dog_vaccines", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id").notNull(),
	name: text().notNull(),
	requirementKey: text("requirement_key"),
	expiresAt: date("expires_at").notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		dogIdx: index("dog_vaccines_dog_idx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops")),
		reqIdx: index("dog_vaccines_req_idx").using("btree", table.dogId.asc().nullsLast().op("text_ops"), table.requirementKey.asc().nullsLast().op("text_ops")).where(sql`((requirement_key IS NOT NULL) AND (expired_at IS NULL))`),
		dogVaccinesDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "dog_vaccines_dog_id_fkey"
		}).onDelete("cascade"),
		dogVaccinesRequirementKeyFkey: foreignKey({
			columns: [table.requirementKey],
			foreignColumns: [requiredVaccines.key],
			name: "dog_vaccines_requirement_key_fkey"
		}),
	}
});

export const requiredVaccines = pgTable("required_vaccines", {
	key: text().primaryKey().notNull(),
	label: text().notNull(),
	gatesCategories: serviceCategory("gates_categories").array().notNull(),
	// Shanthi 2026-07-14: group-class bookings whose cohort's class_key is
	// listed here skip this vaccine (puppy classes don't require rabies).
	exemptClassKeys: groupClassKey("exempt_class_keys").array().default([]).notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
});

export const dogMedications = pgTable("dog_medications", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id").notNull(),
	name: text().notNull(),
	dose: text().notNull(),
	frequency: text().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		dogIdx: index("dog_medications_dog_idx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops")),
		dogMedicationsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "dog_medications_dog_id_fkey"
		}).onDelete("cascade"),
	}
});

export const dogFeeding = pgTable("dog_feeding", {
	dogId: uuid("dog_id").primaryKey().notNull(),
	brand: text().notNull(),
	amount: text().notNull(),
	frequency: text().notNull(),
	notes: text(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		dogFeedingDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "dog_feeding_dog_id_fkey"
		}).onDelete("cascade"),
	}
});

export const dogCompletedClasses = pgTable("dog_completed_classes", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id").notNull(),
	classKey: groupClassKey("class_key").notNull(),
	completedAt: timestamp("completed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		uidx: uniqueIndex("dog_completed_classes_uidx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops"), table.classKey.asc().nullsLast().op("uuid_ops")).where(sql`(expired_at IS NULL)`),
		dogCompletedClassesDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "dog_completed_classes_dog_id_fkey"
		}).onDelete("cascade"),
	}
});

// §J.3 (2026-07-09): the "5 day-school courses" a dog completed — the 5
// curriculum report_program values. Staff-authored; alumni = all 5 live rows.
export const dogCompletedPrograms = pgTable("dog_completed_programs", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id").notNull(),
	program: reportProgram().notNull(),
	completedAt: timestamp("completed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	completedByStaffId: uuid("completed_by_staff_id"),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		uidx: uniqueIndex("dog_completed_programs_uidx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops"), table.program.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		dogCompletedProgramsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "dog_completed_programs_dog_id_fkey"
		}).onDelete("cascade"),
		dogCompletedProgramsStaffFkey: foreignKey({
			columns: [table.completedByStaffId],
			foreignColumns: [staff.id],
			name: "dog_completed_programs_completed_by_staff_id_fkey"
		}).onDelete("restrict"),
		dogCompletedProgramsProgramCheck: check("dog_completed_programs_program_check", sql`program IN ('foundation', 'advanced', 'loose-leash', 'house-manners', 'cgc')`),
	}
});

export const groupClasses = pgTable("group_classes", {
	key: groupClassKey().primaryKey().notNull(),
	name: text().notNull(),
	weeks: integer().notNull(),
	pricePerDogCents: integer("price_per_dog_cents").notNull(),
	capacity: integer().notNull(),
	ageRange: text("age_range"),
	description: text().notNull(),
	enrollmentType: text("enrollment_type").notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		groupClassesWeeksCheck: check("group_classes_weeks_check", sql`weeks > 0`),
		groupClassesPricePerDogCentsCheck: check("group_classes_price_per_dog_cents_check", sql`price_per_dog_cents >= 0`),
		groupClassesCapacityCheck: check("group_classes_capacity_check", sql`capacity > 0`),
		groupClassesEnrollmentTypeCheck: check("group_classes_enrollment_type_check", sql`enrollment_type = ANY (ARRAY['open'::text, 'cohort'::text])`),
	}
});

export const classPrereqOptions = pgTable("class_prereq_options", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	classKey: groupClassKey("class_key").notNull(),
	prereqClassKey: groupClassKey("prereq_class_key").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		classIdx: index("class_prereq_options_class_idx").using("btree", table.classKey.asc().nullsLast().op("enum_ops")),
		uidx: uniqueIndex("class_prereq_options_uidx").using("btree", table.classKey.asc().nullsLast().op("enum_ops"), table.prereqClassKey.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		classPrereqOptionsClassKeyFkey: foreignKey({
			columns: [table.classKey],
			foreignColumns: [groupClasses.key],
			name: "class_prereq_options_class_key_fkey"
		}).onDelete("cascade"),
		classPrereqOptionsPrereqClassKeyFkey: foreignKey({
			columns: [table.prereqClassKey],
			foreignColumns: [groupClasses.key],
			name: "class_prereq_options_prereq_class_key_fkey"
		}),
	}
});

export const classResources = pgTable("class_resources", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	classKey: groupClassKey("class_key").notNull(),
	title: text().notNull(),
	subtitle: text(),
	deepLinkPath: text("deep_link_path").notNull(),
	position: smallint().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		classIdx: index("class_resources_class_idx").using("btree", table.classKey.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		uidx: uniqueIndex("class_resources_uidx").using("btree", table.classKey.asc().nullsLast().op("text_ops"), table.deepLinkPath.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		classResourcesClassKeyFkey: foreignKey({
			columns: [table.classKey],
			foreignColumns: [groupClasses.key],
			name: "class_resources_class_key_fkey"
		}).onDelete("cascade"),
	}
});

export const cohorts = pgTable("cohorts", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	classKey: groupClassKey("class_key").notNull(),
	location: text().$type<LocationKey>().notNull(),
	startDate: timestamp("start_date", { withTimezone: true, mode: 'string' }).notNull(),
	endDate: timestamp("end_date", { withTimezone: true, mode: 'string' }),
	weeklyTime: text("weekly_time").notNull(),
	weeks: integer().notNull(),
	capacity: integer().notNull(),
	filled: integer().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		classIdx: index("cohorts_class_idx").using("btree", table.classKey.asc().nullsLast().op("enum_ops")),
		cohortsClassKeyFkey: foreignKey({
			columns: [table.classKey],
			foreignColumns: [groupClasses.key],
			name: "cohorts_class_key_fkey"
		}),
		cohortsLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "cohorts_location_fkey"
		}),
		cohortsWeeksCheck: check("cohorts_weeks_check", sql`weeks > 0`),
		cohortsCapacityCheck: check("cohorts_capacity_check", sql`capacity > 0`),
		cohortsFilledCheck: check("cohorts_filled_check", sql`filled >= 0`),
		cohortsCheck: check("cohorts_check", sql`filled <= capacity`),
	}
});

// M5.39 (her #110): one weekly meeting of a run, and what staff posted for it.
export const classMeetings = pgTable("class_meetings", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	cohortId: uuid("cohort_id").notNull(),
	location: text().$type<LocationKey>().notNull(),
	startsAt: timestamp("starts_at", { withTimezone: true, mode: 'string' }).notNull(),
	durationMinutes: integer("duration_minutes").notNull(),
	placeLabel: text("place_label"),
	placeAddress: text("place_address"),
	learned: text().default('').notNull(),
	homework: text().default('').notNull(),
	tutorials: jsonb().$type<ClassTutorialWire[]>().default([]).notNull(),
	revision: integer().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		cohortStartsUidx: uniqueIndex("class_meetings_cohort_starts_uidx").using("btree", table.cohortId.asc().nullsLast().op("uuid_ops"), table.startsAt.asc().nullsLast().op("timestamptz_ops")).where(sql`(expired_at IS NULL)`),
		classMeetingsCohortIdFkey: foreignKey({
			columns: [table.cohortId],
			foreignColumns: [cohorts.id],
			name: "class_meetings_cohort_id_fkey"
		}),
		classMeetingsLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "class_meetings_location_fkey"
		}),
		classMeetingsDurationMinutesCheck: check("class_meetings_duration_minutes_check", sql`duration_minutes > 0`),
	}
});

export const reports = pgTable("reports", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id").notNull(),
	date: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
	trainerStaffId: uuid("trainer_staff_id"),
	category: serviceCategory().notNull(),
	program: reportProgram().notNull(),
	excerpt: text().notNull(),
	fullText: text("full_text").notNull(),
	visitCount: integer("visit_count"),
	verdictHeadline: text("verdict_headline"),
	results: jsonb(),
	content: jsonb(),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		dogDateIdx: index("reports_dog_date_idx").using("btree", table.dogId.asc().nullsLast().op("timestamptz_ops"), table.date.desc().nullsFirst().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("reports_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("text_ops"), table.externalRef.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		reportsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "reports_dog_id_fkey"
		}).onDelete("cascade"),
		reportsTrainerStaffIdFkey: foreignKey({
			columns: [table.trainerStaffId],
			foreignColumns: [staff.id],
			name: "reports_trainer_staff_id_fkey"
		}),
		reportsCheck: check("reports_check", sql`((program = ANY (ARRAY['private-lesson'::report_program, 'boarding-session'::report_program, 'board-train-session'::report_program, 'group-class-session'::report_program])) AND (content IS NOT NULL)) OR (program = ANY (ARRAY['foundation'::report_program, 'advanced'::report_program, 'loose-leash'::report_program, 'house-manners'::report_program, 'cgc'::report_program]))`),
	}
});

export const mediaAssets = pgTable("media_assets", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id"),
	dogId: uuid("dog_id"),
	reportId: uuid("report_id"),
	kind: mediaKind().notNull(),
	purpose: mediaPurpose().notNull(),
	objectKey: text("object_key").notNull(),
	contentType: text("content_type").notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	bytes: bigint({ mode: "number" }).notNull(),
	width: integer(),
	height: integer(),
	durationMs: integer("duration_ms"),
	blurhash: text(),
	derivatives: jsonb().default([]).notNull(),
	createdBy: senderKind("created_by").notNull(),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	classMeetingId: uuid("class_meeting_id"),
}, (table) => {
	return {
		classMeetingIdx: index("media_assets_class_meeting_idx").using("btree", table.classMeetingId.asc().nullsLast().op("uuid_ops")).where(sql`(class_meeting_id IS NOT NULL)`),
		dogIdx: index("media_assets_dog_idx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops")),
		ownerIdx: index("media_assets_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		reportIdx: index("media_assets_report_idx").using("btree", table.reportId.asc().nullsLast().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("media_assets_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("enum_ops"), table.externalRef.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		mediaAssetsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "media_assets_owner_id_fkey"
		}).onDelete("cascade"),
		mediaAssetsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "media_assets_dog_id_fkey"
		}).onDelete("cascade"),
		mediaAssetsReportIdFkey: foreignKey({
			columns: [table.reportId],
			foreignColumns: [reports.id],
			name: "media_assets_report_id_fkey"
		}).onDelete("cascade"),
		mediaAssetsClassMeetingIdFkey: foreignKey({
			columns: [table.classMeetingId],
			foreignColumns: [classMeetings.id],
			name: "media_assets_class_meeting_id_fkey"
		}).onDelete("cascade"),
		// M5.51 (O-ANNOUNCE-FIXES S3, DECISIONS 1518 (2)): the shared list holds both no-owner purposes.
		mediaAssetsOwnerPurposeCheck: check("media_assets_owner_purpose_check", sql`(owner_id IS NULL) = (purpose = ANY (ARRAY['class-week'::media_purpose, 'announcement-image'::media_purpose]))`),
		mediaAssetsClassWeekCheck: check("media_assets_class_week_check", sql`((class_meeting_id IS NOT NULL) = (purpose = 'class-week'::media_purpose)) AND ((purpose <> 'class-week'::media_purpose) OR ((created_by = 'staff'::sender_kind) AND (dog_id IS NULL) AND (report_id IS NULL)))`),
		mediaAssetsAnnouncementImageCheck: check("media_assets_announcement_image_check", sql`(purpose <> 'announcement-image'::media_purpose) OR ((created_by = 'staff'::sender_kind) AND (kind = 'image'::media_kind) AND (dog_id IS NULL) AND (report_id IS NULL) AND (class_meeting_id IS NULL))`),
	}
});

export const mediaDerivativeJobs = pgTable("media_derivative_jobs", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	mediaAssetId: uuid("media_asset_id").notNull(),
	status: mediaDerivativeJobStatus().default('pending').notNull(),
	attempts: integer().default(0).notNull(),
	lastError: text("last_error"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		pendingIdx: index("media_derivative_jobs_pending_idx").using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops")).where(sql`(status = 'pending'::media_derivative_job_status)`),
		mediaDerivativeJobsMediaAssetIdFkey: foreignKey({
			columns: [table.mediaAssetId],
			foreignColumns: [mediaAssets.id],
			name: "media_derivative_jobs_media_asset_id_fkey"
		}).onDelete("cascade"),
		mediaDerivativeJobsMediaAssetIdKey: unique("media_derivative_jobs_media_asset_id_key").on(table.mediaAssetId),
	}
});

export const orders = pgTable("orders", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	invoiceId: uuid("invoice_id"),
}, (table) => {
	return {
		ownerIdx: index("orders_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		invoiceIdx: index("orders_invoice_idx").using("btree", table.invoiceId.asc().nullsLast().op("uuid_ops")).where(sql`(invoice_id IS NOT NULL)`),
		ordersOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "orders_owner_id_fkey"
		}).onDelete("restrict"),
		// `orders_invoice_id_fkey` is in schema.sql and not here: `invoices.order_id`
		// references this table, and declaring both is a circular type. Drizzle is
		// query-only in this repo, so the metadata has no reader.
	}
});

export const bookings = pgTable("bookings", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	leadDogId: uuid("lead_dog_id").notNull(),
	category: serviceCategory().notNull(),
	status: bookingStatus().default('upcoming').notNull(),
	scheduledAt: timestamp("scheduled_at", { withTimezone: true, mode: 'string' }).notNull(),
	durationMinutes: integer("duration_minutes"),
	trainerStaffId: uuid("trainer_staff_id"),
	notes: text(),
	lessonSetting: lessonSetting("lesson_setting"),
	// #45 (9.3.0-pre.2, M5.36): where a private lesson happens. NULL elsewhere; never erased.
	lessonAddressLine1: text("lesson_address_line1"),
	lessonAddressLine2: text("lesson_address_line2"),
	lessonAddressCity: text("lesson_address_city"),
	lessonAddressState: text("lesson_address_state"),
	lessonAddressZip: text("lesson_address_zip"),
	cohortId: uuid("cohort_id"),
	reportId: uuid("report_id"),
	sessionReportId: uuid("session_report_id"),
	confirmedAt: timestamp("confirmed_at", { withTimezone: true, mode: 'string' }),
	dropoffAt: timestamp("dropoff_at", { withTimezone: true, mode: 'string' }),
	pickupAt: timestamp("pickup_at", { withTimezone: true, mode: 'string' }),
	location: text().$type<LocationKey>(),
	cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: 'string' }),
	cancellationReason: text("cancellation_reason"),
	cancelDeadlineAt: timestamp("cancel_deadline_at", { withTimezone: true, mode: 'string' }),
	cancelForfeited: boolean("cancel_forfeited").default(false).notNull(),
	cancelledBy: text("cancelled_by").$type<'owner' | 'staff' | 'moved'>(),
	cancelReason: text("cancel_reason"),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	orderId: uuid("order_id"),
	// M5.21 (P49): a lesson's or a Board & Train's price, fixed at booking. Nothing charged.
	quotedPriceCents: integer("quoted_price_cents"),
	// M5.40 (O-STAFF-BOOK, items 85 and 60): the staffer who booked a day session for the family
	// (carried forward by a staff change), whether an owner or manager booked it over its date's
	// cap, and who did (AM6). NULL, false and NULL on her own bookings.
	bookedByStaffId: uuid("booked_by_staff_id"),
	overCapacity: boolean("over_capacity").default(false).notNull(),
	overCapacityByStaffId: uuid("over_capacity_by_staff_id"),
	classAttendance: classAttendanceMark("class_attendance"),
	// M5.48 (item 103, Slice 2): the lesson an accepted move booked in this one's place; set exactly
	// when `cancelled_by` is 'moved'.
	movedToBookingId: uuid("moved_to_booking_id"),
	// M5.53 (O-PORTAL-BADGES): the staffer whose act inserted this row; NULL on a family's act.
	madeByStaffId: uuid("made_by_staff_id"),
}, (table) => {
	return {
		createdAtIdx: index("bookings_created_at_idx").using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops")),
		cohortIdx: index("bookings_cohort_idx").using("btree", table.cohortId.asc().nullsLast().op("uuid_ops")),
		dropoffIdx: index("bookings_dropoff_idx").using("btree", table.dropoffAt.asc().nullsLast().op("timestamptz_ops")).where(sql`(dropoff_at IS NOT NULL)`),
		orderIdx: index("bookings_order_idx").using("btree", table.orderId.asc().nullsLast().op("uuid_ops")).where(sql`(order_id IS NOT NULL)`),
		leadDogIdx: index("bookings_lead_dog_idx").using("btree", table.leadDogId.asc().nullsLast().op("uuid_ops"), table.scheduledAt.asc().nullsLast().op("uuid_ops")),
		locationTimeIdx: index("bookings_location_time_idx").using("btree", table.location.asc().nullsLast().op("text_ops"), table.scheduledAt.asc().nullsLast().op("text_ops")),
		ownerIdx: index("bookings_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("bookings_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("enum_ops"), table.externalRef.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		statusTimeIdx: index("bookings_status_time_idx").using("btree", table.status.asc().nullsLast().op("enum_ops"), table.scheduledAt.asc().nullsLast().op("timestamptz_ops")),
		bookingsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "bookings_owner_id_fkey"
		}).onDelete("restrict"),
		bookingsOrderIdFkey: foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "bookings_order_id_fkey"
		}),
		bookingsLeadDogIdFkey: foreignKey({
			columns: [table.leadDogId],
			foreignColumns: [dogs.id],
			name: "bookings_lead_dog_id_fkey"
		}),
		bookingsTrainerStaffIdFkey: foreignKey({
			columns: [table.trainerStaffId],
			foreignColumns: [staff.id],
			name: "bookings_trainer_staff_id_fkey"
		}),
		bookingsCohortIdFkey: foreignKey({
			columns: [table.cohortId],
			foreignColumns: [cohorts.id],
			name: "bookings_cohort_id_fkey"
		}),
		bookingsReportIdFkey: foreignKey({
			columns: [table.reportId],
			foreignColumns: [reports.id],
			name: "bookings_report_id_fkey"
		}),
		bookingsSessionReportIdFkey: foreignKey({
			columns: [table.sessionReportId],
			foreignColumns: [reports.id],
			name: "bookings_session_report_id_fkey"
		}),
		bookingsLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "bookings_location_fkey"
		}),
		bookingsBookedByStaffIdFkey: foreignKey({
			columns: [table.bookedByStaffId],
			foreignColumns: [staff.id],
			name: "bookings_booked_by_staff_id_fkey"
		}).onDelete("set null"),
		bookingsOverCapacityByStaffIdFkey: foreignKey({
			columns: [table.overCapacityByStaffId],
			foreignColumns: [staff.id],
			name: "bookings_over_capacity_by_staff_id_fkey"
		}).onDelete("set null"),
		bookingsCheck: check("bookings_check", sql`(category = 'group-class'::service_category) = (cohort_id IS NOT NULL)`),
		bookingsCheck1: check("bookings_check1", sql`(dropoff_at IS NULL) OR (category = ANY (ARRAY['boarding'::service_category, 'board-and-train'::service_category]))`),
		bookingsQuotedPriceCentsCheck: check("bookings_quoted_price_cents_check", sql`quoted_price_cents > 0`),
		bookingsLessonAddressWholeCheck: check("bookings_lesson_address_whole_check", sql`(lesson_address_line1 IS NOT NULL) OR ((lesson_address_line2 IS NULL) AND (lesson_address_city IS NULL) AND (lesson_address_state IS NULL) AND (lesson_address_zip IS NULL))`),
		bookingsLessonAddressLessonCheck: check("bookings_lesson_address_lesson_check", sql`(lesson_address_line1 IS NULL) OR ((category = 'private-lesson'::service_category) AND (lesson_setting IS NOT NULL))`),
		bookingsOverCapacityByCheck: check("bookings_over_capacity_by_check", sql`(over_capacity_by_staff_id IS NULL) OR over_capacity`),
		bookingsClassAttendanceCheck: check("bookings_class_attendance_check", sql`(category = 'group-class'::service_category) OR (class_attendance IS NULL)`),
		// M5.48 (item 103, Slice 2): 'moved' joins the cancel's who, and names where it moved to.
		bookingsCancelledByCheck: check("bookings_cancelled_by_check", sql`cancelled_by = ANY (ARRAY['owner'::text, 'staff'::text, 'moved'::text])`),
		bookingsMovedToCheck: check("bookings_moved_to_check", sql`(NOT (cancelled_by IS DISTINCT FROM 'moved'::text)) = (moved_to_booking_id IS NOT NULL)`),
		bookingsMovedToBookingIdFkey: foreignKey({
			columns: [table.movedToBookingId],
			foreignColumns: [table.id],
			name: "bookings_moved_to_booking_id_fkey"
		}),
		bookingsMadeByStaffIdFkey: foreignKey({
			columns: [table.madeByStaffId],
			foreignColumns: [staff.id],
			name: "bookings_made_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const pendingRequests = pgTable("pending_requests", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	leadDogId: uuid("lead_dog_id").notNull(),
	category: serviceCategory().notNull(),
	status: requestStatus().default('submitted').notNull(),
	submittedAt: timestamp("submitted_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	notesPerDog: text("notes_per_dog"),
	notesJoint: text("notes_joint"),
	staffPreference: text("staff_preference"),
	lessonSetting: lessonSetting("lesson_setting"),
	// #45 (9.3.0-pre.2, M5.36): where a private lesson happens. NULL elsewhere; never erased.
	lessonAddressLine1: text("lesson_address_line1"),
	lessonAddressLine2: text("lesson_address_line2"),
	lessonAddressCity: text("lesson_address_city"),
	lessonAddressState: text("lesson_address_state"),
	lessonAddressZip: text("lesson_address_zip"),
	descriptorKeys: text("descriptor_keys").array().default([]).notNull(),
	lengthWeeks: integer("length_weeks"),
	approvedAt: timestamp("approved_at", { withTimezone: true, mode: 'string' }),
	approvedByStaffId: uuid("approved_by_staff_id"),
	convertedBookingId: uuid("converted_booking_id"),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M5.21 (P49): what staff approved for a Board & Train, which the family says yes to.
	approvedTrainerStaffId: uuid("approved_trainer_staff_id"),
	approvedDropoffAt: timestamp("approved_dropoff_at", { withTimezone: true, mode: 'string' }),
	approvedPickupAt: timestamp("approved_pickup_at", { withTimezone: true, mode: 'string' }),
	approvedPriceCents: integer("approved_price_cents"),
	// M5.37 (her #55, #98, #103; wire 9.3.0-pre.3): the school's answer. `notice_seq` is server-only.
	counteredAt: timestamp("countered_at", { withTimezone: true, mode: 'string' }),
	approvedScheduledAt: timestamp("approved_scheduled_at", { withTimezone: true, mode: 'string' }),
	approvedDurationMinutes: integer("approved_duration_minutes"),
	approvedLocation: text("approved_location").$type<LocationKey>(),
	approvedLessonAddressLine1: text("approved_lesson_address_line1"),
	approvedLessonAddressLine2: text("approved_lesson_address_line2"),
	approvedLessonAddressCity: text("approved_lesson_address_city"),
	approvedLessonAddressState: text("approved_lesson_address_state"),
	approvedLessonAddressZip: text("approved_lesson_address_zip"),
	staffNote: text("staff_note"),
	closedBy: text("closed_by").$type<'school' | 'family' | 'clock'>(),
	noticeSeq: integer("notice_seq").default(0).notNull(),
	// M5.52 (O-REQ-EDIT-ORDER; wire 9.3.0-pre.17): the request's version, moved by the repository's writers.
	revision: integer("revision").default(0).notNull(),
	// M5.47 (item 103, Slice 2; wire 9.3.0-pre.15): the request clock and "move my lesson".
	// `waiting_since` is server-only.
	replyBy: timestamp("reply_by", { withTimezone: true, mode: 'string' }),
	waitingSince: timestamp("waiting_since", { withTimezone: true, mode: 'string' }),
	lapsedAt: timestamp("lapsed_at", { withTimezone: true, mode: 'string' }),
	reschedulesBookingId: uuid("reschedules_booking_id"),
	movePriceCents: integer("move_price_cents"),
}, (table) => {
	return {
		ownerIdx: index("pending_requests_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("pending_requests_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("enum_ops"), table.externalRef.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		statusIdx: index("pending_requests_status_idx").using("btree", table.status.asc().nullsLast().op("enum_ops")),
		pendingRequestsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "pending_requests_owner_id_fkey"
		}).onDelete("restrict"),
		pendingRequestsLeadDogIdFkey: foreignKey({
			columns: [table.leadDogId],
			foreignColumns: [dogs.id],
			name: "pending_requests_lead_dog_id_fkey"
		}),
		pendingRequestsApprovedByStaffIdFkey: foreignKey({
			columns: [table.approvedByStaffId],
			foreignColumns: [staff.id],
			name: "pending_requests_approved_by_staff_id_fkey"
		}),
		pendingRequestsConvertedBookingIdFkey: foreignKey({
			columns: [table.convertedBookingId],
			foreignColumns: [bookings.id],
			name: "pending_requests_converted_booking_id_fkey"
		}),
		pendingRequestsApprovedTrainerStaffIdFkey: foreignKey({
			columns: [table.approvedTrainerStaffId],
			foreignColumns: [staff.id],
			name: "pending_requests_approved_trainer_staff_id_fkey"
		}),
		pendingRequestsApprovedPriceCentsCheck: check("pending_requests_approved_price_cents_check", sql`approved_price_cents > 0`),
		pendingRequestsApprovedWindowCheck: check("pending_requests_approved_window_check", sql`approved_pickup_at > approved_dropoff_at`),
		pendingRequestsLessonAddressWholeCheck: check("pending_requests_lesson_address_whole_check", sql`(lesson_address_line1 IS NOT NULL) OR ((lesson_address_line2 IS NULL) AND (lesson_address_city IS NULL) AND (lesson_address_state IS NULL) AND (lesson_address_zip IS NULL))`),
		pendingRequestsLessonAddressLessonCheck: check("pending_requests_lesson_address_lesson_check", sql`(lesson_address_line1 IS NULL) OR ((category = 'private-lesson'::service_category) AND (lesson_setting IS NOT NULL))`),
		pendingRequestsApprovedWindowPairCheck: check("pending_requests_approved_window_pair_check", sql`(approved_dropoff_at IS NULL) = (approved_pickup_at IS NULL)`),
		pendingRequestsApprovedLocationFkey: foreignKey({
			columns: [table.approvedLocation],
			foreignColumns: [locations.slug],
			name: "pending_requests_approved_location_fkey"
		}),
		pendingRequestsApprovedDurationCheck: check("pending_requests_approved_duration_check", sql`(approved_duration_minutes >= 15) AND (approved_duration_minutes <= 240)`),
		pendingRequestsStaffNoteCheck: check("pending_requests_staff_note_check", sql`char_length(staff_note) <= 2000`),
		pendingRequestsClosedByCheck: check("pending_requests_closed_by_check", sql`closed_by = ANY (ARRAY['school'::text, 'family'::text, 'clock'::text])`),
		pendingRequestsClosedByStateCheck: check("pending_requests_closed_by_state_check", sql`(closed_by IS NULL) OR (status = 'cancelled'::request_status)`),
		pendingRequestsCounterStateCheck: check("pending_requests_counter_state_check", sql`(countered_at IS NULL) OR (status <> 'submitted'::request_status)`),
		pendingRequestsLessonTermsPairCheck: check("pending_requests_lesson_terms_pair_check", sql`(approved_scheduled_at IS NULL) = (approved_location IS NULL)`),
		pendingRequestsApprovedAddressWholeCheck: check("pending_requests_approved_address_whole_check", sql`((approved_lesson_address_line1 IS NOT NULL) AND (approved_scheduled_at IS NOT NULL)) OR ((approved_lesson_address_line1 IS NULL) AND (approved_lesson_address_line2 IS NULL) AND (approved_lesson_address_city IS NULL) AND (approved_lesson_address_state IS NULL) AND (approved_lesson_address_zip IS NULL))`),
		// M5.47 (item 103, Slice 2): one open move per lesson; the lapse tick's due read.
		oneOpenMoveUidx: uniqueIndex("pending_requests_one_open_move_uidx").using("btree", table.reschedulesBookingId.asc().nullsLast().op("uuid_ops")).where(sql`((reschedules_booking_id IS NOT NULL) AND (status = ANY (ARRAY['submitted'::request_status, 'approved-awaiting-payment'::request_status])) AND (expired_at IS NULL))`),
		replyByIdx: index("pending_requests_reply_by_idx").using("btree", table.replyBy.asc().nullsLast().op("timestamptz_ops")).where(sql`((reply_by IS NOT NULL) AND (status = ANY (ARRAY['submitted'::request_status, 'approved-awaiting-payment'::request_status])) AND (expired_at IS NULL))`),
		pendingRequestsReschedulesBookingIdFkey: foreignKey({
			columns: [table.reschedulesBookingId],
			foreignColumns: [bookings.id],
			name: "pending_requests_reschedules_booking_id_fkey"
		}),
		pendingRequestsMovePriceCentsCheck: check("pending_requests_move_price_cents_check", sql`move_price_cents > 0`),
		pendingRequestsLapsedCheck: check("pending_requests_lapsed_check", sql`(lapsed_at IS NULL) OR ((status = 'cancelled'::request_status) AND (closed_by = 'clock'::text))`),
		pendingRequestsMovePairCheck: check("pending_requests_move_pair_check", sql`(reschedules_booking_id IS NULL) = (move_price_cents IS NULL)`),
		pendingRequestsMoveLessonCheck: check("pending_requests_move_lesson_check", sql`(reschedules_booking_id IS NULL) OR ((category = 'private-lesson'::service_category) AND (staff_preference IS NOT NULL) AND (staff_preference <> 'any'::text))`),
	}
});

export const intakeFieldSettings = pgTable("intake_field_settings", {
	fieldKey: text("field_key").primaryKey().notNull(),
	collected: boolean().default(true).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		intakeFieldSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "intake_field_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

// M5.07 (CXL-U02's tables): seeded and stored only, except `per_dog_cancel_enabled`.
export const cancellationPolicySettings = pgTable("cancellation_policy_settings", {
	category: text().primaryKey().notNull(),
	windowState: text("window_state").notNull(),
	windowHours: integer("window_hours"),
	forfeitFraction: numeric("forfeit_fraction"),
	noShowForfeitFraction: numeric("no_show_forfeit_fraction"),
	flatFeeCents: integer("flat_fee_cents"),
	unpaidNoShowCloseAfterHours: integer("unpaid_no_show_close_after_hours").notNull(),
	noShowDeclareMode: text("no_show_declare_mode"),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		cancellationPolicySettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "cancellation_policy_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
		cancellationPolicySettingsWindowStateCheck: check("cancellation_policy_settings_window_state_check", sql`window_state = ANY (ARRAY['unset'::text, 'none'::text, 'hours'::text])`),
		cancellationPolicySettingsWindowHoursCheck: check("cancellation_policy_settings_window_hours_check", sql`window_hours > 0`),
		cancellationPolicySettingsForfeitFractionCheck: check("cancellation_policy_settings_forfeit_fraction_check", sql`(forfeit_fraction >= (0)::numeric) AND (forfeit_fraction <= (1)::numeric)`),
		cancellationPolicySettingsNoShowForfeitFractionCheck: check("cancellation_policy_settings_no_show_forfeit_fraction_check", sql`(no_show_forfeit_fraction >= (0)::numeric) AND (no_show_forfeit_fraction <= (1)::numeric)`),
		cancellationPolicySettingsFlatFeeCentsCheck: check("cancellation_policy_settings_flat_fee_cents_check", sql`flat_fee_cents >= 0`),
		cancellationPolicySettingsUnpaidNoShowCloseAfterHoursCheck: check("cancellation_policy_settings_unpaid_no_show_close_after_hours_check", sql`unpaid_no_show_close_after_hours > 0`),
		cancellationPolicySettingsNoShowDeclareModeCheck: check("cancellation_policy_settings_no_show_declare_mode_check", sql`no_show_declare_mode = ANY (ARRAY['staff_only'::text, 'auto_after_hours'::text])`),
	}
});

export const cancellationGlobalSettings = pgTable("cancellation_global_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	perDogCancelEnabled: boolean("per_dog_cancel_enabled").notNull(),
	staffEnteredClientCancelFollowsOwnerRulesEnabled: boolean("staff_entered_client_cancel_follows_owner_rules_enabled").notNull(),
	staffInitiatedCancelFullReturnEnabled: boolean("staff_initiated_cancel_full_return_enabled").notNull(),
	classMissedMeetingMoneyReturnMode: text("class_missed_meeting_money_return_mode"),
	startedRunCancelReturnMode: text("started_run_cancel_return_mode"),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		cancellationGlobalSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "cancellation_global_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
		cancellationGlobalSettingsIdCheck: check("cancellation_global_settings_id_check", sql`id`),
	}
});

export const dogDescriptors = pgTable("dog_descriptors", {
	key: text().primaryKey().notNull(),
	label: text().notNull(),
	sortOrder: integer("sort_order").default(0).notNull(),
	active: boolean().default(true).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		dogDescriptorsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "dog_descriptors_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

// ---- LG1 (wire 2.0.0) — hand-mirrored from schema.sql: M1.00 and the settings
// tables M1.01–M1.16 (db:introspect is not usable on this tree). Columns, keys,
// FKs and the tier unique indexes are mirrored; each table's CHECKs live in
// schema.sql and are mirrored by the registry's value bounds
// (src/lib/settingsRegistry.ts), not here.
export const migrationsApplied = pgTable("migrations_applied", {
	stepId: text("step_id").primaryKey().notNull(),
	appliedAt: timestamp("applied_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	appliedBy: text("applied_by").notNull(),
	sqlSha256: text("sql_sha256").notNull(),
});

export const accountSettings = pgTable("account_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	emailVerificationGraceDays: integer("email_verification_grace_days").notNull(),
	closeBlockedByPendingRefundEnabled: boolean("close_blocked_by_pending_refund_enabled").notNull(),
	closeAutoRefundFraction: numeric("close_auto_refund_fraction").notNull(),
	reactivationRestoresExpiredValueEnabled: boolean("reactivation_restores_expired_value_enabled").notNull(),
	lockedAccountViewMode: text("locked_account_view_mode"),
	pauseReservedServiceReturnMode: jsonb("pause_reserved_service_return_mode").notNull(),
	signupFields: jsonb("signup_fields").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		accountSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "account_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const alumniSettings = pgTable("alumni_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	recheckAfterMonthsUnseen: integer("recheck_after_months_unseen").notNull(),
	recheckDueMirrorsReevalDueEnabled: boolean("recheck_due_mirrors_reeval_due_enabled").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		alumniSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "alumni_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const cashSettings = pgTable("cash_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	unpaidCheckoutBlockEnabled: boolean("unpaid_checkout_block_enabled").notNull(),
	packGrantOnPromiseEnabled: boolean("pack_grant_on_promise_enabled").notNull(),
	didNotPayUndoWindowHours: integer("did_not_pay_undo_window_hours").notNull(),
	packPartialPaymentDestination: text("pack_partial_payment_destination").notNull(),
	bouncedCheckFeeCents: integer("bounced_check_fee_cents").notNull(),
	dueEventByService: jsonb("due_event_by_service").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		cashSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "cash_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const creditSettings = pgTable("credit_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	expiryEnforcedEnabled: boolean("expiry_enforced_enabled").notNull(),
	expiryWarningLeadDays: integer("expiry_warning_lead_days").array().notNull(),
	manualGrantExpiryMonths: integer("manual_grant_expiry_months").notNull(),
	returnedCreditExpiryMonths: integer("returned_credit_expiry_months").notNull(),
	bookingOutlivesLotExpiryEnabled: boolean("booking_outlives_lot_expiry_enabled").notNull(),
	singleDayPurchaseMaxCount: integer("single_day_purchase_max_count").notNull(),
	accountDeletionExpiresCreditsEnabled: boolean("account_deletion_expires_credits_enabled").notNull(),
	disputeAutoReversalEnabled: boolean("dispute_auto_reversal_enabled").notNull(),
	pauseDailyExpiryExtensionDays: integer("pause_daily_expiry_extension_days").notNull(),
	unpaidPaymentAutoReversalEnabled: boolean("unpaid_payment_auto_reversal_enabled").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		creditSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "credit_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const dayProgramSettings = pgTable("day_program_settings", {
	location: text().$type<LocationKey>(),
	bookingHorizonMonths: integer("booking_horizon_months"),
	maxDogsPerBookingCount: integer("max_dogs_per_booking_count"),
	daySchoolOneOnOneMinutes: integer("day_school_one_on_one_minutes"),
	occupiedBlockEndTime: time("occupied_block_end_time"),
	midstayDayChargeFraction: numeric("midstay_day_charge_fraction"),
	sentHomeBeforeTrainingReturnFraction: numeric("sent_home_before_training_return_fraction"),
	sentHomeAfterTrainingReturnFraction: numeric("sent_home_after_training_return_fraction"),
	closureReturnFraction: numeric("closure_return_fraction"),
	afterSchoolPriceCents: integer("after_school_price_cents"),
	offerings: jsonb(),
	openWeekdaysList: integer("open_weekdays_list").array(),
	dailyCapacityDogs: integer("daily_capacity_dogs"),
	dropoffOpenTime: time("dropoff_open_time"),
	dropoffCloseTime: time("dropoff_close_time"),
	pickupOpenTime: time("pickup_open_time"),
	pickupCloseTime: time("pickup_close_time"),
	sameDayCutoffTime: time("same_day_cutoff_time"),
	latePickupCallTime: time("late_pickup_call_time"),
	latePickupGraceMinutes: integer("late_pickup_grace_minutes"),
	latePickupFeeCents: integer("late_pickup_fee_cents"),
	afterSchoolStartTime: time("after_school_start_time"),
	afterSchoolEndTime: time("after_school_end_time"),
	afterSchoolCapacityCount: integer("after_school_capacity_count"),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		globalUniq: uniqueIndex("day_program_settings_global_uniq").using("btree", sql`(location IS NULL)`).where(sql`(location IS NULL)`),
		locationUniq: uniqueIndex("day_program_settings_location_uniq").using("btree", table.location.asc().nullsLast().op("text_ops")).where(sql`(location IS NOT NULL)`),
		dayProgramSettingsLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "day_program_settings_location_fkey"
		}),
		dayProgramSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "day_program_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const dogGateSettings = pgTable("dog_gate_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	spayNeuterRequiredByAgeMonths: integer("spay_neuter_required_by_age_months").notNull(),
	spayNeuterGatedCategories: serviceCategory("spay_neuter_gated_categories").array().notNull(),
	spayNeuterReminderTime: time("spay_neuter_reminder_time").notNull(),
	cardRequiredAtBoardTrainConfirm: boolean("card_required_at_board_train_confirm").notNull(),
	cardRequiredForEvaluationBookingEnabled: boolean("card_required_for_evaluation_booking_enabled").default(true).notNull(),
	gateCardOnFileEnabled: boolean("gate_card_on_file_enabled").notNull(),
	gateEvaluationEnabled: boolean("gate_evaluation_enabled").notNull(),
	gateVaccinesEnabled: boolean("gate_vaccines_enabled").notNull(),
	gateAgreementsEnabled: boolean("gate_agreements_enabled").notNull(),
	gateOverrideAllowedGateKeys: text("gate_override_allowed_gate_keys").array().notNull(),
	staffDogExemptGateKeys: text("staff_dog_exempt_gate_keys").array().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		dogGateSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "dog_gate_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const evaluationSettings = pgTable("evaluation_settings", {
	location: text().$type<LocationKey>(),
	reevalAfterMonthsUnseen: integer("reeval_after_months_unseen"),
	failedRebookWaitHours: integer("failed_rebook_wait_hours"),
	maxPerDayDogs: integer("max_per_day_dogs"),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		globalUniq: uniqueIndex("evaluation_settings_global_uniq").using("btree", sql`(location IS NULL)`).where(sql`(location IS NULL)`),
		locationUniq: uniqueIndex("evaluation_settings_location_uniq").using("btree", table.location.asc().nullsLast().op("text_ops")).where(sql`(location IS NOT NULL)`),
		evaluationSettingsLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "evaluation_settings_location_fkey"
		}),
		evaluationSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "evaluation_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const migrationSettings = pgTable("migration_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	pilotFamilyCount: integer("pilot_family_count").notNull(),
	fullTransferAfterPilotMonths: integer("full_transfer_after_pilot_months").notNull(),
	importCreditBalancesEnabled: boolean("import_credit_balances_enabled").notNull(),
	importedCreditExpiryMonths: integer("imported_credit_expiry_months").notNull(),
	importUnpaidBalancesEnabled: boolean("import_unpaid_balances_enabled").notNull(),
	inviteRecentWithinMonths: integer("invite_recent_within_months").notNull(),
	gingrRetentionBillingCycles: integer("gingr_retention_billing_cycles").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		migrationSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "migration_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const messagingSettings = pgTable("messaging_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	referralSubtopicEnabled: boolean("referral_subtopic_enabled").notNull(),
	schoolDefaultResponderStaffId: uuid("school_default_responder_staff_id"),
	schoolBackupResponderStaffId: uuid("school_backup_responder_staff_id"),
	schoolDefaultResponderOut: boolean("school_default_responder_out").notNull(),
	videoMaxDurationSeconds: integer("video_max_duration_seconds").notNull(),
	videoMaxSizeMb: integer("video_max_size_mb").notNull(),
	maxAttachmentsPerMessage: integer("max_attachments_per_message").notNull(),
	maxTextLengthChars: integer("max_text_length_chars").notNull(),
	requestReplyWindowHours: integer("request_reply_window_hours").notNull(),
	replySignatureMode: text("reply_signature_mode").default('staffer_first_name').notNull(),
	// M5.49 (item 103, Slice 2): when a request turns late on the staff card, and when it runs out.
	requestStaffReminderHours: integer("request_staff_reminder_hours").default(12).notNull(),
	requestExpiryHours: integer("request_expiry_hours").default(48).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		messagingSettingsSchoolDefaultResponderStaffIdFkey: foreignKey({
			columns: [table.schoolDefaultResponderStaffId],
			foreignColumns: [staff.id],
			name: "messaging_settings_school_default_responder_staff_id_fkey"
		}).onDelete("set null"),
		messagingSettingsSchoolBackupResponderStaffIdFkey: foreignKey({
			columns: [table.schoolBackupResponderStaffId],
			foreignColumns: [staff.id],
			name: "messaging_settings_school_backup_responder_staff_id_fkey"
		}).onDelete("set null"),
		messagingSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "messaging_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const notificationSettings = pgTable("notification_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	quietHoursStartTime: time("quiet_hours_start_time").notNull(),
	quietHoursEndTime: time("quiet_hours_end_time").notNull(),
	quietHoursBypassTypes: text("quiet_hours_bypass_types").array().notNull(),
	scanSendTime: time("scan_send_time").notNull(),
	bookingReminderLeadHours: integer("booking_reminder_lead_hours").notNull(),
	cardExpiryWarningDaysBefore: integer("card_expiry_warning_days_before").notNull(),
	emailSenderAddress: text("email_sender_address"),
	broadcastAudienceList: text("broadcast_audience_list").array().notNull(),
	cashPaymentDueReminderLeadHours: integer("cash_payment_due_reminder_lead_hours").notNull(),
	emailSenderDisplayName: text("email_sender_display_name").default('NWA School for Dogs').notNull(),
	reminderChannelByProgram: jsonb("reminder_channel_by_program").notNull(),
	expiryNoticeChannel: text("expiry_notice_channel").default('push_then_email').notNull(),
	emailInflightAlarmMinutes: integer("email_inflight_alarm_minutes").default(5).notNull(),
	// M5.49 (item 103, Slice 2): a private lesson's second reminder lead (0: none) and its prep line.
	lessonSecondReminderLeadHours: integer("lesson_second_reminder_lead_hours").default(2).notNull(),
	lessonPrepText: text("lesson_prep_text").default('Bring treats and a 6 ft leash.').notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		notificationSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "notification_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const paymentSettings = pgTable("payment_settings", {
	key: text().notNull(),
	scope: text().default('global').notNull(),
	value: jsonb().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		paymentSettingsPkey: primaryKey({ columns: [table.key, table.scope], name: "payment_settings_pkey"}),
		paymentSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "payment_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const reportsSettings = pgTable("reports_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	eventsEnabled: boolean("events_enabled").notNull(),
	eventMaxDogsPerRsvp: integer("event_max_dogs_per_rsvp").notNull(),
	galleryEnabled: boolean("gallery_enabled").notNull(),
	galleryMaxDogs: integer("gallery_max_dogs").notNull(),
	galleryRateLimitPerMinute: integer("gallery_rate_limit_per_minute").notNull(),
	mediaMaxUploadMegabytes: integer("media_max_upload_megabytes").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		reportsSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "reports_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const vaccineSettings = pgTable("vaccine_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	proofFileTypes: text("proof_file_types").array().notNull(),
	typicalFullVaccinationAgeMonths: integer("typical_full_vaccination_age_months").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		vaccineSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "vaccine_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

// M1.21 (P02): the staff settings domain — five role lists and the idle minutes.
export const staffSettings = pgTable("staff_settings", {
	id: boolean().default(true).primaryKey().notNull(),
	refundRoles: staffRole("refund_roles").array().notNull(),
	creditHandEditRoles: staffRole("credit_hand_edit_roles").array().notNull(),
	deskSaleRoles: staffRole("desk_sale_roles").array().notNull(),
	customInvoiceRoles: staffRole("custom_invoice_roles").array().notNull(),
	cashDayTotalsRoles: staffRole("cash_day_totals_roles").array().notNull(),
	portalIdleSignoutMinutes: integer("portal_idle_signout_minutes").default(30).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		staffSettingsUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "staff_settings_updated_by_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const creditPackages = pgTable("credit_packages", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	key: text().notNull(),
	location: text().$type<LocationKey>().notNull(),
	mode: bookingMode().notNull(),
	credits: integer().notNull(),
	priceCents: integer("price_cents").notNull(),
	label: text().notNull(),
	isPopular: boolean("is_popular").default(false).notNull(),
	effectiveFrom: date("effective_from").default(sql`CURRENT_DATE`).notNull(),
	effectiveTo: date("effective_to"),
	tier: text().$type<CreditTier>().default('regular').notNull(),
	expiryMonths: integer("expiry_months").default(1).notNull(),
	singleDay: boolean("single_day").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// M5.41 (item 81): who wrote the row; NULL for seed and migration rows.
	createdByStaffId: uuid("created_by_staff_id"),
}, (table) => {
	return {
		creditPackagesCreatedByStaffIdFkey: foreignKey({
			columns: [table.createdByStaffId],
			foreignColumns: [staff.id],
			name: "credit_packages_created_by_staff_id_fkey"
		}).onDelete("set null"),
		// M5.41: at most one open row per key.
		creditPackagesOneOpenRowUidx: uniqueIndex("credit_packages_one_open_row_uidx").using("btree", table.key.asc().nullsLast().op("text_ops")).where(sql`(effective_to IS NULL)`),
		creditPackagesLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "credit_packages_location_fkey"
		}),
		creditPackagesKeyEffectiveFromKey: unique("credit_packages_key_effective_from_key").on(table.key, table.effectiveFrom),
		creditPackagesCreditsCheck: check("credit_packages_credits_check", sql`credits > 0`),
		creditPackagesPriceCentsCheck: check("credit_packages_price_cents_check", sql`price_cents >= 0`),
		creditPackagesTierCheck: check("credit_packages_tier_check", sql`tier = ANY (ARRAY['regular'::text, 'alumni'::text])`),
		creditPackagesExpiryMonthsCheck: check("credit_packages_expiry_months_check", sql`expiry_months > 0`),
	}
});

export const creditLedger = pgTable("credit_ledger", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	dogId: uuid("dog_id"),
	mode: bookingMode().notNull(),
	location: text().$type<LocationKey>().notNull(),
	delta: integer().notNull(),
	reason: ledgerReason().notNull(),
	bookingId: uuid("booking_id"),
	packageId: uuid("package_id"),
	chargeId: uuid("charge_id"),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }),
	lotId: uuid("lot_id"),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// M4.10: credits are the owner's, one pool per (owner, location, mode, tier).
	ownerId: uuid("owner_id").notNull(),
	tier: text().$type<CreditTier>().default('regular').notNull(),
	// M4.12: the staffer behind a hand edit.
	createdByStaffId: uuid("created_by_staff_id"),
	// M5.10: the refund a removal answers (P22), and the debit a return reverses.
	refundId: uuid("refund_id"),
	reversesEntryId: uuid("reverses_entry_id"),
	// M5.10 (P20 fix 1): the check-in event whose transaction wrote this row.
	checkinEventId: uuid("checkin_event_id"),
}, (table) => {
	return {
		poolIdx: index("credit_ledger_pool_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops"), table.location.asc().nullsLast().op("text_ops"), table.mode.asc().nullsLast().op("enum_ops"), table.tier.asc().nullsLast().op("text_ops")),
		lotFifoIdx: index("credit_ledger_lot_fifo_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops"), table.location.asc().nullsLast().op("text_ops"), table.mode.asc().nullsLast().op("enum_ops"), table.tier.asc().nullsLast().op("text_ops"), table.expiresAt.asc().nullsLast().op("timestamptz_ops")).where(sql`((delta > 0) AND (lot_id IS NULL))`),
		lotIdIdx: index("credit_ledger_lot_id_idx").using("btree", table.lotId.asc().nullsLast().op("uuid_ops")).where(sql`(lot_id IS NOT NULL)`),
		creditLedgerDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "credit_ledger_dog_id_fkey"
		}).onDelete("restrict"),
		creditLedgerLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "credit_ledger_location_fkey"
		}),
		creditLedgerBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "credit_ledger_booking_id_fkey"
		}),
		creditLedgerPackageIdFkey: foreignKey({
			columns: [table.packageId],
			foreignColumns: [creditPackages.id],
			name: "credit_ledger_package_id_fkey"
		}),
		creditLedgerLotIdFkey: foreignKey({
			columns: [table.lotId],
			foreignColumns: [table.id],
			name: "credit_ledger_lot_id_fkey"
		}),
		creditLedgerChargeFk: foreignKey({
			columns: [table.chargeId],
			foreignColumns: [charges.id],
			name: "credit_ledger_charge_fk"
		}),
		creditLedgerOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "credit_ledger_owner_id_fkey"
		}).onDelete("restrict"),
		creditLedgerRefundIdFkey: foreignKey({
			columns: [table.refundId],
			foreignColumns: [refunds.id],
			name: "credit_ledger_refund_id_fkey"
		}),
		creditLedgerReversesEntryIdFkey: foreignKey({
			columns: [table.reversesEntryId],
			foreignColumns: [table.id],
			name: "credit_ledger_reverses_entry_id_fkey"
		}),
		creditLedgerLotPoolKey: unique("credit_ledger_lot_pool_key").on(table.id, table.ownerId, table.location, table.mode, table.tier),
		creditLedgerReturnReversesDebitCheck: check("credit_ledger_return_reverses_debit_check", sql`(reason <> 'settlement-return'::ledger_reason) OR (reverses_entry_id IS NOT NULL)`),
		// M5.10 (P20 fix 1): the event's own booking and dog; NO ACTION (schema.sql).
		creditLedgerCheckinEventFkey: foreignKey({
			columns: [table.checkinEventId, table.bookingId, table.dogId],
			foreignColumns: [checkinEvents.id, checkinEvents.bookingId, checkinEvents.dogId],
			name: "credit_ledger_checkin_event_fkey"
		}),
		creditLedgerCheckinEventCheck: check("credit_ledger_checkin_event_check", sql`(checkin_event_id IS NULL) OR ((reason = ANY (ARRAY['booking-debit'::ledger_reason, 'settlement-return'::ledger_reason])) AND (booking_id IS NOT NULL) AND (dog_id IS NOT NULL))`),
		checkinEventUidx: uniqueIndex("credit_ledger_checkin_event_uidx").using("btree", table.checkinEventId.asc().nullsLast().op("uuid_ops")).where(sql`(checkin_event_id IS NOT NULL)`),
		creditLedgerLotPoolFkey: foreignKey({
			columns: [table.lotId, table.ownerId, table.location, table.mode, table.tier],
			foreignColumns: [table.id, table.ownerId, table.location, table.mode, table.tier],
			name: "credit_ledger_lot_pool_fkey"
		}),
		creditLedgerCreatedByStaffIdFkey: foreignKey({
			columns: [table.createdByStaffId],
			foreignColumns: [staff.id],
			name: "credit_ledger_created_by_staff_id_fkey"
		}).onDelete("set null"),
		creditLedgerAdjustmentNoteCheck: check("credit_ledger_adjustment_note_check", sql`reason <> 'adjustment'::ledger_reason OR note IS NOT NULL`),
		grantHasExpiry: check("grant_has_expiry", sql`delta <= 0 OR lot_id IS NOT NULL OR expires_at IS NOT NULL`),
		debitNamesLot: check("debit_names_lot", sql`delta >= 0 OR lot_id IS NOT NULL`),
		oneExpiryCopy: check("one_expiry_copy", sql`lot_id IS NULL OR expires_at IS NULL`),
		purchaseChargeUidx: uniqueIndex("credit_ledger_purchase_charge_uidx").using("btree", table.chargeId.asc().nullsLast().op("uuid_ops")).where(sql`(reason = 'purchase'::ledger_reason)`),
		creditLedgerTierCheck: check("credit_ledger_tier_check", sql`tier = ANY (ARRAY['regular'::text, 'alumni'::text])`),
	}
});

// M4.12: every hand move of a lot's date (CRED-U15).
export const creditLotExpiryEdits = pgTable("credit_lot_expiry_edits", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	lotId: uuid("lot_id").notNull(),
	fromExpiresAt: timestamp("from_expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	toExpiresAt: timestamp("to_expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	staffId: uuid("staff_id"),
	note: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		lotIdx: index("credit_lot_expiry_edits_lot_idx").using("btree", table.lotId.asc().nullsLast().op("uuid_ops"), table.createdAt.desc().nullsFirst().op("timestamptz_ops")),
		creditLotExpiryEditsLotIdFkey: foreignKey({
			columns: [table.lotId],
			foreignColumns: [creditLedger.id],
			name: "credit_lot_expiry_edits_lot_id_fkey"
		}),
		creditLotExpiryEditsStaffIdFkey: foreignKey({
			columns: [table.staffId],
			foreignColumns: [staff.id],
			name: "credit_lot_expiry_edits_staff_id_fkey"
		}).onDelete("set null"),
	}
});

export const stripeCustomers = pgTable("stripe_customers", {
	ownerId: uuid("owner_id").primaryKey().notNull(),
	stripeCustomerId: text("stripe_customer_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		stripeCustomersOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "stripe_customers_owner_id_fkey"
		}).onDelete("restrict"),
		stripeCustomersStripeCustomerIdKey: unique("stripe_customers_stripe_customer_id_key").on(table.stripeCustomerId),
	}
});

export const paymentMethods = pgTable("payment_methods", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	stripePaymentMethodId: text("stripe_payment_method_id").notNull(),
	brand: text().notNull(),
	last4: text().notNull(),
	expMonth: smallint("exp_month").notNull(),
	expYear: smallint("exp_year").notNull(),
	cardholderName: text("cardholder_name").notNull(),
	isDefault: boolean("is_default").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		oneDefault: uniqueIndex("payment_methods_one_default").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")).where(sql`(is_default AND (expired_at IS NULL))`),
		ownerIdx: index("payment_methods_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		paymentMethodsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "payment_methods_owner_id_fkey"
		}).onDelete("restrict"),
		paymentMethodsStripePaymentMethodIdKey: unique("payment_methods_stripe_payment_method_id_key").on(table.stripePaymentMethodId),
		paymentMethodsExpMonthCheck: check("payment_methods_exp_month_check", sql`(exp_month >= 1) AND (exp_month <= 12)`),
	}
});

export const charges = pgTable("charges", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	stripePaymentIntentId: text("stripe_payment_intent_id"),
	amountCents: integer("amount_cents").notNull(),
	currency: text().default('usd').notNull(),
	status: chargeStatus().default('requires_payment').notNull(),
	purpose: chargePurpose().notNull(),
	bookingId: uuid("booking_id"),
	cohortId: uuid("cohort_id"),
	dogId: uuid("dog_id"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// M3.02: set means the charge is the order engine's, the order's one charge.
	orderId: uuid("order_id"),
	stripeIdempotencyKey: text("stripe_idempotency_key"),
	attemptCount: integer("attempt_count").default(0).notNull(),
	blocker: text(),
	attemptingUntil: timestamp("attempting_until", { withTimezone: true, mode: 'string' }),
	nextSweepAt: timestamp("next_sweep_at", { withTimezone: true, mode: 'string' }),
	lastStripeError: text("last_stripe_error"),
	stripeCustomerId: text("stripe_customer_id"),
	stripePaymentMethodId: text("stripe_payment_method_id"),
	paymentMethodId: uuid("payment_method_id"),
	// M4.10: the frozen purchase every settler reads; the metadata stays {order_id, charge_id}.
	packageId: uuid("package_id"),
	creditsCount: integer("credits_count"),
	// M5.41 (item 81): the pack's or top-up's months, frozen at tx1; NULL before M5.41 and on charges that buy no credits.
	expiryMonths: integer("expiry_months"),
}, (table) => {
	return {
		ownerIdx: index("charges_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		orderIdUidx: uniqueIndex("charges_order_id_uidx").using("btree", table.orderId.asc().nullsLast().op("uuid_ops")),
		attemptingIdx: index("charges_attempting_idx").using("btree", table.attemptingUntil.asc().nullsLast().op("timestamptz_ops")).where(sql`((status = 'requires_payment'::charge_status) AND (order_id IS NOT NULL))`),
		watchIdx: index("charges_watch_idx").using("btree", table.nextSweepAt.asc().nullsLast().op("timestamptz_ops")).where(sql`((status = 'failed'::charge_status) AND (next_sweep_at IS NOT NULL))`),
		chargesOrderIdFkey: foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "charges_order_id_fkey"
		}),
		chargesPaymentMethodIdFkey: foreignKey({
			columns: [table.paymentMethodId],
			foreignColumns: [paymentMethods.id],
			name: "charges_payment_method_id_fkey"
		}),
		chargesOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "charges_owner_id_fkey"
		}).onDelete("restrict"),
		chargesBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "charges_booking_id_fkey"
		}),
		chargesCohortIdFkey: foreignKey({
			columns: [table.cohortId],
			foreignColumns: [cohorts.id],
			name: "charges_cohort_id_fkey"
		}),
		chargesDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "charges_dog_id_fkey"
		}),
		chargesStripePaymentIntentIdKey: unique("charges_stripe_payment_intent_id_key").on(table.stripePaymentIntentId),
		chargesAmountCentsCheck: check("charges_amount_cents_check", sql`amount_cents >= 0`),
		chargesExpiryMonthsCheck: check("charges_expiry_months_check", sql`(expiry_months IS NULL) OR (expiry_months > 0)`),
	}
});

export const invoices = pgTable("invoices", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	amountCents: integer("amount_cents").notNull(),
	currency: text().default('usd').notNull(),
	status: invoiceStatus().default('open').notNull(),
	purpose: chargePurpose().notNull(),
	bookingId: uuid("booking_id"),
	cohortId: uuid("cohort_id"),
	dogId: uuid("dog_id"),
	requestId: uuid("request_id"),
	paymentMethodId: uuid("payment_method_id"),
	paymentExpected: text("payment_expected").$type<'card' | 'in-person'>().default('card').notNull(),
	paidChargeId: uuid("paid_charge_id"),
	issuedAt: timestamp("issued_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	dueAt: timestamp("due_at", { withTimezone: true, mode: 'string' }).notNull(),
	paidAt: timestamp("paid_at", { withTimezone: true, mode: 'string' }),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	// M3.02: written only by a purchase's settle. Plain unique, not partial.
	orderId: uuid("order_id"),
	// M4.10: what every `package` invoice carries, in the settle's one INSERT.
	packageId: uuid("package_id"),
	location: text().$type<LocationKey>(),
}, (table) => {
	return {
		orderIdUidx: uniqueIndex("invoices_order_id_uidx").using("btree", table.orderId.asc().nullsLast().op("uuid_ops")),
		invoicesOrderIdFkey: foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "invoices_order_id_fkey"
		}),
		openIdx: index("invoices_open_idx").using("btree", table.status.asc().nullsLast().op("enum_ops")).where(sql`(status = 'open'::invoice_status)`),
		ownerIdx: index("invoices_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		invoicesOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "invoices_owner_id_fkey"
		}).onDelete("restrict"),
		invoicesBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "invoices_booking_id_fkey"
		}).onDelete("set null"),
		invoicesCohortIdFkey: foreignKey({
			columns: [table.cohortId],
			foreignColumns: [cohorts.id],
			name: "invoices_cohort_id_fkey"
		}).onDelete("set null"),
		invoicesDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "invoices_dog_id_fkey"
		}).onDelete("set null"),
		invoicesRequestIdFkey: foreignKey({
			columns: [table.requestId],
			foreignColumns: [pendingRequests.id],
			name: "invoices_request_id_fkey"
		}).onDelete("set null"),
		invoicesPaymentMethodIdFkey: foreignKey({
			columns: [table.paymentMethodId],
			foreignColumns: [paymentMethods.id],
			name: "invoices_payment_method_id_fkey"
		}).onDelete("restrict"),
		invoicesPaidChargeIdFkey: foreignKey({
			columns: [table.paidChargeId],
			foreignColumns: [charges.id],
			name: "invoices_paid_charge_id_fkey"
		}),
		invoicesSourceExternalRefKey: unique("invoices_source_external_ref_key").on(table.externalRef, table.source),
		invoicesAmountCentsCheck: check("invoices_amount_cents_check", sql`amount_cents >= 0`),
		invoicesCheck: check("invoices_check", sql`(status <> 'paid'::invoice_status) OR (paid_at IS NOT NULL)`),
	}
});

export const refunds = pgTable("refunds", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	chargeId: uuid("charge_id").notNull(),
	bookingId: uuid("booking_id"),
	stripeRefundId: text("stripe_refund_id"),
	stripeIdempotencyKey: text("stripe_idempotency_key"),
	amountCents: integer("amount_cents").notNull(),
	reason: text(),
	status: refundStatus().default('pending').notNull(),
	resolutionNote: text("resolution_note"),
	resolvedByStaffId: uuid("resolved_by_staff_id"),
	resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// M5.10: read and written by nothing until P22.
	instrument: text().default('original_card').notNull(),
	returnedInstrument: text("returned_instrument"),
	issuedByStaffId: uuid("issued_by_staff_id"),
	retryOfRefundId: uuid("retry_of_refund_id"),
	resolvedOutcome: text("resolved_outcome"),
	creditsSettledByStaffId: uuid("credits_settled_by_staff_id"),
	creditsSettledAt: timestamp("credits_settled_at", { withTimezone: true, mode: 'string' }),
	enrollmentId: uuid("enrollment_id"),
}, (table) => {
	return {
		refundsIssuedByStaffIdFkey: foreignKey({
			columns: [table.issuedByStaffId],
			foreignColumns: [staff.id],
			name: "refunds_issued_by_staff_id_fkey"
		}),
		refundsRetryOfRefundIdFkey: foreignKey({
			columns: [table.retryOfRefundId],
			foreignColumns: [table.id],
			name: "refunds_retry_of_refund_id_fkey"
		}),
		refundsCreditsSettledByStaffIdFkey: foreignKey({
			columns: [table.creditsSettledByStaffId],
			foreignColumns: [staff.id],
			name: "refunds_credits_settled_by_staff_id_fkey"
		}),
		refundsInstrumentCheck: check("refunds_instrument_check", sql`instrument = ANY (ARRAY['original_card'::text, 'cash'::text, 'check'::text])`),
		refundsReturnedInstrumentCheck: check("refunds_returned_instrument_check", sql`returned_instrument = ANY (ARRAY['cash'::text, 'check'::text])`),
		refundsResolvedOutcomeCheck: check("refunds_resolved_outcome_check", sql`resolved_outcome = ANY (ARRAY['returned'::text, 'withdrawn'::text])`),
		refundsResolvedByStaffIdFkey: foreignKey({
			columns: [table.resolvedByStaffId],
			foreignColumns: [staff.id],
			name: "refunds_resolved_by_staff_id_fkey"
		}),
		chargeIdx: index("refunds_charge_idx").using("btree", table.chargeId.asc().nullsLast().op("uuid_ops")),
		ownerIdx: index("refunds_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops")),
		refundsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "refunds_owner_id_fkey"
		}).onDelete("restrict"),
		refundsChargeIdFkey: foreignKey({
			columns: [table.chargeId],
			foreignColumns: [charges.id],
			name: "refunds_charge_id_fkey"
		}).onDelete("restrict"),
		refundsBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "refunds_booking_id_fkey"
		}),
		refundsStripeRefundIdKey: unique("refunds_stripe_refund_id_key").on(table.stripeRefundId),
		refundsAmountCentsCheck: check("refunds_amount_cents_check", sql`amount_cents > 0`),
	}
});

export const stripeEvents = pgTable("stripe_events", {
	eventId: text("event_id").primaryKey().notNull(),
	eventType: text("event_type").notNull(),
	receivedAt: timestamp("received_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	processedAt: timestamp("processed_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		typeReceivedIdx: index("stripe_events_type_received_idx").using("btree", table.eventType.asc().nullsLast().op("text_ops"), table.receivedAt.desc().nullsFirst().op("text_ops")),
		unprocessedIdx: index("stripe_events_unprocessed_idx").using("btree", table.receivedAt.asc().nullsLast().op("timestamptz_ops")).where(sql`(processed_at IS NULL)`),
	}
});

export const serviceRates = pgTable("service_rates", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	category: serviceCategory().notNull(),
	location: text().$type<LocationKey>(),
	amountCents: integer("amount_cents").notNull(),
	unit: rateUnit().notNull(),
	effectiveFrom: date("effective_from").notNull(),
	effectiveTo: date("effective_to"),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	createdByStaffId: uuid("created_by_staff_id"),
	voidedAt: timestamp("voided_at", { withTimezone: true, mode: 'string' }),
	voidedByStaffId: uuid("voided_by_staff_id"),
}, (table) => {
	return {
		lookupIdx: index("service_rates_lookup_idx").using("btree", table.category.asc().nullsLast().op("enum_ops"), table.location.asc().nullsLast().op("date_ops"), table.effectiveFrom.desc().nullsFirst().op("enum_ops")),
		serviceRatesLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "service_rates_location_fkey"
		}),
		serviceRatesCreatedByStaffIdFkey: foreignKey({
			columns: [table.createdByStaffId],
			foreignColumns: [staff.id],
			name: "service_rates_created_by_staff_id_fkey"
		}).onDelete("set null"),
		serviceRatesVoidedByStaffIdFkey: foreignKey({
			columns: [table.voidedByStaffId],
			foreignColumns: [staff.id],
			name: "service_rates_voided_by_staff_id_fkey"
		}).onDelete("set null"),
		serviceRatesAmountCentsCheck: check("service_rates_amount_cents_check", sql`amount_cents >= 0`),
		serviceRatesCheck: check("service_rates_check", sql`(effective_to IS NULL) OR (effective_to > effective_from)`),
	}
});

export const agreementSignatures = pgTable("agreement_signatures", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	documentKey: text("document_key").notNull(),
	version: integer().notNull(),
	signedAt: timestamp("signed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	ip: text(),
	userAgent: text("user_agent"),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
}, (table) => {
	return {
		ownerIdx: index("agreement_signatures_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops"), table.documentKey.asc().nullsLast().op("uuid_ops")),
		agreementSignaturesOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "agreement_signatures_owner_id_fkey"
		}).onDelete("restrict"),
		agreementSignaturesDocumentKeyFkey: foreignKey({
			columns: [table.documentKey],
			foreignColumns: [agreementDocuments.key],
			name: "agreement_signatures_document_key_fkey"
		}),
		agreementSignaturesOwnerIdDocumentKeyVersionKey: unique("agreement_signatures_owner_id_document_key_version_key").on(table.ownerId, table.documentKey, table.version),
		agreementSignaturesVersionCheck: check("agreement_signatures_version_check", sql`version > 0`),
	}
});

export const agreementDocuments = pgTable("agreement_documents", {
	key: text().primaryKey().notNull(),
	label: text().notNull(),
	currentVersion: integer("current_version").notNull(),
	required: boolean().default(true).notNull(),
	appliesTo: serviceCategory("applies_to").array().default([]).notNull(),
	bodyUrl: text("body_url"),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		agreementDocumentsCurrentVersionCheck: check("agreement_documents_current_version_check", sql`current_version > 0`),
	}
});

export const idempotencyKeys = pgTable("idempotency_keys", {
	key: text().primaryKey().notNull(),
	ownerId: uuid("owner_id"),
	endpoint: text().notNull(),
	requestHash: text("request_hash").notNull(),
	responseStatus: integer("response_status"),
	responseBody: jsonb("response_body"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	completedAt: timestamp("completed_at", { withTimezone: true, mode: 'string' }),
	orderId: uuid("order_id"),
}, (table) => {
	return {
		createdIdx: index("idempotency_keys_created_idx").using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops")),
		orderIdx: index("idempotency_keys_order_idx").using("btree", table.orderId.asc().nullsLast().op("uuid_ops")).where(sql`(order_id IS NOT NULL)`),
		idempotencyKeysOrderIdFkey: foreignKey({
			columns: [table.orderId],
			foreignColumns: [orders.id],
			name: "idempotency_keys_order_id_fkey"
		}),
		idempotencyKeysOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "idempotency_keys_owner_id_fkey"
		}).onDelete("cascade"),
	}
});

export const threads = pgTable("threads", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	participantStaffId: uuid("participant_staff_id"),
	category: threadCategory().notNull(),
	title: text().notNull(),
	subText: text("sub_text").notNull(),
	lastMessage: text("last_message").default('').notNull(),
	lastMessageAt: timestamp("last_message_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	externalRef: text("external_ref"),
	source: recordSource().default('app').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M5.27 (P45, MSG-U05): a family's conversation with the school.
	addressedToSchool: boolean("addressed_to_school").default(false).notNull(),
	// M5.29 (P45, W1): the highest seq given out; written only by the messages trigger.
	lastSeq: integer("last_seq").default(0).notNull(),
}, (table) => {
	return {
		ownerSchoolTopicUidx: uniqueIndex("threads_owner_school_topic_uidx").using("btree", table.ownerId.asc().nullsLast().op("uuid_ops"), table.category.asc().nullsLast().op("enum_ops")).where(sql`(addressed_to_school AND (expired_at IS NULL))`),
		ownerIdx: index("threads_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("timestamptz_ops"), table.lastMessageAt.desc().nullsFirst().op("uuid_ops")),
		sourceRefUidx: uniqueIndex("threads_source_ref_uidx").using("btree", table.source.asc().nullsLast().op("enum_ops"), table.externalRef.asc().nullsLast().op("enum_ops")).where(sql`(expired_at IS NULL)`),
		threadsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "threads_owner_id_fkey"
		}).onDelete("cascade"),
		threadsParticipantStaffIdFkey: foreignKey({
			columns: [table.participantStaffId],
			foreignColumns: [staff.id],
			name: "threads_participant_staff_id_fkey"
		}),
	}
});

export const messages = pgTable("messages", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	threadId: uuid("thread_id").notNull(),
	senderKind: senderKind("sender_kind").notNull(),
	senderOwnerId: uuid("sender_owner_id"),
	senderStaffId: uuid("sender_staff_id"),
	text: text().notNull(),
	sentAt: timestamp("sent_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	readAt: timestamp("read_at", { withTimezone: true, mode: 'string' }),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M5.29 (P45, W1): NOT NULL, and ASSIGNED BY THE DATABASE: the BEFORE INSERT trigger
	// `messages_assign_thread_seq()` sets it on every insert, under the thread's row lock. An
	// insert names none: Drizzle sends DEFAULT (the column has none, so it is NULL until the
	// trigger fills it, before the NOT NULL is checked).
	threadSeq: integer("thread_seq").notNull().$defaultFn(() => sql`DEFAULT`),
	// M5.30 (P45, W2 as A2 OL2 amends it): unique per sender.
	clientMessageId: uuid("client_message_id"),
	// M5.30 (W3): *Delivered*.
	deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		threadSeqUidx: uniqueIndex("messages_thread_seq_uidx").using("btree", table.threadId.asc().nullsLast().op("uuid_ops"), table.threadSeq.asc().nullsLast().op("int4_ops")),
		ownerClientMessageUidx: uniqueIndex("messages_owner_client_message_uidx").using("btree", table.senderOwnerId.asc().nullsLast().op("uuid_ops"), table.clientMessageId.asc().nullsLast().op("uuid_ops")).where(sql`(client_message_id IS NOT NULL)`),
		staffClientMessageUidx: uniqueIndex("messages_staff_client_message_uidx").using("btree", table.senderStaffId.asc().nullsLast().op("uuid_ops"), table.clientMessageId.asc().nullsLast().op("uuid_ops")).where(sql`(client_message_id IS NOT NULL)`),
		threadIdx: index("messages_thread_idx").using("btree", table.threadId.asc().nullsLast().op("timestamptz_ops"), table.sentAt.asc().nullsLast().op("timestamptz_ops")),
		messagesThreadIdFkey: foreignKey({
			columns: [table.threadId],
			foreignColumns: [threads.id],
			name: "messages_thread_id_fkey"
		}).onDelete("cascade"),
		messagesSenderOwnerIdFkey: foreignKey({
			columns: [table.senderOwnerId],
			foreignColumns: [owners.id],
			name: "messages_sender_owner_id_fkey"
		}),
		messagesSenderStaffIdFkey: foreignKey({
			columns: [table.senderStaffId],
			foreignColumns: [staff.id],
			name: "messages_sender_staff_id_fkey"
		}),
		messagesCheck: check("messages_check", sql`((sender_kind = 'owner'::sender_kind) AND (sender_owner_id IS NOT NULL) AND (sender_staff_id IS NULL)) OR ((sender_kind = 'staff'::sender_kind) AND (sender_staff_id IS NOT NULL) AND (sender_owner_id IS NULL))`),
	}
});

export const messageAttachments = pgTable("message_attachments", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	messageId: uuid("message_id").notNull(),
	mediaAssetId: uuid("media_asset_id").notNull(),
	position: integer().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		messageIdx: index("message_attachments_message_idx").using("btree", table.messageId.asc().nullsLast().op("int4_ops"), table.position.asc().nullsLast().op("int4_ops")),
		messageMediaUidx: uniqueIndex("message_attachments_message_media_uidx").using("btree", table.messageId.asc().nullsLast().op("uuid_ops"), table.mediaAssetId.asc().nullsLast().op("uuid_ops")),
		messageAttachmentsMessageIdFkey: foreignKey({
			columns: [table.messageId],
			foreignColumns: [messages.id],
			name: "message_attachments_message_id_fkey"
		}).onDelete("cascade"),
		messageAttachmentsMediaAssetIdFkey: foreignKey({
			columns: [table.mediaAssetId],
			foreignColumns: [mediaAssets.id],
			name: "message_attachments_media_asset_id_fkey"
		}),
	}
});

export const eventSeries = pgTable("event_series", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	cadence: text().notNull(),
	defaultDurationMinutes: integer("default_duration_minutes"),
	description: text(),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
});

export const events = pgTable("events", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	startsAt: timestamp("starts_at", { withTimezone: true, mode: 'string' }).notNull(),
	durationMinutes: integer("duration_minutes").notNull(),
	locLabel: text("loc_label").notNull(),
	locAddress: text("loc_address").notNull(),
	locLatitude: doublePrecision("loc_latitude").notNull(),
	locLongitude: doublePrecision("loc_longitude").notNull(),
	description: text(),
	isRecurring: boolean("is_recurring").default(false).notNull(),
	seriesId: uuid("series_id"),
	capacity: integer(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		eventsSeriesIdFkey: foreignKey({
			columns: [table.seriesId],
			foreignColumns: [eventSeries.id],
			name: "events_series_id_fkey"
		}),
	}
});

export const eventRsvps = pgTable("event_rsvps", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	eventId: uuid("event_id").notNull(),
	ownerId: uuid("owner_id").notNull(),
	rsvpdAt: timestamp("rsvpd_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		uidx: uniqueIndex("event_rsvps_uidx").using("btree", table.eventId.asc().nullsLast().op("uuid_ops"), table.ownerId.asc().nullsLast().op("uuid_ops")).where(sql`(expired_at IS NULL)`),
		eventRsvpsEventIdFkey: foreignKey({
			columns: [table.eventId],
			foreignColumns: [events.id],
			name: "event_rsvps_event_id_fkey"
		}).onDelete("cascade"),
		eventRsvpsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "event_rsvps_owner_id_fkey"
		}).onDelete("cascade"),
	}
});

export const notifications = pgTable("notifications", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	type: notificationType().notNull(),
	title: text().notNull(),
	body: text().notNull(),
	receivedAt: timestamp("received_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	readAt: timestamp("read_at", { withTimezone: true, mode: 'string' }),
	dismissedAt: timestamp("dismissed_at", { withTimezone: true, mode: 'string' }),
	deepLinkPath: text("deep_link_path"),
	deepLinkKind: text("deep_link_kind").$type<NotificationDeepLinkKind>(),
	deepLinkId: uuid("deep_link_id"),
	senderStaffId: uuid("sender_staff_id"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		ownerIdx: index("notifications_owner_idx").using("btree", table.ownerId.asc().nullsLast().op("timestamptz_ops"), table.receivedAt.desc().nullsFirst().op("timestamptz_ops")),
		notificationsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "notifications_owner_id_fkey"
		}).onDelete("cascade"),
		notificationsSenderStaffIdFkey: foreignKey({
			columns: [table.senderStaffId],
			foreignColumns: [staff.id],
			name: "notifications_sender_staff_id_fkey"
		}),
	}
});

export const scheduledNotifications = pgTable("scheduled_notifications", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	type: notificationType().notNull(),
	trigger: text().notNull(),
	dedupeKey: text("dedupe_key"),
	scheduledFor: timestamp("scheduled_for", { withTimezone: true, mode: 'string' }).notNull(),
	status: scheduledStatus().default('pending').notNull(),
	title: text().notNull(),
	body: text().notNull(),
	deepLinkPath: text("deep_link_path"),
	deepLinkKind: text("deep_link_kind").$type<NotificationDeepLinkKind>(),
	deepLinkId: uuid("deep_link_id"),
	bookingId: uuid("booking_id"),
	reportId: uuid("report_id"),
	dogId: uuid("dog_id"),
	emittedNotificationId: uuid("emitted_notification_id"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	sentAt: timestamp("sent_at", { withTimezone: true, mode: 'string' }),
	attempts: integer().default(0).notNull(),
	lastError: text("last_error"),
	failedAt: timestamp("failed_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		dueIdx: index("scheduled_notifications_due_idx").using("btree", table.scheduledFor.asc().nullsLast().op("timestamptz_ops")).where(sql`((status = 'pending'::scheduled_status) AND (failed_at IS NULL))`),
		scheduledNotificationsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "scheduled_notifications_owner_id_fkey"
		}).onDelete("cascade"),
		scheduledNotificationsBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "scheduled_notifications_booking_id_fkey"
		}).onDelete("cascade"),
		scheduledNotificationsReportIdFkey: foreignKey({
			columns: [table.reportId],
			foreignColumns: [reports.id],
			name: "scheduled_notifications_report_id_fkey"
		}).onDelete("cascade"),
		scheduledNotificationsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "scheduled_notifications_dog_id_fkey"
		}).onDelete("cascade"),
		scheduledNotificationsEmittedNotificationIdFkey: foreignKey({
			columns: [table.emittedNotificationId],
			foreignColumns: [notifications.id],
			name: "scheduled_notifications_emitted_notification_id_fkey"
		}),
		scheduledNotificationsDedupeKeyKey: unique("scheduled_notifications_dedupe_key_key").on(table.dedupeKey),
	}
});

export const announcements = pgTable("announcements", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	category: announcementCategory().notNull(),
	title: text().notNull(),
	body: text(),
	publishedAt: timestamp("published_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deepLinkPath: text("deep_link_path"),
	ctaLabel: text("cta_label"),
	// CHECK (cta_kind IN ('enroll','route','external')) enforces this at the DB;
	// $type reflects that guarantee at compile time so reads narrow without a cast.
	ctaKind: text("cta_kind").$type<'enroll' | 'route' | 'external'>(),
	ctaTarget: text("cta_target"),
	targetLocation: text("target_location").$type<LocationKey>(),
	isPinned: boolean("is_pinned").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M5.42 (item 66): the sign-up a staff write sets, and who posted. CHECK
	// (signup_state IN ('none','open','closed')) enforces the $type at the DB.
	signupState: text("signup_state").$type<'none' | 'open' | 'closed'>().default('none').notNull(),
	signupCapacity: integer("signup_capacity"),
	createdByStaffId: uuid("created_by_staff_id"),
	// M5.46 (items 115-121): the Type, the links (the trimmed addresses the route checked), the
	// classes named (no FK), the linked event, the package (S2B). `announcements_subtype_check`
	// enforces the subtype's $type at the DB.
	subtype: text().$type<AnnouncementSubtype>(),
	links: jsonb().$type<string[]>().default([]).notNull(),
	cohortIds: uuid("cohort_ids").array().default([]).notNull(),
	eventId: uuid("event_id"),
	offerPackageKey: text("offer_package_key"),
	// M5.51 (O-ANNOUNCE-FIXES S3): the photo a post shows (item 126, an 'announcement-image' media row,
	// checked by the route), and an Event post's own date and start time (item 129, r3.10a · M1).
	imageMediaId: uuid("image_media_id"),
	startsAt: timestamp("starts_at", { withTimezone: true, mode: 'string' }),
	// M5.52 (O-ANNOUNCE-FIXES S7, item 127): a place of the staff's own on a post, one line of 1-60
	// characters (the route cleans it; `announcements_place_check` is the floor). Words only.
	place: text(),
}, (table) => {
	return {
		announcementsImageMediaIdx: index("announcements_image_media_idx").using("btree", table.imageMediaId.asc().nullsLast().op("uuid_ops")).where(sql`(image_media_id IS NOT NULL)`),
		announcementsTargetLocationFkey: foreignKey({
			columns: [table.targetLocation],
			foreignColumns: [locations.slug],
			name: "announcements_target_location_fkey"
		}),
		announcementsCreatedByStaffIdFkey: foreignKey({
			columns: [table.createdByStaffId],
			foreignColumns: [staff.id],
			name: "announcements_created_by_staff_id_fkey"
		}).onDelete("set null"),
		announcementsCtaKindCheck: check("announcements_cta_kind_check", sql`cta_kind = ANY (ARRAY['enroll'::text, 'route'::text, 'external'::text])`),
		announcementsCtaAllOrNone: check("announcements_cta_all_or_none", sql`((cta_label IS NULL) AND (cta_kind IS NULL) AND (cta_target IS NULL)) OR ((cta_label IS NOT NULL) AND (cta_kind IS NOT NULL) AND (cta_target IS NOT NULL))`),
		announcementsSignupStateCheck: check("announcements_signup_state_check", sql`signup_state = ANY (ARRAY['none'::text, 'open'::text, 'closed'::text])`),
		announcementsSignupCapacityCheck: check("announcements_signup_capacity_check", sql`(signup_capacity IS NULL) OR ((signup_capacity >= 1) AND (signup_capacity <= 500) AND (signup_state <> 'none'::text))`),
		announcementsSignupKindCheck: check("announcements_signup_kind_check", sql`(signup_state = 'none'::text) OR ((category = ANY (ARRAY['class'::announcement_category, 'event'::announcement_category])) AND (deep_link_path IS NULL))`),
		announcementsEventIdFkey: foreignKey({
			columns: [table.eventId],
			foreignColumns: [events.id],
			name: "announcements_event_id_fkey"
		}).onDelete("set null"),
		announcementsSubtypeCheck: check("announcements_subtype_check", sql`(subtype IS NULL) OR ((category = 'class'::announcement_category) AND (subtype = ANY (ARRAY['new-class'::text, 'schedule-change'::text, 'cancelled'::text, 'general-update'::text]))) OR ((category = 'urgent'::announcement_category) AND (subtype = ANY (ARRAY['cancelled'::text, 'closure'::text, 'schedule-change'::text, 'other'::text])))`),
		announcementsLinksCheck: check("announcements_links_check", sql`(jsonb_typeof(links) = 'array'::text) AND (jsonb_array_length(links) <= 3) AND ((jsonb_array_length(links) = 0) OR (category = ANY (ARRAY['event'::announcement_category, 'team'::announcement_category])))`),
		announcementsRunsCheck: check("announcements_runs_check", sql`(cardinality(cohort_ids) <= 10) AND ((cardinality(cohort_ids) = 0) OR (category = ANY (ARRAY['class'::announcement_category, 'urgent'::announcement_category])))`),
		announcementsEventCheck: check("announcements_event_check", sql`(event_id IS NULL) OR (category = 'event'::announcement_category)`),
		announcementsOfferCheck: check("announcements_offer_check", sql`(offer_package_key IS NULL) OR ((category = 'promo'::announcement_category) AND (target_location IS NOT NULL))`),
		announcementsOneActionCheck: check("announcements_one_action_check", sql`(num_nonnulls(cta_kind, event_id, offer_package_key, CASE WHEN (cardinality(cohort_ids) > 0) THEN true ELSE NULL::boolean END) <= 1) AND ((signup_state <> 'open'::text) OR ((event_id IS NULL) AND (offer_package_key IS NULL) AND (cardinality(cohort_ids) = 0)))`),
		announcementsImageMediaIdFkey: foreignKey({
			columns: [table.imageMediaId],
			foreignColumns: [mediaAssets.id],
			name: "announcements_image_media_id_fkey"
		}).onDelete("set null"),
		announcementsStartsCheck: check("announcements_starts_check", sql`(starts_at IS NULL) OR ((category = 'event'::announcement_category) AND (event_id IS NULL))`),
		announcementsPlaceCheck: check("announcements_place_check", sql`(place IS NULL) OR ((char_length(place) >= 1) AND (char_length(place) <= 60))`),
	}
});

// M5.42 (item 66): one row per signed-up dog on an announcement's sign-up list. A row counts
// only while it, its dog and its owner are live (`liveSignup`, announcementSignupsRepository.ts).
export const announcementSignups = pgTable("announcement_signups", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	announcementId: uuid("announcement_id").notNull(),
	ownerId: uuid("owner_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	signedUpAt: timestamp("signed_up_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		liveDogUidx: uniqueIndex("announcement_signups_live_dog_uidx").using("btree", table.announcementId.asc().nullsLast().op("uuid_ops"), table.dogId.asc().nullsLast().op("uuid_ops")).where(sql`(expired_at IS NULL)`),
		liveOwnerIdx: index("announcement_signups_live_owner_idx").using("btree", table.announcementId.asc().nullsLast().op("uuid_ops"), table.ownerId.asc().nullsLast().op("uuid_ops")).where(sql`(expired_at IS NULL)`),
		announcementSignupsAnnouncementIdFkey: foreignKey({
			columns: [table.announcementId],
			foreignColumns: [announcements.id],
			name: "announcement_signups_announcement_id_fkey"
		}),
		announcementSignupsOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "announcement_signups_owner_id_fkey"
		}).onDelete("cascade"),
		announcementSignupsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "announcement_signups_dog_id_fkey"
		}).onDelete("cascade"),
	}
});

export const deviceTokens = pgTable("device_tokens", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	ownerId: uuid("owner_id").notNull(),
	expoPushToken: text("expo_push_token").notNull(),
	platform: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		uidx: uniqueIndex("device_tokens_uidx").using("btree", table.ownerId.asc().nullsLast().op("text_ops"), table.expoPushToken.asc().nullsLast().op("text_ops")).where(sql`(expired_at IS NULL)`),
		deviceTokensOwnerIdFkey: foreignKey({
			columns: [table.ownerId],
			foreignColumns: [owners.id],
			name: "device_tokens_owner_id_fkey"
		}).onDelete("cascade"),
		deviceTokensPlatformCheck: check("device_tokens_platform_check", sql`platform = ANY (ARRAY['ios'::text, 'android'::text])`),
	}
});

// M5.28 (P45, MSG-U17): read state per staffer per family message.
export const messageStaffReads = pgTable("message_staff_reads", {
	messageId: uuid("message_id").notNull(),
	staffId: uuid("staff_id").notNull(),
	readAt: timestamp("read_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		staffIdx: index("message_staff_reads_staff_idx").using("btree", table.staffId.asc().nullsLast().op("uuid_ops")),
		messageStaffReadsMessageIdFkey: foreignKey({
			columns: [table.messageId],
			foreignColumns: [messages.id],
			name: "message_staff_reads_message_id_fkey"
		}).onDelete("cascade"),
		messageStaffReadsStaffIdFkey: foreignKey({
			columns: [table.staffId],
			foreignColumns: [staff.id],
			name: "message_staff_reads_staff_id_fkey"
		}),
		messageStaffReadsPkey: primaryKey({ columns: [table.messageId, table.staffId], name: "message_staff_reads_pkey"}),
	}
});

// M5.53 (O-PORTAL-BADGES, her #132): when each staffer last looked at a portal screen, per campus.
export const staffSeen = pgTable("staff_seen", {
	staffId: uuid("staff_id").notNull(),
	screen: text().$type<StaffSeenScreen>().notNull(),
	location: text().$type<LocationKey>().notNull(),
	seenAt: timestamp("seen_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		staffSeenStaffIdFkey: foreignKey({
			columns: [table.staffId],
			foreignColumns: [staff.id],
			name: "staff_seen_staff_id_fkey"
		}).onDelete("cascade"),
		staffSeenLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "staff_seen_location_fkey"
		}),
		staffSeenPkey: primaryKey({ columns: [table.staffId, table.screen, table.location], name: "staff_seen_pkey"}),
		staffSeenScreenCheck: check("staff_seen_screen_check", sql`screen = ANY (ARRAY['bookings'::text, 'lodging'::text, 'lessons'::text])`),
	}
});

// M5.30 (P45, A1.2, A2 FL3): the claim on a staff message's one direct push.
export const messagePushes = pgTable("message_pushes", {
	messageId: uuid("message_id").primaryKey().notNull(),
	notificationId: uuid("notification_id"),
	claimedAt: timestamp("claimed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	ticketsOk: integer("tickets_ok"),
	ticketsError: integer("tickets_error"),
}, (table) => {
	return {
		messagePushesMessageIdFkey: foreignKey({
			columns: [table.messageId],
			foreignColumns: [messages.id],
			name: "message_pushes_message_id_fkey"
		}).onDelete("cascade"),
		messagePushesNotificationIdFkey: foreignKey({
			columns: [table.notificationId],
			foreignColumns: [notifications.id],
			name: "message_pushes_notification_id_fkey"
		}).onDelete("set null"),
	}
});

export const auditLog = pgTable("audit_log", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "audit_log_id_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	tableName: text("table_name").notNull(),
	rowPk: text("row_pk").notNull(),
	op: text().notNull(),
	before: jsonb().notNull(),
	actor: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	txid: bigint({ mode: "number" }).default(sql`txid_current()`).notNull(),
	at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		tableRowIdx: index("audit_log_table_row_idx").using("btree", table.tableName.asc().nullsLast().op("text_ops"), table.rowPk.asc().nullsLast().op("timestamptz_ops"), table.at.desc().nullsFirst().op("text_ops")),
	}
});

export const notificationDogs = pgTable("notification_dogs", {
	notificationId: uuid("notification_id").notNull(),
	dogId: uuid("dog_id").notNull(),
}, (table) => {
	return {
		notificationDogsNotificationIdFkey: foreignKey({
			columns: [table.notificationId],
			foreignColumns: [notifications.id],
			name: "notification_dogs_notification_id_fkey"
		}).onDelete("cascade"),
		notificationDogsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "notification_dogs_dog_id_fkey"
		}).onDelete("cascade"),
		notificationDogsPkey: primaryKey({ columns: [table.notificationId, table.dogId], name: "notification_dogs_pkey"}),
	}
});

export const threadDogs = pgTable("thread_dogs", {
	threadId: uuid("thread_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		threadDogsThreadIdFkey: foreignKey({
			columns: [table.threadId],
			foreignColumns: [threads.id],
			name: "thread_dogs_thread_id_fkey"
		}).onDelete("cascade"),
		threadDogsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "thread_dogs_dog_id_fkey"
		}).onDelete("cascade"),
		threadDogsPkey: primaryKey({ columns: [table.threadId, table.dogId], name: "thread_dogs_pkey"}),
	}
});

export const eventRsvpDogs = pgTable("event_rsvp_dogs", {
	rsvpId: uuid("rsvp_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		eventRsvpDogsRsvpIdFkey: foreignKey({
			columns: [table.rsvpId],
			foreignColumns: [eventRsvps.id],
			name: "event_rsvp_dogs_rsvp_id_fkey"
		}).onDelete("cascade"),
		eventRsvpDogsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "event_rsvp_dogs_dog_id_fkey"
		}).onDelete("cascade"),
		eventRsvpDogsPkey: primaryKey({ columns: [table.rsvpId, table.dogId], name: "event_rsvp_dogs_pkey"}),
	}
});

export const pendingRequestDogs = pgTable("pending_request_dogs", {
	requestId: uuid("request_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	isLead: boolean("is_lead").default(false).notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		pendingRequestDogsRequestIdFkey: foreignKey({
			columns: [table.requestId],
			foreignColumns: [pendingRequests.id],
			name: "pending_request_dogs_request_id_fkey"
		}).onDelete("cascade"),
		pendingRequestDogsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "pending_request_dogs_dog_id_fkey"
		}).onDelete("cascade"),
		pendingRequestDogsPkey: primaryKey({ columns: [table.requestId, table.dogId], name: "pending_request_dogs_pkey"}),
	}
});

export const pendingRequestPreferredDates = pgTable("pending_request_preferred_dates", {
	requestId: uuid("request_id").notNull(),
	ordinal: smallint().notNull(),
	preferredAt: timestamp("preferred_at", { withTimezone: true, mode: 'string' }).notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
}, (table) => {
	return {
		pendingRequestPreferredDatesRequestIdFkey: foreignKey({
			columns: [table.requestId],
			foreignColumns: [pendingRequests.id],
			name: "pending_request_preferred_dates_request_id_fkey"
		}).onDelete("cascade"),
		pendingRequestPreferredDatesPkey: primaryKey({ columns: [table.requestId, table.ordinal], name: "pending_request_preferred_dates_pkey"}),
	}
});

export const dayCapacity = pgTable("day_capacity", {
	location: text().$type<LocationKey>().notNull(),
	date: date().notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	capacityDogs: integer("capacity_dogs").notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedByStaffId: uuid("updated_by_staff_id"),
}, (table) => {
	return {
		dayCapacityLocationFkey: foreignKey({
			columns: [table.location],
			foreignColumns: [locations.slug],
			name: "day_capacity_location_fkey"
		}),
		dayCapacityUpdatedByStaffIdFkey: foreignKey({
			columns: [table.updatedByStaffId],
			foreignColumns: [staff.id],
			name: "day_capacity_updated_by_staff_id_fkey"
		}).onDelete("set null"),
		dayCapacityPkey: primaryKey({ columns: [table.location, table.date], name: "day_capacity_pkey"}),
		dayCapacityCapacityDogsCheck: check("day_capacity_capacity_dogs_check", sql`capacity_dogs >= 0`),
	}
});

export const bookingDogs = pgTable("booking_dogs", {
	bookingId: uuid("booking_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	isLead: boolean("is_lead").default(false).notNull(),
	expiredAt: timestamp("expired_at", { withTimezone: true, mode: 'string' }),
	// M5.04 (DAY-U43): her opt-in to that date's after-school session.
	afterSchool: boolean("after_school").default(false).notNull(),
}, (table) => {
	return {
		dogIdx: index("booking_dogs_dog_idx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops")),
		bookingDogsBookingIdFkey: foreignKey({
			columns: [table.bookingId],
			foreignColumns: [bookings.id],
			name: "booking_dogs_booking_id_fkey"
		}).onDelete("cascade"),
		bookingDogsDogIdFkey: foreignKey({
			columns: [table.dogId],
			foreignColumns: [dogs.id],
			name: "booking_dogs_dog_id_fkey"
		}).onDelete("cascade"),
		bookingDogsPkey: primaryKey({ columns: [table.bookingId, table.dogId], name: "booking_dogs_pkey"}),
	}
});

// M5.01 (DAY-U29, DAY-U33): the append-only check-in log. Fold by `seq`, never
// `created_at` (the transaction's start) or `id` (random).
export const checkinEvents = pgTable("checkin_events", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	seq: bigint({ mode: "number" }).generatedAlwaysAsIdentity({ name: "checkin_events_seq_seq", startWith: 1, increment: 1, minValue: 1, maxValue: 9223372036854775807, cache: 1 }),
	bookingId: uuid("booking_id").notNull(),
	dogId: uuid("dog_id").notNull(),
	kind: checkinEventKind().notNull(),
	at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
	byStaffId: uuid("by_staff_id").notNull(),
	undoesEventId: uuid("undoes_event_id"),
	trainingCompleted: boolean("training_completed"),
	reissueCredit: boolean("reissue_credit"),
	note: text(),
	lastSeenMoved: boolean("last_seen_moved").default(false).notNull(),
	lastSeenPrior: date("last_seen_prior"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => {
	return {
		shareSeqIdx: index("checkin_events_share_seq_idx").using("btree", table.bookingId.asc().nullsLast().op("uuid_ops"), table.dogId.asc().nullsLast().op("uuid_ops"), table.seq.asc().nullsLast().op("int8_ops")),
		dogIdx: index("checkin_events_dog_idx").using("btree", table.dogId.asc().nullsLast().op("uuid_ops")),
		// M5.02: one settling event per share.
		oneSettlingUidx: uniqueIndex("checkin_events_one_settling_uidx").using("btree", table.bookingId.asc().nullsLast().op("uuid_ops"), table.dogId.asc().nullsLast().op("uuid_ops")).where(sql`(kind = ANY (ARRAY['turn-away'::checkin_event_kind, 'sent-home'::checkin_event_kind, 'no-show'::checkin_event_kind]))`),
		checkinEventsByStaffIdFkey: foreignKey({
			columns: [table.byStaffId],
			foreignColumns: [staff.id],
			name: "checkin_events_by_staff_id_fkey"
		}),
		checkinEventsUndoesEventIdFkey: foreignKey({
			columns: [table.undoesEventId],
			foreignColumns: [table.id],
			name: "checkin_events_undoes_event_id_fkey"
		}),
		checkinEventsBookingIdDogIdFkey: foreignKey({
			columns: [table.bookingId, table.dogId],
			foreignColumns: [bookingDogs.bookingId, bookingDogs.dogId],
			name: "checkin_events_booking_id_dog_id_fkey"
		}).onDelete("cascade"),
		// M5.10 (P20 fix 1): the target of `credit_ledger_checkin_event_fkey`.
		checkinEventsShareKey: unique("checkin_events_share_key").on(table.id, table.bookingId, table.dogId),
	}
});
export const ownerCreditBalance = pgView("owner_credit_balance", {	ownerId: uuid("owner_id"),
	location: text().$type<LocationKey>(),
	mode: bookingMode(),
	tier: text().$type<CreditTier>(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	balance: bigint({ mode: "number" }),
}).as(sql`SELECT cl.owner_id, cl.location, cl.mode, cl.tier, COALESCE(sum(cl.delta), 0::bigint) AS balance FROM credit_ledger cl LEFT JOIN credit_ledger lot ON lot.id = cl.lot_id WHERE CASE WHEN cl.lot_id IS NOT NULL THEN lot_is_live(lot.expires_at) WHEN cl.delta > 0 THEN lot_is_live(cl.expires_at) ELSE true END GROUP BY cl.owner_id, cl.location, cl.mode, cl.tier`);