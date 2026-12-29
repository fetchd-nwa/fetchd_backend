import Fastify, { type FastifyInstance } from 'fastify';
import { env } from './env.js';
import { alarmForwardingHooks, isPagerInstalled } from './lib/observability.js';
import { registerAuth } from './auth/plugin.js';
import { registerCors } from './lib/cors.js';
import { registerAuthWebhook } from './routes/authWebhook.js';
import { registerAgreementsRoute } from './routes/agreements.js';
import { registerAnnouncementSignupsRoute } from './routes/announcementSignups.js';
import { registerAnnouncementsRoute } from './routes/announcements.js';
import { registerAvailabilityRoute } from './routes/availability.js';
import { registerBookingOrdersRoute } from './routes/bookingOrders.js';
import { registerBookingsRoute } from './routes/bookings.js';
import { registerCreditPackagesRoute } from './routes/creditPackages.js';
import { registerCreditsRoute } from './routes/credits.js';
import { registerDogsRoute } from './routes/dogs.js';
import { registerEnrollmentsRoute } from './routes/enrollments.js';
import { registerEventsRoute } from './routes/events.js';
import { registerDeviceTokensRoute } from './routes/device-tokens.js';
import { registerGroupClassesRoute } from './routes/groupClasses.js';
import { registerHealthRoute } from './routes/health.js';
import { registerHealthWatchdogRoute } from './routes/healthWatchdog.js';
import { registerInvoicesRoute } from './routes/invoices.js';
import { registerMediaRoute } from './routes/media.js';
import { registerMeRoute } from './routes/me.js';
import { registerNotificationsRoute } from './routes/notifications.js';
import { registerPaymentMethodsRoute } from './routes/paymentMethods.js';
import { registerRatesRoute } from './routes/rates.js';
import { registerReportsRoute } from './routes/reports.js';
import { registerRequestConfirmRoute } from './routes/requestConfirm.js';
import { registerRequestsRoute } from './routes/requests.js';
import { registerRequiredVaccinesRoute } from './routes/requiredVaccines.js';
import { registerSettingsRoute } from './routes/settings.js';
import { registerTrainersRoute } from './routes/trainers.js';
import { registerStaffAlumniRoute } from './routes/staffAlumni.js';
import { registerStaffAnnouncementsRoute } from './routes/staffAnnouncements.js';
import { registerStaffBookingOrdersRoute } from './routes/staffBookingOrders.js';
import { registerStaffBookingsRoute } from './routes/staffBookings.js';
import { registerStaffCheckinRoute } from './routes/staffCheckin.js';
import { registerStaffDayCapacityRoute } from './routes/staffDayCapacity.js';
import { registerStaffCreditPackagesRoute } from './routes/staffCreditPackages.js';
import { registerStaffCreditsRoute } from './routes/staffCredits.js';
import { registerStaffGroupClassesRoute } from './routes/staffGroupClasses.js';
import { registerStaffInvoicesRoute } from './routes/staffInvoices.js';
import { registerStaffOrdersRoute } from './routes/staffOrders.js';
import { registerStaffOwnersRoute } from './routes/staffOwners.js';
import { registerStaffDogsRoute } from './routes/staffDogs.js';
import { registerStaffRatesRoute } from './routes/staffRates.js';
import { registerStaffRefundsRoute } from './routes/staffRefunds.js';
import { registerStaffReportsRoute } from './routes/staffReports.js';
import { registerStaffRequestsRoute } from './routes/staffRequests.js';
import { registerStaffSeenRoute } from './routes/staffSeen.js';
import { registerStaffServiceBookingsRoute } from './routes/staffServiceBookings.js';
import { registerStaffSettingsRoute } from './routes/staffSettings.js';
import { registerStaffThreadsRoute } from './routes/staffThreads.js';
import { registerStripeWebhookRoute } from './routes/stripeWebhook.js';
import { registerThreadsRoute } from './routes/threads.js';
import { registerUploadsSignRoute } from './routes/uploadsSign.js';
import { registerVetsRoute } from './routes/vets.js';
import { registerWelcomeDogsRoute } from './routes/welcomeDogs.js';
import { registerWorkersTickRoute } from './routes/workersTick.js';
import { deliveredAckSink } from './realtime/delivered.js';
import { messageElementFromGet } from './realtime/messageElement.js';
import { decorateRealtime, registerRealtimeRoute } from './realtime/server.js';
import { defaultR2Client } from './lib/r2.js';
import { refuseNul } from './lib/refuseNul.js';

/**
 * Builds the Fastify app and registers routes. Kept separate from the boot
 * entrypoint (`index.ts`) so it can be constructed without listening — the
 * shape contract tests on Day 4 will use `app.inject()` against this factory.
 */
export function buildApp(): FastifyInstance {
  // D20-A3 §A3.2: `initObservability()` in `index.ts` was a bare statement in
  // a file no test can reach — delete it and production runs with `SENTRY_DSN`
  // set, `env.ts`'s guard satisfied, `/health` green, and every money alarm
  // going nowhere. Round 6 closed that exact class by making the omission a
  // compile error; `buildApp()` is called from ~100 test sites, so this is the
  // boot-failure form instead. Production without a pager does not serve.
  if (env.NODE_ENV === 'production' && !isPagerInstalled()) {
    throw new Error(
      'refusing to build the production app: no pager is installed. ' +
        'initObservability() must run before buildApp() (see src/index.ts) — without it ' +
        'captureAlarm is a no-op and every money alarm (SURPLUS REFUND, LOST HOLD, ' +
        'abandoned refunds) reaches nobody, exactly as on 2026-08-24.',
    );
  }

  const app = Fastify({
    // Day-20: `hooks` taps the log at pino level ≥ 50 and forwards to the
    // pager (`lib/observability.ts`). Child loggers inherit it, so every
    // `request.log.error` — including the worker alarms the tick route hands
    // `request.log` — pages without any route or worker knowing this exists.
    logger: { level: env.LOG_LEVEL, hooks: alarmForwardingHooks() },
    disableRequestLogging: false,
  });

  // D20-A5.5 I — the sibling of `env.ts`'s `LOG_LEVEL=fatal` refusal, and the
  // reason it is code rather than a comment. Fastify's per-route `logLevel`
  // demotes ONE route's logger independently of `LOG_LEVEL`, so
  // `app.route({ logLevel: 'fatal' })` makes the pager tap see nothing on that
  // route while the env guard stays satisfied (executed). That hole used to be
  // closed by a claim — "no route in this repo sets it" — established by a
  // SEARCH, which is the one thing this repo has ruled cannot establish an
  // absence. Three lines make it total: every route registered on this app or
  // any child of it passes through here, at build time for the root instance
  // and at `ready()` for an encapsulated plugin, and a route that demotes its
  // own logger does not get to exist.
  //
  // The emptiness check is not defensive padding: Fastify 5.8.5 stamps
  // `logLevel: ''` on EVERY route it registers (verified against the installed
  // runtime, not the types), so a bare `!== undefined` would refuse every route
  // in the app. A test registers a normal route beside the refused one for
  // exactly that reason.
  app.addHook('onRoute', (route) => {
    if (typeof route.logLevel === 'string' && route.logLevel.length > 0) {
      throw new Error(
        `route ${route.method as string} ${route.url} sets logLevel='${route.logLevel}': ` +
          'a per-route log level silences the Day-20 pager tap on that route while ' +
          "env.ts's LOG_LEVEL guard still reads satisfied. If this route genuinely needs " +
          'it, the alarm channel is what you are changing — say so in a design first.',
      );
    }
  });

  // The NUL sweep (O-ANNOUNCE-FIXES S6, wire 9.3.0-pre.10; `lib/refuseNul.ts`): a U+0000 anywhere
  // in a request's body, query or path is 400 `bad_request` naming where, on every route of this
  // app, today's and tomorrow's. A `preValidation` hook, so it answers before auth (a preHandler)
  // and before any handler writes. Added before any route, so every route, a child scope's
  // included, carries it. A route opts out only by `config: { nulGuard: false }` (five do).
  app.addHook('preValidation', refuseNul);

  // Auth first: it decorates `request.principal` and installs the one
  // ApiError→HTTP mapper every route relies on.
  registerAuth(app);
  // CORS before any route: the staff portal's preflights are answered here,
  // and the allow header rides every response to an allow-listed origin —
  // a 401/403 included, or the browser hides the refusal from the portal.
  registerCors(app, env.PORTAL_ORIGIN);
  // 9.2.0 (pass 3 item 5, MB27 Q6): the live channel's hub, before any route, so a publishing
  // route reads its bus at registration and throws there if it is missing, never a silent
  // no-op at request time. The ack sink is the *Delivered* stamp (no default: memory "prove the
  // alarm channel"); the `message.created` element is the GETs' own, on the routes' R2 client.
  // `GET /realtime` itself is registered last, below.
  decorateRealtime(app, {
    onAck: deliveredAckSink,
    messageElement: messageElementFromGet(defaultR2Client),
  });
  registerHealthRoute(app); // [public] — no auth guard
  registerHealthWatchdogRoute(app); // [public] — Day-20 scheduler + pager watchdog; NOT /health
  registerWelcomeDogsRoute(app); // [public] — pre-login welcome gallery
  registerAuthWebhook(app); // [public, signed] — own raw-body scope
  registerStripeWebhookRoute(app); // [public, signed] — Day-15; own raw-body scope
  registerMeRoute(app); // [auth]
  registerDogsRoute(app); // [auth]
  registerVetsRoute(app); // [auth]
  registerRequiredVaccinesRoute(app); // [auth]
  registerAgreementsRoute(app); // [auth]
  registerBookingsRoute(app); // [auth]
  registerBookingOrdersRoute(app); // [owner] — a whole Confirm, all or none; its check (9.1.0)
  registerEnrollmentsRoute(app); // [auth] — group-class enrollment (owner-only)
  registerAvailabilityRoute(app); // [auth] — catalog (owner + staff)
  registerCreditsRoute(app); // [auth] — owner-only (per-dog)
  registerCreditPackagesRoute(app); // [auth] — catalog (owner + staff)
  registerRatesRoute(app); // [auth] — catalog (owner + staff)
  registerRequestsRoute(app); // [auth] — owner-only
  registerTrainersRoute(app); // [auth] — catalog (owner + staff): the lesson and B&T trainers (9.0.0)
  registerSettingsRoute(app); // [auth] — the owner settings document (2.0.0), read from pg every call
  registerStaffRequestsRoute(app); // [staff] — Day-12 portal verb 1 (approve / deny) + Day-19 queue
  registerStaffServiceBookingsRoute(app); // [staff] — the booked lessons and stays, read only (9.0.0)
  registerStaffDayCapacityRoute(app); // [staff] — PUT/DELETE one date's cap (4.0.0-lg3.1)
  registerStaffCreditPackagesRoute(app); // [staff] — a catalog row's expiry window (CRED-U08)
  registerStaffCreditsRoute(app); // [staff] — an owner's pools, hand edits, a lot's date (CRED-U14, CRED-U15)
  registerStaffRefundsRoute(app); // [staff] — the refund proposal, the refund, Retry to card, Returned (S35, wire 6.0.0)
  registerStaffSettingsRoute(app); // [staff] — GET/PATCH /staff/settings/:domain[/:location] (2.0.0)
  registerStaffAlumniRoute(app); // [staff] — §J.3 completed-programs record + alumni-flag clear
  registerStaffInvoicesRoute(app); // [staff] — GET /staff/invoices/:id (2.0.0)
  registerStaffOrdersRoute(app); // [staff] — pending-payments list + *Cancel order* (4.0.0-lg3.2)
  registerStaffOwnersRoute(app); // [staff] — owner picker + STAFF-U13 billing reads (2.0.0)
  registerStaffRatesRoute(app); // [staff] — per-location service-rate editor (2026-06-20)
  registerStaffDogsRoute(app); // [staff] — Day-19b portal dog directory (name resolution)
  registerStaffBookingsRoute(app); // [staff] — Day-19 portal verb 4 (confirm / cancel / one dog)
  registerStaffBookingOrdersRoute(app); // [staff] — book and change day sessions for a family, no Stripe (items 85 and 60, 9.3.0-pre.6)
  registerStaffCheckinRoute(app); // [staff] — the check-in board and its verbs (6.0.0-lg5.1)
  registerStaffThreadsRoute(app); // [staff] — Day-19 portal verb 3 (thread queue + staff reply)
  registerStaffSeenRoute(app); // [staff] — a look at Bookings, Lodging or Lessons clears its badge (her #132)
  registerStaffReportsRoute(app); // [staff] — Day-19 portal verb 2 (report authoring)
  registerStaffAnnouncementsRoute(app); // [staff] — create, edit, pin, delete announcements (item 82)
  registerGroupClassesRoute(app); // [auth] — catalogs (owner+staff); eligibility owner-only
  registerStaffGroupClassesRoute(app); // [staff] — a run's weeks, one week's save, attendance (her #110; item 110 Slice 2)
  registerReportsRoute(app); // [auth] — owner-only (scoped via dog FK)
  registerThreadsRoute(app); // [auth] — owner-only
  registerEventsRoute(app); // [auth] — catalog reads (owner+staff); rsvps owner-only
  registerNotificationsRoute(app); // [auth] — owner-only
  registerAnnouncementsRoute(app); // [auth] — catalog (owner + staff)
  registerAnnouncementSignupsRoute(app); // [auth] — family sign-up (item 66)
  registerPaymentMethodsRoute(app); // [auth] — owner-only
  registerDeviceTokensRoute(app); // [auth] — owner-only (Day-18c push registration)
  registerInvoicesRoute(app); // [auth, $] — Day-15 invoice settlement
  registerRequestConfirmRoute(app); // [auth] — the family's Board & Train yes; moves $0 (9.0.0)
  registerUploadsSignRoute(app); // [auth] — Day-17 presigned R2 PUT
  registerMediaRoute(app); // [auth] — Day-17 register/read/soft-expire media
  registerWorkersTickRoute(app); // [public, signed] — Day-16 scheduler trigger
  registerRealtimeRoute(app); // [owner|staff] — GET /realtime, the live channel (9.2.0); auth is its first frame

  return app;
}
