import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST = 'true';
process.env.FIREBASE_PROJECT_ID = 'demo-nineties-shots-finance';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.ADMIN_INITIAL_PASSWORD = 'LocalEmulatorTestOnly2026!';
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nineties-finance-test-'));
process.env.DB_FILE_PATH = path.join(tempDir, 'db.json');

async function main() {
  const [{ Database }, firebaseApp, firestoreModule, httpErrors, corsModule, publicProtection, storageService] = await Promise.all([
    import('../src/server/db'),
    import('firebase-admin/app'),
    import('firebase-admin/firestore'),
    import('../src/server/httpErrors'),
    import('../src/server/cors'),
    import('../src/server/publicProtection'),
    import('../src/server/storageService')
  ]);
  // Public endpoint protection: bounded input validation and per-IP limits.
  assert.equal(publicProtection.readBoundedString('  Portrait  ', 'Shoot type', 20), 'Portrait');
  assert.throws(() => publicProtection.readBoundedString(42, 'Full name', 20), /must be text/);
  assert.throws(() => publicProtection.readBoundedString('x'.repeat(21), 'Full name', 20), /too long/);
  const limiter = publicProtection.createPublicRateLimiter(2, 60_000, 'limited');
  const limiterResponse = () => ({
    statusCode: 200, headers: {} as Record<string, string>, body: null as any,
    setHeader(name: string, value: string) { this.headers[name] = value; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; }
  });
  let nextCalls = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response: any = limiterResponse();
    limiter({ ip: '198.51.100.10', socket: {} } as any, response, () => { nextCalls += 1; });
    if (attempt < 2) assert.equal(response.statusCode, 200);
    else {
      assert.equal(response.statusCode, 429, 'public limiter must reject requests beyond the configured threshold');
      assert.ok(Number(response.headers['Retry-After']) > 0);
    }
  }
  assert.equal(nextCalls, 2);
  const otherIpResponse: any = limiterResponse();
  limiter({ ip: '198.51.100.11', socket: {} } as any, otherIpResponse, () => { nextCalls += 1; });
  assert.equal(otherIpResponse.statusCode, 200, 'rate limits must be isolated by client IP');

  // Cloudinary must require all three explicit server-side credentials.
  const cloudEnv = {
    name: process.env.CLOUDINARY_CLOUD_NAME,
    key: process.env.CLOUDINARY_API_KEY,
    secret: process.env.CLOUDINARY_API_SECRET
  };
  delete process.env.CLOUDINARY_CLOUD_NAME;
  process.env.CLOUDINARY_API_KEY = 'test-key';
  process.env.CLOUDINARY_API_SECRET = 'test-secret';
  assert.equal(storageService.getCloudinaryConfig().isConfigured, false, 'missing cloud name must not fall back to a hardcoded value');
  process.env.CLOUDINARY_CLOUD_NAME = ' test-cloud ';
  assert.equal(storageService.getCloudinaryConfig().cloudName, 'test-cloud');
  assert.equal(storageService.getCloudinaryConfig().isConfigured, true);

  // Exercise signed upload success and provider failure without making network calls
  // or using real Cloudinary credentials.
  const originalFetch = globalThis.fetch;
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  process.env.CLOUDINARY_API_KEY = 'test-key';
  process.env.CLOUDINARY_API_SECRET = 'test-secret';
  const testImage = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(20)]);
  try {
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        secure_url: 'https://res.cloudinary.com/test-cloud/image/upload/test.jpg',
        public_id: 'nineties-shots/portfolio/test'
      })
    } as Response)) as typeof fetch;
    const uploaded = await storageService.uploadPortfolioImage(testImage, 'test.jpg', 'image/jpeg');
    assert.equal(uploaded.storageProvider, 'cloudinary');
    assert.match(uploaded.url, /^https:\/\/res\.cloudinary\.com\//);

    globalThis.fetch = (async () => ({
      ok: false,
      statusText: 'simulated provider rejection',
      json: async () => ({ error: { message: 'simulated provider rejection' } })
    } as Response)) as typeof fetch;
    await assert.rejects(
      () => storageService.uploadPortfolioImage(testImage, 'test.jpg', 'image/jpeg'),
      /simulated provider rejection/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  if (cloudEnv.name === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = cloudEnv.name;
  if (cloudEnv.key === undefined) delete process.env.CLOUDINARY_API_KEY; else process.env.CLOUDINARY_API_KEY = cloudEnv.key;
  if (cloudEnv.secret === undefined) delete process.env.CLOUDINARY_API_SECRET; else process.env.CLOUDINARY_API_SECRET = cloudEnv.secret;

  const database = new Database();
  try {
    await database.init();
    assert.equal(await database.isHealthy(), true, 'Firestore emulator should be healthy');

    const storageErrorResponse: any = {
      statusCode: 0,
      body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(storageErrorResponse, { code: 'STORAGE_UNAVAILABLE' }, 'fallback');
    assert.equal(storageErrorResponse.statusCode, 503, 'storage failures must map to HTTP 503');
    assert.equal(storageErrorResponse.body.error, 'STORAGE_UNAVAILABLE');
    const identityConflictResponse: any = {
      statusCode: 0, body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(identityConflictResponse, { code: 'CLIENT_IDENTITY_CONFLICT' }, 'fallback');
    assert.equal(identityConflictResponse.statusCode, 409, 'ambiguous client identity must return HTTP 409');
    assert.equal(identityConflictResponse.body.error, 'CLIENT_IDENTITY_CONFLICT');
    const legacyLinkResponse: any = {
      statusCode: 0, body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(legacyLinkResponse, { code: 'CLIENT_LINK_REVIEW_REQUIRED' }, 'fallback');
    assert.equal(legacyLinkResponse.statusCode, 409, 'legacy client-link review must return HTTP 409');
    assert.equal(legacyLinkResponse.body.error, 'CLIENT_LINK_REVIEW_REQUIRED');

    const oversizedBodyResponse: any = {
      statusCode: 0, body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(oversizedBodyResponse, { type: 'entity.too.large', status: 413 }, 'fallback');
    assert.equal(oversizedBodyResponse.statusCode, 413, 'oversized JSON bodies must return HTTP 413');
    assert.equal(oversizedBodyResponse.body.error, 'PAYLOAD_TOO_LARGE');
    const malformedJsonResponse: any = {
      statusCode: 0, body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(malformedJsonResponse, { type: 'entity.parse.failed', status: 400 }, 'fallback');
    assert.equal(malformedJsonResponse.statusCode, 400, 'malformed JSON must return HTTP 400');
    assert.equal(malformedJsonResponse.body.error, 'INVALID_JSON');
    const genericErrorResponse: any = {
      statusCode: 0,
      body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    httpErrors.sendStorageAwareError(genericErrorResponse, new Error('unexpected'), 'fallback');
    assert.equal(genericErrorResponse.statusCode, 500, 'unexpected failures must remain HTTP 500');

    const cors = corsModule.createCorsMiddleware('https://nineties.example', true);
    const allowedCorsResponse: any = {
      headers: {}, statusCode: 0, ended: false,
      setHeader(name: string, value: string) { this.headers[name] = value; },
      status(code: number) { this.statusCode = code; return this; },
      end() { this.ended = true; return this; }
    };
    let allowedCorsNext = false;
    cors({ headers: { origin: 'https://nineties.example' }, method: 'OPTIONS' } as any, allowedCorsResponse, () => { allowedCorsNext = true; });
    assert.equal(allowedCorsResponse.statusCode, 204, 'approved CORS preflight must return 204');
    assert.equal(allowedCorsResponse.headers['Access-Control-Allow-Origin'], 'https://nineties.example');
    assert.equal(allowedCorsNext, false, 'preflight must end without entering API routes');

    const blockedCorsResponse: any = {
      statusCode: 0, body: null,
      setHeader() {},
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; }
    };
    cors({ headers: { origin: 'https://unapproved.example' }, method: 'POST' } as any, blockedCorsResponse, () => {});
    assert.equal(blockedCorsResponse.statusCode, 403, 'unapproved production origins must be rejected');
    assert.equal(blockedCorsResponse.body.error, 'ORIGIN_NOT_ALLOWED');



    // A failed conversion must not persist a newly-created client outside the
    // booking transaction.
    await assert.rejects(
      () => database.createBooking({
        inquiryId: 'missing-inquiry-for-rollback-test',
        clientName: 'Orphan Prevention Client',
        clientEmail: 'orphan-prevention@example.invalid',
        clientPhone: '+233200000099',
        serviceTitle: 'Must not commit',
        date: '2026-12-24',
        quoteAmount: 100
      }, 'ci-test'),
      (error: any) => error?.code === 'RECORD_NOT_FOUND'
    );
    assert.equal(
      (await database.getClients('orphan-prevention@example.invalid')).length,
      0,
      'failed booking transaction must not leave an orphan client'
    );

    const inquiry = await database.createInquiry({
      fullName: 'Finance Test Client',
      email: 'finance-test@example.invalid',
      phoneOrWhatsapp: '+233200000001',
      shootType: 'Portrait',
      preferredDate: '2026-12-20',
      location: 'Accra',
      budgetRange: 'GH₵100',
      message: 'Automated Firestore transaction test'
    });

    const clientsAfterInquiry = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterInquiry.length, 1);
    assert.equal(clientsAfterInquiry[0].inquiriesCount, 1, 'inquiry and client inquiry count must commit together');

    const booking = await database.createBooking({
      inquiryId: inquiry.id,
      clientName: inquiry.clientName,
      clientEmail: inquiry.email,
      clientPhone: inquiry.phone,
      serviceTitle: 'Portrait',
      date: '2026-12-20',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    assert.equal(booking.totalPaid, 0, 'new bookings must start with no payments');
    assert.equal(booking.paymentStatus, 'Unpaid');

    const clientsAfterCreate = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterCreate.length, 1);
    assert.equal(clientsAfterCreate[0].bookingsCount, 1);
    assert.equal(clientsAfterCreate[0].totalRevenue, 0);

    const editedClient = await database.updateClient(clientsAfterCreate[0].id, {
      notes: 'Profile reviewed',
      totalRevenue: 999999,
      bookingsCount: 999
    } as any, 'ci-test');
    assert.equal(editedClient?.notes, 'Profile reviewed');
    assert.equal(editedClient?.totalRevenue, 0, 'profile edits must not overwrite financial totals');
    assert.equal(editedClient?.bookingsCount, 1, 'profile edits must not overwrite booking counts');

    await assert.rejects(
      () => database.createBooking({
        inquiryId: inquiry.id,
        clientName: inquiry.clientName,
        clientEmail: inquiry.email,
        clientPhone: inquiry.phone,
        serviceTitle: 'Duplicate conversion',
        date: '2026-12-20',
        quoteAmount: 100
      }, 'ci-test'),
      (error: any) => error?.code === 'DUPLICATE_CONVERSION'
    );
    await assert.rejects(
      () => database.createBooking({
        clientName: 'Invalid initial payment',
        clientEmail: 'invalid-initial@example.invalid',
        clientPhone: '+233200000099',
        serviceTitle: 'Initial payment must be separate',
        date: '2026-12-20',
        quoteAmount: 100,
        depositAmount: 10
      }, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'booking creation must not accept embedded payment amounts'
    );
    await assert.rejects(
      () => database.deleteInquiry(inquiry.id, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'a converted inquiry must remain linked to its booking history'
    );

    const secondInquiry = await database.createInquiry({
      fullName: 'Second Finance Client',
      email: 'second-finance@example.invalid',
      phoneOrWhatsapp: '+233200000007',
      shootType: 'Lifestyle',
      preferredDate: '2026-12-21',
      location: 'Accra',
      budgetRange: 'GH₵200',
      message: 'Identity uniqueness regression test'
    });
    const secondClient = (await database.getClients('second-finance@example.invalid'))[0];
    await assert.rejects(
      () => database.updateClient(secondClient.id, { email: inquiry.email }, 'ci-test'),
      (error: any) => error?.code === 'CLIENT_IDENTITY_CONFLICT',
      'client profile updates must not claim another client email'
    );

    await assert.rejects(
      () => database.updateBooking(booking.id, { depositAmount: 50 } as any, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'booking payment totals cannot be edited directly'
    );
    await assert.rejects(
      () => database.updateBooking(booking.id, { refundAmount: 5 } as any, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'refund totals cannot be edited directly'
    );

    const paymentOne = await database.recordBookingPayment(booking.id, {
      amount: 50, component: 'deposit', eventDate: '2026-12-20',
      paymentMethod: 'Mobile Money', reference: 'MOMO-TEST-001', idempotencyKey: 'finance-payment-001'
    }, 'ci-test');
    assert.equal(paymentOne.eventType, 'payment');
    const paymentRetry = await database.recordBookingPayment(booking.id, {
      amount: 50, component: 'deposit', eventDate: '2026-12-20',
      paymentMethod: 'Mobile Money', reference: 'MOMO-TEST-001', idempotencyKey: 'finance-payment-001'
    }, 'ci-test');
    assert.equal(paymentRetry.id, paymentOne.id, 'retrying the same idempotency key must not duplicate a payment');
    await database.recordBookingPayment(booking.id, {
      amount: 10, component: 'additional_payment', eventDate: '2026-12-20',
      paymentMethod: 'Cash', idempotencyKey: 'finance-payment-002'
    }, 'ci-test');
    let updated = await database.updateBooking(booking.id, { bookingStatus: 'Completed' }, 'ci-test');
    assert.ok(updated);
    assert.equal(updated.totalPaid, 60);
    assert.equal(updated.paymentStatus, 'Partially Paid');
    assert.equal(updated.bookingStatus, 'Completed');
    const clientsAfterUpdate = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterUpdate[0].totalRevenue, 60);
    assert.equal(clientsAfterUpdate[0].completedShootsCount, 1);

    const refund = await database.recordBookingRefund(booking.id, {
      amount: 5, eventDate: '2026-12-21', paymentMethod: 'Mobile Money',
      reference: 'REFUND-TEST-001', idempotencyKey: 'finance-refund-001'
    }, 'ci-test');
    assert.equal(refund.eventType, 'refund');
    updated = (await database.getBookingById(booking.id))!;
    assert.equal(updated.totalPaid, 55, 'refund event must reduce net booking collections');
    assert.equal(updated.paymentStatus, 'Partially Paid');
    let clientAfterRefund = await database.getClients('finance-test@example.invalid');
    assert.equal(clientAfterRefund[0].totalRevenue, 55, 'refund event must reduce client lifetime revenue');
    await assert.rejects(
      () => database.recordBookingRefund(booking.id, {
        amount: 1000, eventDate: '2026-12-22', paymentMethod: 'Cash', idempotencyKey: 'finance-refund-invalid'
      }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'refunds must not exceed the remaining amount collected'
    );
    assert.equal((await database.getFinancialEvents()).filter(event => event.bookingId === booking.id).length, 3,
      'payment retries must be idempotent and each valid payment/refund must be recorded once');

    await database.createBooking({
      clientName: 'Cancelled Test Client',
      clientEmail: 'cancelled-test@example.invalid',
      clientPhone: '+233200000002',
      serviceTitle: 'Cancelled unpaid booking',
      date: '2026-12-22',
      quoteAmount: 100,
      bookingStatus: 'Cancelled'
    }, 'ci-test');
    await database.createBooking({
      clientName: 'Cancelled Deposit Client',
      clientEmail: 'cancelled-deposit@example.invalid',
      clientPhone: '+233200000003',
      serviceTitle: 'Cancelled booking with retained deposit',
      date: '2026-12-23',
      quoteAmount: 100,
      bookingStatus: 'Cancelled'
    }, 'ci-test');
    await database.createBooking({
      clientName: 'Cancelled Refunded Client',
      clientEmail: 'cancelled-refunded@example.invalid',
      clientPhone: '+233200000006',
      serviceTitle: 'Cancelled booking with partial refund',
      date: '2026-12-26',
      quoteAmount: 100,
      bookingStatus: 'Cancelled'
    }, 'ci-test');

    const cancelledDeposit = (await database.getBookings()).find(item => item.clientEmail === 'cancelled-deposit@example.invalid')!;
    await database.recordBookingPayment(cancelledDeposit.id, { amount: 20, component: 'deposit', eventDate: '2026-12-23', paymentMethod: 'Cash', idempotencyKey: 'cancelled-deposit-pay' }, 'ci-test');
    const cancelledRefunded = (await database.getBookings()).find(item => item.clientEmail === 'cancelled-refunded@example.invalid')!;
    await database.recordBookingPayment(cancelledRefunded.id, { amount: 20, component: 'deposit', eventDate: '2026-12-26', paymentMethod: 'Cash', idempotencyKey: 'cancelled-refunded-pay' }, 'ci-test');
    await database.recordBookingRefund(cancelledRefunded.id, { amount: 5, eventDate: '2026-12-27', paymentMethod: 'Cash', idempotencyKey: 'cancelled-refunded-refund' }, 'ci-test');
    await database.createBooking({
      clientName: 'Unpaid Receivable Client',
      clientEmail: 'unpaid-receivable@example.invalid',
      clientPhone: '+233200000004',
      serviceTitle: 'Unpaid active booking',
      date: '2026-12-24',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    const overpaidBooking = await database.createBooking({
      clientName: 'Overpaid Client',
      clientEmail: 'overpaid-client@example.invalid',
      clientPhone: '+233200000005',
      serviceTitle: 'Overpaid active booking',
      date: '2026-12-25',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    await database.recordBookingPayment(overpaidBooking.id, {
      amount: 150, component: 'deposit', eventDate: '2026-12-25', paymentMethod: 'Bank Transfer', idempotencyKey: 'overpaid-booking-pay'
    }, 'ci-test');

    const dashboardStats = await database.getDashboardStats();
    assert.equal(dashboardStats.totalRevenue, 335, 'active quotes and net retained cancelled payments contribute to total revenue');
    assert.equal(dashboardStats.paidRevenue, 240, 'paid revenue is net of refunds, including cancelled bookings');
    assert.equal(dashboardStats.outstandingRevenue, 145, 'receivables are summed per booking; cancelled unpaid quotes and overpayments do not distort them');

    const financeOverview = await database.getFinanceOverview('all');
    assert.equal(financeOverview.totalRevenue, 240, 'finance overview must recognize net retained payments across active and cancelled bookings');
    assert.equal(financeOverview.outstandingPayments, 145, 'finance overview must exclude cancelled receivables and isolate per-booking balances');
    assert.equal(financeOverview.paidBookingsCount, 2, 'cancelled bookings must not inflate active paid-booking counts');
    assert.equal(financeOverview.totalBookingsCount, 3, 'cancelled bookings must not inflate active booking counts');
    assert.equal(financeOverview.depositRevenue, 240, 'deposit reporting must retain gross deposits separately from refunds');
    assert.equal(financeOverview.additionalPaymentRevenue, 10);
    assert.equal(financeOverview.refundedTotal, 10, 'refund reporting must include refunds on cancelled bookings');

    const eventTransactions = await database.getFinancialTransactions();
    assert.ok(eventTransactions.some(item => item.id === paymentOne.id && item.date === '2026-12-20' && item.paymentMethod === 'Mobile Money'),
      'transaction history must use the recorded payment date and actual method');
    assert.ok(eventTransactions.some(item => item.id === refund.id && item.date === '2026-12-21' && item.amount === -5),
      'refund transaction must be represented as a dated negative cash movement');
    const refundDayTransactions = await database.getFinancialTransactions({ startDate: '2026-12-21', endDate: '2026-12-21' });
    assert.deepEqual(refundDayTransactions.filter(item => item.bookingId === booking.id).map(item => item.id), [refund.id],
      'date filters must use the actual refund date rather than the booking date');


    const financeAnalytics = await database.getFinanceAnalytics('all');
    assert.equal(financeAnalytics.refundedTotal, 10, 'analytics must expose refunds separately');
    const grossComponents = financeAnalytics.incomeComponents.reduce((sum, component) => sum + component.value, 0);
    assert.equal(grossComponents, 250, 'payment components must remain gross of refunds');
    const paidCollections = financeAnalytics.paidVsOutstanding.find(item => item.name === 'Paid Collections');
    assert.equal(paidCollections?.value, 240, 'paid collections must remain net of refunds');
    assert.equal(grossComponents - financeAnalytics.refundedTotal, paidCollections?.value, 'gross payments less refunds must reconcile to net collections');

    await assert.rejects(
      () => database.recordBookingRefund(booking.id, { amount: 1000, eventDate: '2026-12-22', paymentMethod: 'Cash', idempotencyKey: 'finance-refund-too-large' }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
    );
    const unchanged = await database.getBookingById(booking.id);
    assert.equal(unchanged?.totalPaid, 55, 'invalid refund must not alter the previously recorded net payment');

    const reversalBooking = await database.createBooking({
      clientName: 'Payment Reversal Client',
      clientEmail: 'payment-reversal@example.invalid',
      clientPhone: '+233200000079',
      serviceTitle: 'Payment reversal test',
      date: '2026-12-30',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    const reversiblePayment = await database.recordBookingPayment(reversalBooking.id, {
      amount: 80, component: 'deposit', eventDate: '2026-12-30',
      paymentMethod: 'Mobile Money', idempotencyKey: 'payment-reversal-source'
    }, 'ci-test');
    const paymentReversal = await database.recordBookingPaymentReversal(reversalBooking.id, {
      relatedEventId: reversiblePayment.id, amount: 20, eventDate: '2026-12-30',
      reason: 'Corrected a duplicate amount entered in error', idempotencyKey: 'payment-reversal-001'
    }, 'ci-test');
    const paymentReversalRetry = await database.recordBookingPaymentReversal(reversalBooking.id, {
      relatedEventId: reversiblePayment.id, amount: 20, eventDate: '2026-12-30',
      reason: 'Corrected a duplicate amount entered in error', idempotencyKey: 'payment-reversal-001'
    }, 'ci-test');
    assert.equal(paymentReversalRetry.id, paymentReversal.id, 'payment reversals must be idempotent');
    assert.equal((await database.getBookingById(reversalBooking.id))?.totalPaid, 60,
      'payment reversal must reduce booking net collections');
    assert.equal((await database.getClients('payment-reversal@example.invalid'))[0].totalRevenue, 60,
      'payment reversal must reduce client lifetime revenue');
    await assert.rejects(
      () => database.recordBookingPaymentReversal(reversalBooking.id, {
        relatedEventId: reversiblePayment.id, amount: 70, eventDate: '2026-12-31',
        reason: 'Attempt to reverse more than remains', idempotencyKey: 'payment-reversal-too-large'
      }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'reversals must not exceed the unreversed source payment'
    );
    assert.ok((await database.getFinancialTransactions()).some(item => item.id === paymentReversal.id && item.type === 'adjustment' && item.amount === -20),
      'payment reversals must appear as distinct negative adjustment entries');
    await assert.rejects(
      () => database.recordBookingPaymentReversal(booking.id, {
        relatedEventId: paymentOne.id, amount: 1, eventDate: '2026-12-31',
        reason: 'Refund allocation is ambiguous', idempotencyKey: 'payment-reversal-after-refund'
      }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'payment reversals must be blocked when prior refunds are not allocated to individual payments'
    );




    // Legacy booking aggregates must be imported as undated opening balances
    // when a new event is first recorded; do not invent a historical payment date.
    const revenueBeforeLegacyFixture = (await database.getFinanceOverview('all')).totalRevenue;
    const legacyBooking = await database.createBooking({
      clientName: 'Legacy Balance Client',
      clientEmail: 'legacy-balance@example.invalid',
      clientPhone: '+233200000077',
      serviceTitle: 'Legacy balance migration test',
      date: '2026-11-01',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    const firestoreForLegacy = firestoreModule.getFirestore(firebaseApp.getApps()[0]);
    await firestoreForLegacy.collection('bookings').doc(legacyBooking.id).update({
      depositAmount: 40, additionalPayment: 5, finalPayment: 0, refundAmount: 10, totalPaid: 35, paymentStatus: 'Partially Paid'
    });
    const legacyClient = await database.getClients('legacy-balance@example.invalid');
    await firestoreForLegacy.collection('clients').doc(legacyClient[0].id).update({ totalRevenue: 35 });
    const legacyOverviewAfterOpeningBalance = await database.getFinanceOverview('all');
    assert.equal(Math.round((legacyOverviewAfterOpeningBalance.totalRevenue - revenueBeforeLegacyFixture) * 100) / 100, 35,
      'legacy opening balances must contribute once, not be double-counted, in all-time revenue');
    const legacyPayment = await database.recordBookingPayment(legacyBooking.id, {
      amount: 5, component: 'final_payment', eventDate: '2026-12-28',
      paymentMethod: 'Bank Transfer', idempotencyKey: 'legacy-balance-new-payment'
    }, 'ci-test');
    const legacyEvents = (await database.getFinancialEvents()).filter(event => event.bookingId === legacyBooking.id);
    assert.equal(legacyEvents.length, 4, 'legacy gross components, legacy refund and new payment must all be represented');
    assert.ok(legacyEvents.filter(event => event.legacyDateUnknown).every(event => !event.eventDate),
      'legacy opening entries must not claim a payment date');
    const legacyTransactions = (await database.getFinancialTransactions()).filter(item => item.bookingId === legacyBooking.id);
    assert.ok(legacyTransactions.some(item => item.typeLabel.includes('date unknown') && item.date === ''),
      'legacy opening balance must be visible but explicitly undated');
    const legacyDatedTransactions = (await database.getFinancialTransactions({ startDate: '2026-12-28', endDate: '2026-12-28' }))
      .filter(item => item.bookingId === legacyBooking.id);
    assert.deepEqual(legacyDatedTransactions.map(item => item.id), [legacyPayment.id],
      'date filtering must include only the actual new event, not undated legacy amounts');
    assert.equal((await database.getFinanceOverview('custom', '2026-12-28', '2026-12-28')).totalRevenue, 5,
      'period revenue must exclude legacy balances with unknown payment dates');

    const expense = await database.createExpense({
      amount: 20.5,
      description: 'Emulator test expense',
      category: 'Equipment',
      date: '2026-12-17',
      paymentMethod: 'Mobile Money'
    }, 'ci-test');
    assert.equal(expense.amount, 20.5);

    await assert.rejects(
      () => database.updateExpense(expense.id, { amount: 25.75 }, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'expense history must not be editable'
    );
    await assert.rejects(
      () => database.deleteExpense(expense.id, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'expense history must not be deletable'
    );
    assert.equal((await database.getExpenseById(expense.id))?.amount, 20.5, 'rejected expense changes must preserve original values');
    const expenseAdjustment = await database.createExpenseAdjustment(expense.id, {
      amount: -5, date: '2026-12-18', reason: 'Supplier refunded part of the purchase',
      paymentMethod: 'Bank Transfer', reference: 'SUPPLIER-REFUND-01', idempotencyKey: 'expense-adjustment-001'
    }, 'ci-test');
    const expenseAdjustmentRetry = await database.createExpenseAdjustment(expense.id, {
      amount: -5, date: '2026-12-18', reason: 'Supplier refunded part of the purchase',
      paymentMethod: 'Bank Transfer', reference: 'SUPPLIER-REFUND-01', idempotencyKey: 'expense-adjustment-001'
    }, 'ci-test');
    assert.equal(expenseAdjustmentRetry.id, expenseAdjustment.id, 'expense correction retries must be idempotent');
    assert.equal((await database.getExpenseById(expense.id))?.adjustedAmount, 15.5,
      'expense read models must expose the net amount without changing the original record');
    await assert.rejects(
      () => database.createExpenseAdjustment(expense.id, {
        amount: -30, date: '2026-12-18', reason: 'Invalid over-reversal',
        paymentMethod: 'Cash', idempotencyKey: 'expense-adjustment-too-large'
      }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'expense corrections must not reduce the net expense below zero'
    );
    assert.ok((await database.getFinancialTransactions()).some(item => item.id === expenseAdjustment.id && item.amount === 5),
      'expense reductions must appear as positive adjustment transactions');
    const concurrentExpense = await database.createExpense({
      date: '2026-12-19', category: 'Equipment', amount: 20,
      description: 'Concurrent correction integrity fixture', paymentMethod: 'Cash'
    }, 'ci-test');
    const concurrentAdjustments = await Promise.allSettled([
      database.createExpenseAdjustment(concurrentExpense.id, {
        amount: -15, date: '2026-12-19', reason: 'Concurrent correction A',
        paymentMethod: 'Cash', idempotencyKey: 'expense-concurrent-a'
      }, 'ci-test'),
      database.createExpenseAdjustment(concurrentExpense.id, {
        amount: -10, date: '2026-12-19', reason: 'Concurrent correction B',
        paymentMethod: 'Cash', idempotencyKey: 'expense-concurrent-b'
      }, 'ci-test')
    ]);
    assert.equal(concurrentAdjustments.filter(item => item.status === 'fulfilled').length, 1,
      'concurrent expense corrections must serialize against the current balance');
    assert.ok((await database.getExpenseById(concurrentExpense.id))!.adjustedAmount! >= 0,
      'concurrent corrections must never create a negative expense balance');
    const expenseCorrectionDay = await database.getFinanceOverview('custom', '2026-12-18', '2026-12-18');
    assert.equal(expenseCorrectionDay.totalExpenses, -5,
      'expense corrections must affect cash reporting on the correction date, not the original expense date');
    const expenseCorrectionAnalytics = await database.getFinanceAnalytics('custom', '2026-12-18', '2026-12-18');
    assert.equal(expenseCorrectionAnalytics.expensesByCategory.find(item => item.category === 'Equipment')?.amount, -5,
      'expense category analytics must include dated signed corrections');



    await assert.rejects(
      () => database.deleteBooking(booking.id, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED'
    );
    const protectedBooking = await database.getBookingById(booking.id);
    assert.ok(protectedBooking, 'quoted/paid booking must remain in the ledger after a delete attempt');
    assert.equal(protectedBooking?.totalPaid, 55, 'delete rejection must preserve the post-refund net payment');

    const zeroValueDraft = await database.createBooking({
      clientName: 'Finance Test Client',
      clientEmail: 'finance-test@example.invalid',
      clientPhone: '+233200000001',
      serviceTitle: 'Unpriced draft',
      date: '2026-12-21',
      quoteAmount: 0,
      bookingStatus: 'Inquiry'
    }, 'ci-test');
    assert.equal(await database.deleteBooking(zeroValueDraft.id, 'ci-test'), true);
    assert.equal(await database.getBookingById(zeroValueDraft.id), null);

    // Legacy records without clientId must never be deleted by guessing ownership.
    const firestoreClient = firestoreModule.getFirestore(firebaseApp.getApps()[0]);
    const legacyBookingId = 'legacy-unlinked-delete-guard';
    await firestoreClient.collection('bookings').doc(legacyBookingId).set({
      id: legacyBookingId,
      bookingReference: 'NS-LEGACY',
      serviceId: 'legacy-service',
      serviceTitle: 'Legacy unlinked draft',
      date: '2026-12-22',
      time: '10:00 AM',
      location: 'Accra',
      quoteAmount: 0,
      depositAmount: 0,
      additionalPayment: 0,
      finalPayment: 0,
      refundAmount: 0,
      totalPaid: 0,
      paymentStatus: 'Unpaid',
      bookingStatus: 'Inquiry',
      clientName: 'Legacy Client',
      clientEmail: 'legacy-unlinked@example.invalid',
      clientPhone: '+233200000011',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    await assert.rejects(
      () => database.deleteBooking(legacyBookingId, 'ci-test'),
      (error: any) => error?.code === 'CLIENT_LINK_REVIEW_REQUIRED'
    );
    assert.equal((await firestoreClient.collection('bookings').doc(legacyBookingId).get()).exists, true,
      'unlinked legacy booking must remain unchanged pending explicit client review');
    await firestoreClient.collection('bookings').doc(legacyBookingId).delete();

    await assert.rejects(
      () => database.createBooking({
        clientName: 'Invalid Date Client',
        date: '2026-02-30',
        quoteAmount: 100
      }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
    );

    const clientsAfterDelete = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterDelete[0].bookingsCount, 1);
    assert.equal(clientsAfterDelete[0].completedShootsCount, 1);
    assert.equal(clientsAfterDelete[0].totalRevenue, 55, 'client aggregate must retain the recorded refund');

    // Concurrent immutable payment events must not overwrite each other or
    // drift the associated client's financial aggregate.
    const concurrentBooking = await database.createBooking({
      clientName: 'Concurrent Ledger Client',
      clientEmail: 'concurrent-ledger@example.invalid',
      clientPhone: '+233200000099',
      serviceTitle: 'Concurrent transaction test',
      date: '2026-12-29',
      quoteAmount: 200,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    const concurrentResults = await Promise.all([
      database.recordBookingPayment(concurrentBooking.id, { amount: 10, component: 'additional_payment', eventDate: '2026-12-29', paymentMethod: 'Cash', idempotencyKey: 'concurrent-payment-a' }, 'ci-test'),
      database.recordBookingPayment(concurrentBooking.id, { amount: 5, component: 'final_payment', eventDate: '2026-12-29', paymentMethod: 'Bank Transfer', idempotencyKey: 'concurrent-payment-b' }, 'ci-test')
    ]);
    assert.ok(concurrentResults.every(Boolean), 'both concurrent payment events must commit');
    const concurrentFinal = await database.getBookingById(concurrentBooking.id);
    assert.equal(concurrentFinal?.additionalPayment, 10, 'first concurrent payment event must be preserved');
    assert.equal(concurrentFinal?.finalPayment, 5, 'second concurrent payment event must be preserved');
    assert.equal(concurrentFinal?.totalPaid, 15, 'concurrent updates must recalculate the combined payment total');
    const concurrentClient = await database.getClients('concurrent-ledger@example.invalid');
    assert.equal(concurrentClient[0].totalRevenue, 15, 'client revenue must reconcile after concurrent booking updates');

    // A matching email and phone must never silently combine two different
    // client records. Both public inquiry intake and admin booking creation
    // must fail closed without creating or changing client records.
    const identityClientA = await database.createInquiry({
      fullName: 'Identity Client A',
      email: 'identity-a@example.invalid',
      phoneOrWhatsapp: '+233200000101',
      shootType: 'Portrait',
      preferredDate: '2026-12-30',
      location: 'Accra',
      message: 'Identity conflict fixture A'
    });
    const identityClientB = await database.createInquiry({
      fullName: 'Identity Client B',
      email: 'identity-b@example.invalid',
      phoneOrWhatsapp: '+233200000102',
      shootType: 'Portrait',
      preferredDate: '2026-12-30',
      location: 'Accra',
      message: 'Identity conflict fixture B'
    });
    const identityClientsBefore = await database.getClients();
    await assert.rejects(
      () => database.createInquiry({
        fullName: 'Must Not Be Merged',
        email: 'identity-a@example.invalid',
        phoneOrWhatsapp: '+233200000102',
        shootType: 'Portrait',
        preferredDate: '2026-12-30',
        location: 'Accra',
        message: 'Email belongs to A; phone belongs to B'
      }),
      (error: any) => error?.code === 'CLIENT_IDENTITY_CONFLICT'
    );
    await assert.rejects(
      () => database.createBooking({
        clientName: 'Must Not Be Merged',
        clientEmail: 'identity-a@example.invalid',
        clientPhone: '+233200000102',
        serviceTitle: 'Identity conflict test',
        date: '2026-12-30',
        quoteAmount: 100
      }, 'ci-test'),
      (error: any) => error?.code === 'CLIENT_IDENTITY_CONFLICT'
    );
    const identityClientsAfter = await database.getClients();
    assert.equal(identityClientsAfter.length, identityClientsBefore.length, 'identity conflict must not create or merge client records');
    assert.equal((await database.getInquiries()).filter(item => item.email === 'identity-a@example.invalid' && item.phone === '+233200000102').length, 0, 'conflicting inquiry must not be stored');
    assert.equal((await database.getBookings()).filter(item => item.clientEmail === 'identity-a@example.invalid' && item.clientPhone === '+233200000102').length, 0, 'conflicting booking must not be stored');
    assert.ok(identityClientA.clientId !== identityClientB.clientId, 'identity fixtures must represent separate clients');

    const inquiryForAudit = await database.createInquiry({
      fullName: 'Inquiry Atomicity Test',
      email: 'inquiry-atomicity@example.invalid',
      phoneOrWhatsapp: '+233200000088',
      shootType: 'Lifestyle',
      preferredDate: '2026-12-28',
      location: 'Accra',
      budgetRange: 'GH₵200',
      message: 'Atomic inquiry update/delete test'
    });
    const updatedInquiry = await database.updateInquiry(inquiryForAudit.id, {
      status: 'Contacted',
      notes: 'Reviewed by admin',
      convertedBookingId: 'forged-booking-id',
      clientId: 'forged-client-id',
      reference: 'FORGED-REFERENCE'
    } as any, 'ci-test');
    assert.equal(updatedInquiry?.notes, 'Reviewed by admin');
    assert.equal(updatedInquiry?.status, 'Contacted');
    assert.equal(updatedInquiry?.clientId, inquiryForAudit.clientId, 'inquiry edits must not reassign the client');
    assert.equal(updatedInquiry?.convertedBookingId, undefined, 'inquiry edits must not forge conversion state');
    assert.equal(updatedInquiry?.reference, inquiryForAudit.reference, 'inquiry edits must not change the reference');
    await assert.rejects(
      () => database.updateInquiry(inquiryForAudit.id, { status: 'NotARealStatus' } as any, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
    );
    assert.equal(await database.deleteInquiry(inquiryForAudit.id, 'ci-test'), true);
    assert.equal(await database.getInquiryById(inquiryForAudit.id), null);
    const clientsAfterInquiryDelete = await database.getClients('inquiry-atomicity@example.invalid');
    assert.equal(clientsAfterInquiryDelete[0].inquiriesCount, 0, 'deleting an inquiry must decrement the client inquiry count atomically');

    const auth = await database.authenticateAdmin('admin', 'LocalEmulatorTestOnly2026!');
    assert.equal(auth.success, true, 'emulator administrator should authenticate');
    assert.ok(auth.token, 'login must return the raw bearer token to the client');
    const expectedSessionId = crypto.createHash('sha256').update(auth.token!).digest('hex');
    const firestoreForAuth = (database as any).firestore;
    const storedAuthSession = await firestoreForAuth.collection('sessions').doc(expectedSessionId).get();
    assert.equal(storedAuthSession.exists, true, 'session document ID must be the SHA-256 token hash');
    assert.equal(Object.prototype.hasOwnProperty.call(storedAuthSession.data(), 'token'), false, 'raw bearer token must never be stored in session data');
    assert.equal(storedAuthSession.data().id, expectedSessionId);
    assert.ok(await database.validateSession(auth.token!), 'hashed session lookup must validate the original bearer token');
    assert.equal(await database.validateSession('invalid-token'), null, 'unknown tokens must not validate');
    const passwordChange = await database.updateAdminPassword(
      auth.user!.id,
      'LocalEmulatorTestOnly2026!',
      'LocalEmulatorUpdated2026!',
      'ci-test'
    );
    assert.equal(passwordChange.success, true);
    assert.equal(await database.validateSession(auth.token!), null, 'password change must revoke prior sessions');
    assert.ok(await database.validateSession(passwordChange.newToken!), 'password change must issue a replacement session');

    const revokedCount = await database.revokeAllSessions(auth.user!.id, 'ci-test');
    assert.equal(revokedCount, 1, 'revoke-all must remove every active session for the administrator');
    assert.equal(await database.validateSession(passwordChange.newToken!), null);
    // More than 500 old sessions must be invalidated and physically cleaned
    // in bounded batches, without hitting Firestore's transaction write cap.
    const adminSnapshotForStress = await firestoreForAuth.collection('adminUsers').doc(auth.user!.id).get();
    const currentSessionVersion = Number(adminSnapshotForStress.data()?.sessionVersion || 0);
    for (let offset = 0; offset < 501; offset += 499) {
      const batch = firestoreForAuth.batch();
      for (let index = offset; index < Math.min(offset + 499, 501); index += 1) {
        const sessionId = `session-cleanup-stress-${index}`;
        batch.set(firestoreForAuth.collection('sessions').doc(sessionId), {
          id: sessionId, userId: auth.user!.id, username: 'admin',
          createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
          sessionVersion: currentSessionVersion
        });
      }
      await batch.commit();
    }
    // Expired sessions are physically pruned even when their version is still current.
    const expiredBatch = firestoreForAuth.batch();
    for (let index = 0; index < 2; index += 1) {
      const sessionId = `session-cleanup-expired-${index}`;
      expiredBatch.set(firestoreForAuth.collection('sessions').doc(sessionId), {
        id: sessionId, userId: auth.user!.id, username: 'admin',
        createdAt: new Date(Date.now() - 90000000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString(),
        sessionVersion: currentSessionVersion
      });
    }
    await expiredBatch.commit();
    const stressRevokedCount = await database.revokeAllSessions(auth.user!.id, 'ci-test');
    assert.equal(stressRevokedCount, 503, 'revoke-all must count every stored administrator session');
    const remainingStressSessions = await firestoreForAuth.collection('sessions').where('userId', '==', auth.user!.id).get();
    assert.equal(remainingStressSessions.size, 0, 'chunked cleanup must remove stale-version and expired sessions');


    assert.equal(await database.resetAdminPassword('LocalEmulatorReset2026!', 'admin'), true);
    const resetAuth = await database.authenticateAdmin('admin', 'LocalEmulatorReset2026!');
    assert.equal(resetAuth.success, true, 'CLI password reset must update the configured administrator');
    await database.deleteSession(resetAuth.token!);

    // A configured startup reset secret must be consumed once, not re-applied
    // after an administrator subsequently changes their password.
    const previousResetPassword = process.env.ADMIN_RESET_PASSWORD;
    process.env.ADMIN_RESET_PASSWORD = 'OneTimeStartupReset2026!';
    const startupResetDb = new Database();
    await startupResetDb.init();
    const startupResetLogin = await startupResetDb.authenticateAdmin('admin', 'OneTimeStartupReset2026!');
    assert.equal(startupResetLogin.success, true, 'configured startup reset must apply to the selected administrator');
    const postResetChange = await startupResetDb.updateAdminPassword(
      startupResetLogin.user!.id,
      'OneTimeStartupReset2026!',
      'UserChangedAfterStartup2026!',
      'ci-test'
    );
    assert.equal(postResetChange.success, true);
    const restartedDatabase = new Database();
    await restartedDatabase.init();
    const afterRestartLogin = await restartedDatabase.authenticateAdmin('admin', 'UserChangedAfterStartup2026!');
    assert.equal(afterRestartLogin.success, true, 'the same startup reset secret must not overwrite a later administrator password');
    await restartedDatabase.deleteSession(afterRestartLogin.token!);
    if (previousResetPassword === undefined) delete process.env.ADMIN_RESET_PASSWORD;
    else process.env.ADMIN_RESET_PASSWORD = previousResetPassword;

    // Service CRUD, settings, conversion history and audit entries must
    // remain consistent in the production-style Firestore transaction path.
    const nestedService = await database.addService({
      title: 'Nested Array Sanitizer Test',
      highlights: [{ items: [{ label: 'cleaned', optionalValue: undefined }, undefined] }] as any
    } as any, 'ci-test');
    const storedNestedService = (await database.getServices(true)).find(item => item.id === nestedService.id) as any;
    assert.deepEqual(storedNestedService.highlights, [{ items: [{ label: 'cleaned' }, null] }], 'arrays nested in Firestore maps must strip undefined object properties and convert undefined array slots to null');
    const updatedService = await database.updateService(nestedService.id, { tagline: 'Updated transactionally', id: 'tampered-service-id' } as any, 'ci-test');
    assert.equal(updatedService?.tagline, 'Updated transactionally');
    assert.equal(updatedService?.id, nestedService.id, 'service updates must not overwrite immutable record IDs');
    assert.equal(await database.deleteService(nestedService.id, 'ci-test'), true);

    // Portfolio and media settings must commit with their audit records.
    const portfolioItem = await database.addPortfolioItem({ title: 'Atomic Portfolio Test', image: 'https://example.invalid/test.jpg' }, 'ci-test');
    assert.equal((await database.getPortfolio(true)).some(item => item.id === portfolioItem.id), true);
    assert.equal((await database.getAuditLogs()).some(log => log.action === 'Portfolio Photo Added' && log.recordId === portfolioItem.id), true);
    const updatedPortfolio = await database.updatePortfolioItem(portfolioItem.id, { description: 'Updated atomically', id: 'tampered-id', isHero: false } as any, 'ci-test');
    assert.equal(updatedPortfolio?.description, 'Updated atomically');
    assert.equal(updatedPortfolio?.id, portfolioItem.id, 'portfolio updates must not overwrite immutable record IDs');
    assert.equal(((await database.getPortfolio(true)).find(item => item.id === portfolioItem.id) as any)?.isHero, false, 'hero flags must only change through the dedicated hero operation');
    assert.equal(await database.setHeroImage(portfolioItem.id, 'ci-test'), true);
    assert.equal(await database.setPhotographerPortrait('https://example.invalid/portrait.jpg', 'Portrait test', 'ci-test'), true);
    assert.equal(await database.deletePortfolioItem(portfolioItem.id, 'ci-test'), true);
    assert.notEqual((await database.getSettings()).heroImage, portfolioItem.image, 'deleting the selected hero must choose a fallback or clear the stale hero URL');

    const settingsBefore = await database.getSettings();
    const updatedSettings = await database.updateSettings({ tagline: 'Transaction audit test', unexpectedAdminField: 'tampered' } as any, 'ci-test');
    assert.equal(updatedSettings.tagline, 'Transaction audit test');
    assert.equal('unexpectedAdminField' in (updatedSettings as any), false, 'settings updates must ignore unapproved fields');
    await database.updateSettings({ tagline: settingsBefore.tagline }, 'ci-test');

    await database.addConversionRecord({
      originalAmount: 10,
      originalCurrency: 'USD',
      exchangeRate: 12,
      convertedAmount: 120,
      convertedCurrency: 'GHS',
      rateType: 'manual',
      provider: 'transaction-test',
      convertedAt: new Date().toISOString()
    }, 'ci-test');
    assert.equal((await database.getConversionHistory()).length, 1);

    // Seed more than Firestore's 500-write batch ceiling. The clear operation
    // must delete in bounded, individually audited chunks.
    const firestore = (database as any).firestore;
    for (let offset = 0; offset < 501; offset += 400) {
      const batch = firestore.batch();
      for (let index = offset; index < Math.min(offset + 400, 501); index++) {
        batch.set(firestore.collection('conversionHistory').doc(`bulk-clear-test-${index}`), {
          id: `bulk-clear-test-${index}`,
          originalAmount: 1,
          originalCurrency: 'USD',
          exchangeRate: 12,
          convertedAmount: 12,
          convertedCurrency: 'GHS',
          rateType: 'manual',
          provider: 'bulk-clear-test',
          convertedAt: new Date().toISOString()
        });
      }
      await batch.commit();
    }
    assert.equal(await database.clearConversionHistory('ci-test'), true);
    assert.equal((await database.getConversionHistory(1000)).length, 0, 'clear must remove more than 500 conversion records');

    // In strict mode, analytics must not silently report success when durable
    // storage is unavailable.
    (database as any).firestoreAvailable = false;
    await assert.rejects(
      () => database.addAuditLog('Audit Failure Test', 'ci-test', 'settings', 'test', 'Must propagate storage failure'),
      (error: any) => error?.code === 'STORAGE_UNAVAILABLE'
    );
    await assert.rejects(
      () => database.recordAnalyticsEvent({ eventType: 'page_view', path: '/test' }),
      (error: any) => error?.code === 'STORAGE_UNAVAILABLE'
    );
    (database as any).firestoreAvailable = true;

    const auditLogs = await database.getAuditLogs();
    for (const action of ['Service Added', 'Service Updated', 'Service Deleted', 'Settings Updated', 'Currency Converted', 'Conversion History Clear Batch', 'Conversion History Cleared']) {
      assert.ok(auditLogs.some(log => log.action === action), 'missing transactional audit record: ' + action);
    }
    for (const action of ['Booking Created', 'Booking Updated', 'Booking Deleted', 'Payment Recorded', 'Refund Recorded', 'Payment Reversed', 'Expense Created', 'Expense Adjusted', 'Inquiry Status Changed', 'Inquiry Deleted', 'Client Profile Updated', 'Admin Login', 'Password Changed', 'Revoke All Sessions', 'Admin Password Reset']) {
      assert.ok(auditLogs.some(log => log.action === action), 'missing transactional audit record: ' + action);
    }

    // Inquiry conversion must stay transactional even when the app is running
    // in its non-strict preview/development mode.
    const previewInquiry = await database.createInquiry({
      fullName: 'Preview Conversion Client',
      email: 'preview-conversion@example.invalid',
      phoneOrWhatsapp: '+233200000088',
      shootType: 'Portrait',
      preferredDate: '2026-12-28',
      location: 'Accra',
      budgetRange: 'GH₵200',
      message: 'Non-strict conversion regression'
    });
    process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST = 'false';
    try {
      const previewBooking = await database.createBooking({
        inquiryId: previewInquiry.id,
        clientName: previewInquiry.clientName,
        clientEmail: previewInquiry.email,
        clientPhone: previewInquiry.phone,
        serviceTitle: 'Preview transactional conversion',
        date: '2026-12-28',
        // Keep this fixture non-financial so deletion reaches the missing-client
        // integrity guard instead of correctly stopping at the ledger lock.
        quoteAmount: 0
      }, 'ci-test');
      assert.equal(previewBooking.clientId, previewInquiry.clientId,
        'non-strict inquiry conversion must preserve the inquiry client relationship');
      const localPreviewBooking = await database.createBooking({
        clientName: 'Local Ledger Preview Client',
        clientEmail: 'local-ledger-preview@example.invalid',
        clientPhone: '+233200000078',
        serviceTitle: 'Local preview payment test',
        date: '2026-12-28',
        quoteAmount: 100,
        bookingStatus: 'Confirmed'
      }, 'ci-test');
      const localPreviewPayment = await database.recordBookingPayment(localPreviewBooking.id, {
        amount: 10, component: 'deposit', eventDate: '2026-12-28',
        paymentMethod: 'Mobile Money', idempotencyKey: 'local-preview-payment-001'
      }, 'ci-test');
      assert.equal(localPreviewPayment.bookingId, localPreviewBooking.id,
        'non-strict local storage must persist financial events without Firestore query methods');
      assert.equal((await database.getBookingById(localPreviewBooking.id))?.totalPaid, 10,
        'non-strict local preview payment must update the booking aggregate');

      await assert.rejects(
        () => database.updateBooking(previewBooking.id, { originalAmount: -1 }, 'ci-test'),
        (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
      );
      await assert.rejects(
        () => database.updateBooking(previewBooking.id, { exchangeRate: 0 }, 'ci-test'),
        (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
      );
      const previewBookingBeforeMissingClient = await database.getBookingById(previewBooking.id);
      await (database as any).firestore.collection('clients').doc(previewInquiry.clientId).delete();
      await assert.rejects(
        () => database.updateBooking(previewBooking.id, { notes: 'Must not commit' }, 'ci-test'),
        (error: any) => error?.code === 'RECORD_NOT_FOUND'
      );
      await assert.rejects(
        () => database.deleteBooking(previewBooking.id, 'ci-test'),
        (error: any) => error?.code === 'RECORD_NOT_FOUND'
      );
      const previewBookingAfterMissingClient = await database.getBookingById(previewBooking.id);
      assert.deepEqual(previewBookingAfterMissingClient, previewBookingBeforeMissingClient,
        'missing linked client must prevent preview booking updates and deletion');
      await assert.rejects(
        () => database.createBooking({
          inquiryId: previewInquiry.id,
          clientName: previewInquiry.clientName,
          clientEmail: previewInquiry.email,
          clientPhone: previewInquiry.phone,
          serviceTitle: 'Preview duplicate conversion',
          date: '2026-12-28',
          quoteAmount: 200
        }, 'ci-test'),
        (error: any) => error?.code === 'DUPLICATE_CONVERSION'
      );
      await assert.rejects(
        () => database.createBooking({
          inquiryId: 'missing-preview-inquiry',
          clientName: 'Missing Inquiry Client',
          clientEmail: 'missing-preview@example.invalid',
          clientPhone: '+233200000087',
          serviceTitle: 'Must not commit',
          date: '2026-12-28',
          quoteAmount: 200
        }, 'ci-test'),
        (error: any) => error?.code === 'RECORD_NOT_FOUND'
      );
      assert.equal((await database.getClients('missing-preview@example.invalid')).length, 0,
        'missing non-strict inquiry must not create an orphan client');
    } finally {
      process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST = 'true';
    }

    // Preview/development inquiry mutations must enforce the same field
    // whitelist and client-count integrity as strict production operations.
    const previewLifecycleInquiry = await database.createInquiry({
      fullName: 'Preview Lifecycle Client',
      email: 'preview-lifecycle@example.invalid',
      phoneOrWhatsapp: '+233200000089',
      shootType: 'Portrait',
      preferredDate: '2026-12-29',
      location: 'Accra',
      budgetRange: 'GH₵150',
      message: 'Preview lifecycle regression'
    });
    process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST = 'false';
    try {
      const previewClientBefore = await database.getClientById(previewLifecycleInquiry.clientId);
      assert.ok(previewClientBefore, 'preview inquiry must retain its stable client relationship');
      assert.equal(previewClientBefore.client.inquiriesCount, 1);
      const safeInquiryUpdate = await database.updateInquiry(previewLifecycleInquiry.id, {
        status: 'Contacted',
        notes: 'Reviewed in preview',
        clientId: 'forged-client-id',
        convertedBookingId: 'forged-booking-id',
        email: 'forged@example.invalid'
      } as any, 'ci-test');
      assert.equal(safeInquiryUpdate?.status, 'Contacted');
      assert.equal(safeInquiryUpdate?.notes, 'Reviewed in preview');
      assert.equal(safeInquiryUpdate?.clientId, previewLifecycleInquiry.clientId,
        'non-strict inquiry updates must not reassign client identity');
      assert.equal((await database.getInquiryById(previewLifecycleInquiry.id))?.convertedBookingId, undefined,
        'non-strict inquiry updates must not forge conversion state');
      assert.equal((await database.getInquiryById(previewLifecycleInquiry.id))?.email, 'preview-lifecycle@example.invalid',
        'non-strict inquiry updates must not rewrite submitted contact details');
      assert.equal(await database.deleteInquiry(previewLifecycleInquiry.id, 'ci-test'), true);
      const previewClientAfter = await database.getClientById(previewLifecycleInquiry.clientId);
      assert.ok(previewClientAfter, 'deleting an inquiry must not delete its client');
      assert.equal(previewClientAfter.client.inquiriesCount, 0,
        'non-strict inquiry deletion must decrement the associated client inquiry count');
    } finally {
      process.env.FORCE_PRODUCTION_STORAGE_GUARD_TEST = 'true';
    }

    console.log('Firestore transaction tests passed: booking lifecycle, append-only payment/refund idempotency, immutable expense history, client financial reconciliation, duplicate conversion protection, inquiry lifecycle, atomic password/session rotation and revocation, and audit atomicity.');
  } finally {
    await Promise.all(firebaseApp.getApps().map((app: any) => firebaseApp.deleteApp(app)));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
