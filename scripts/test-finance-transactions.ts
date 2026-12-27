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

    // Strict Firestore startup must not require a writable local JSON path.
    // /dev/null is a file on Linux, so attempting to create a child file fails.
    const previousDbFilePath = process.env.DB_FILE_PATH;
    process.env.DB_FILE_PATH = '/dev/null/nineties-shots-unwritable/db.json';
    try {
      const firestoreOnlyStartup = new Database();
      await firestoreOnlyStartup.init();
      assert.equal(await firestoreOnlyStartup.isHealthy(), true,
        'strict Firestore startup must succeed when the local JSON path cannot be written');
    } finally {
      if (previousDbFilePath === undefined) delete process.env.DB_FILE_PATH;
      else process.env.DB_FILE_PATH = previousDbFilePath;
    }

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
      depositAmount: 25,
      additionalPayment: 10,
      finalPayment: 0,
      refundAmount: 0,
      bookingStatus: 'Confirmed'
    }, 'ci-test');

    assert.equal(booking.totalPaid, 35);
    assert.equal(booking.paymentStatus, 'Partially Paid');

    // Append-only payment events must commit with booking/client projections,
    // preserve legacy opening balances, and reject changed-payload key reuse.
    const paymentBooking = await database.createBooking({
      clientName: 'Ledger Payment Client',
      clientEmail: 'ledger-payment@example.invalid',
      clientPhone: '+233200000111',
      serviceTitle: 'Ledger payment test',
      date: '2026-12-24',
      quoteAmount: 200,
      depositAmount: 20,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    const paymentInput = {
      amount: 30,
      component: 'additional_payment' as const,
      eventDate: '2026-12-22',
      paymentMethod: 'Mobile Money',
      reference: 'TEST-REF-001',
      notes: 'Emulator-only ledger test',
      idempotencyKey: 'payment-test-key-001'
    };
    const recordedPayment = await database.recordBookingPayment(paymentBooking.id, paymentInput, 'ci-test');
    assert.equal(recordedPayment.eventType, 'payment');
    assert.equal(recordedPayment.amount, 30);
    assert.ok(recordedPayment.requestFingerprint, 'payment event must persist its request fingerprint');
    const paymentRetry = await database.recordBookingPayment(paymentBooking.id, paymentInput, 'ci-test');
    assert.equal(paymentRetry.id, recordedPayment.id, 'idempotent payment retry must return the original event');
    await assert.rejects(
      () => database.recordBookingPayment(paymentBooking.id, { ...paymentInput, amount: 31 }, 'ci-test'),
      (error: any) => error?.code === 'IDEMPOTENCY_CONFLICT',
      'same idempotency key with changed amount must be rejected'
    );
    const paymentBookingAfter = await database.getBookingById(paymentBooking.id);
    assert.equal(paymentBookingAfter?.additionalPayment, 30);
    assert.equal(paymentBookingAfter?.totalPaid, 50);
    const ledgerClientAfter = await database.getClients('ledger-payment@example.invalid');
    assert.equal(ledgerClientAfter[0].totalRevenue, 50);
    const ledgerEvents = await (database as any).firestore.collection('financialEvents')
      .where('bookingId', '==', paymentBooking.id).get();
    assert.equal(ledgerEvents.docs.length, 2, 'legacy deposit opening balance plus one payment event must be present');
    assert.ok(ledgerEvents.docs.some((doc: any) => doc.data().eventType === 'opening_balance' && doc.data().amount === 20));

    // Refunds must be immutable, idempotent, bounded by remaining collected cash,
    // and atomically update booking and client revenue projections.
    const refundInput = {
      amount: 10,
      eventDate: '2026-12-23',
      paymentMethod: 'Mobile Money',
      reference: 'TEST-REFUND-001',
      notes: 'Emulator-only refund test',
      idempotencyKey: 'refund-test-key-001'
    };
    const recordedRefund = await database.recordBookingRefund(paymentBooking.id, refundInput, 'ci-test');
    assert.equal(recordedRefund.eventType, 'refund');
    assert.equal(recordedRefund.amount, 10);
    assert.ok(recordedRefund.requestFingerprint, 'refund event must persist its request fingerprint');
    const refundRetry = await database.recordBookingRefund(paymentBooking.id, refundInput, 'ci-test');
    assert.equal(refundRetry.id, recordedRefund.id, 'idempotent refund retry must return the original event');
    await assert.rejects(
      () => database.recordBookingRefund(paymentBooking.id, { ...refundInput, amount: 11 }, 'ci-test'),
      (error: any) => error?.code === 'IDEMPOTENCY_CONFLICT',
      'same refund idempotency key with changed amount must be rejected'
    );
    await assert.rejects(
      () => database.recordBookingRefund(paymentBooking.id, { ...refundInput, amount: 41, idempotencyKey: 'refund-too-large-001' }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'refund cannot exceed remaining collected balance'
    );
    const paymentBookingAfterRefund = await database.getBookingById(paymentBooking.id);
    assert.equal(paymentBookingAfterRefund?.refundAmount, 10);
    assert.equal(paymentBookingAfterRefund?.totalPaid, 40);
    assert.equal(paymentBookingAfterRefund?.flaggedOverpayment, false);
    const ledgerClientAfterRefund = await database.getClients('ledger-payment@example.invalid');
    assert.equal(ledgerClientAfterRefund[0].totalRevenue, 40);
    const ledgerEventsAfterRefund = await (database as any).firestore.collection('financialEvents')
      .where('bookingId', '==', paymentBooking.id).get();
    assert.equal(ledgerEventsAfterRefund.docs.length, 3, 'refund must append one event without duplicating prior entries');
    const paymentHistory = await database.getFinancialTransactions({ search: 'Ledger payment test' });
    const datedPayment = paymentHistory.find((item: any) => item.id === recordedPayment.id);
    const datedRefund = paymentHistory.find((item: any) => item.id === recordedRefund.id);
    assert.equal(datedPayment?.date, '2026-12-22', 'transaction history must use the immutable payment event date');
    assert.equal(datedRefund?.date, '2026-12-23', 'transaction history must use the immutable refund event date');
    assert.equal(paymentHistory.filter((item: any) => item.bookingId === paymentBooking.id && item.type !== 'booking_full').length, 3,
      'ledger-backed bookings must not duplicate payment/refund rows from booking summary projections');




    const clientsAfterCreate = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterCreate.length, 1);
    assert.equal(clientsAfterCreate[0].bookingsCount, 1);
    assert.equal(clientsAfterCreate[0].totalRevenue, 35);

    const editedClient = await database.updateClient(clientsAfterCreate[0].id, {
      notes: 'Profile reviewed',
      totalRevenue: 999999,
      bookingsCount: 999
    } as any, 'ci-test');
    assert.equal(editedClient?.notes, 'Profile reviewed');
    assert.equal(editedClient?.totalRevenue, 35, 'profile edits must not overwrite the financial ledger');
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



    let updated = await database.updateBooking(booking.id, {
      depositAmount: 50,
      additionalPayment: 10,
      refundAmount: 0,
      bookingStatus: 'Completed',
      paymentStatus: 'Refunded',
      totalPaid: 999999
    }, 'ci-test');
    assert.ok(updated);
    assert.equal(updated.totalPaid, 60, 'server must recalculate paid amount');
    assert.equal(updated.paymentStatus, 'Partially Paid', 'client-supplied payment status must be ignored');
    assert.equal(updated.bookingStatus, 'Completed');

    updated = (await database.updateBooking(booking.id, {
      depositAmount: 50,
      additionalPayment: 10,
      finalPayment: 0,
      refundAmount: 0,
      bookingStatus: 'Confirmed'
    }, 'ci-test'))!;
    assert.equal(updated.paymentStatus, 'Partially Paid', 'cumulative payment history must remain intact when booking status changes');

    updated = (await database.updateBooking(booking.id, {
      depositAmount: 50,
      additionalPayment: 10,
      refundAmount: 0,
      bookingStatus: 'Completed'
    }, 'ci-test'))!;
    assert.equal(updated.totalPaid, 60);
    assert.equal(updated.paymentStatus, 'Partially Paid');

    const clientsAfterUpdate = await database.getClients('finance-test@example.invalid');
    assert.equal(clientsAfterUpdate[0].totalRevenue, 60);
    assert.equal(clientsAfterUpdate[0].completedShootsCount, 1);

    // Refunds are cumulative records: a later refund reduces net collections,
    // but an existing refund cannot be silently erased by editing the booking.
    updated = (await database.updateBooking(booking.id, { refundAmount: 5 }, 'ci-test'))!;
    assert.equal(updated.totalPaid, 55, 'refund update must reduce net booking collections');
    assert.equal(updated.paymentStatus, 'Partially Paid');
    let clientAfterRefund = await database.getClients('finance-test@example.invalid');
    assert.equal(clientAfterRefund[0].totalRevenue, 55, 'refund update must reduce client lifetime revenue');
    await assert.rejects(
      () => database.updateBooking(booking.id, { refundAmount: 0 }, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'refund history must not be erased by reducing the cumulative refund amount'
    );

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
      depositAmount: 20,
      bookingStatus: 'Cancelled'
    }, 'ci-test');
    await database.createBooking({
      clientName: 'Cancelled Refunded Client',
      clientEmail: 'cancelled-refunded@example.invalid',
      clientPhone: '+233200000006',
      serviceTitle: 'Cancelled booking with partial refund',
      date: '2026-12-26',
      quoteAmount: 100,
      depositAmount: 20,
      refundAmount: 5,
      bookingStatus: 'Cancelled'
    }, 'ci-test');

    await database.createBooking({
      clientName: 'Unpaid Receivable Client',
      clientEmail: 'unpaid-receivable@example.invalid',
      clientPhone: '+233200000004',
      serviceTitle: 'Unpaid active booking',
      date: '2026-12-24',
      quoteAmount: 100,
      bookingStatus: 'Confirmed'
    }, 'ci-test');
    await database.createBooking({
      clientName: 'Overpaid Client',
      clientEmail: 'overpaid-client@example.invalid',
      clientPhone: '+233200000005',
      serviceTitle: 'Overpaid active booking',
      date: '2026-12-25',
      quoteAmount: 100,
      depositAmount: 150,
      bookingStatus: 'Confirmed'
    }, 'ci-test');

    const dashboardStats = await database.getDashboardStats();
    assert.equal(dashboardStats.totalRevenue, 535, 'active quotes and net retained cancelled payments contribute to total revenue');
    assert.equal(dashboardStats.paidRevenue, 280, 'paid revenue is net of refunds, including cancelled bookings');
    assert.equal(dashboardStats.outstandingRevenue, 305, 'receivables are summed per booking; cancelled unpaid quotes and overpayments do not distort them');

    const financeOverview = await database.getFinanceOverview('all');
    assert.equal(financeOverview.totalRevenue, 280, 'finance overview must recognize net retained payments across active and cancelled bookings');
    assert.equal(financeOverview.outstandingPayments, 305, 'finance overview must exclude cancelled receivables and isolate per-booking balances');
    assert.equal(financeOverview.paidBookingsCount, 3, 'cancelled bookings must not inflate active paid-booking counts');
    assert.equal(financeOverview.totalBookingsCount, 4, 'cancelled bookings must not inflate active booking counts');
    assert.equal(financeOverview.depositRevenue, 260, 'deposit reporting must retain gross deposits separately from refunds');
    assert.equal(financeOverview.additionalPaymentRevenue, 40);
    assert.equal(financeOverview.refundedTotal, 20, 'refund reporting must include refunds on cancelled bookings');

    const financeAnalytics = await database.getFinanceAnalytics('all');
    assert.equal(financeAnalytics.refundedTotal, 20, 'analytics must expose refunds separately');

    // Dated analytics buckets must follow immutable cash-movement dates, not
    // the booking's scheduled date. Unknown legacy opening balances stay out
    // of bounded daily buckets but remain visible in all-time totals.
    const thisMonthAnalytics = await database.getFinanceAnalytics('this_month');
    const allFinanceRows = await database.getFinancialTransactions();
    for (const [day, label] of [['2026-12-22', 'Dec 22'], ['2026-12-23', 'Dec 23']]) {
      const expectedNet = allFinanceRows
        .filter(row => row.date === day && !row.legacyDateUnknown &&
          ['deposit', 'final_payment', 'additional_payment', 'refund'].includes(row.type))
        .reduce((sum, row) => sum + row.amount, 0);
      const actualBucket = thisMonthAnalytics.revenueOverTime.find(row => row.date === label);
      assert.equal(actualBucket?.revenue, expectedNet,
        'daily analytics must reconcile to dated ledger cash movements for ' + day);
    }
    const grossComponents = financeAnalytics.incomeComponents.reduce((sum, component) => sum + component.value, 0);
    assert.equal(grossComponents, 300, 'payment components must remain gross of refunds');
    const paidCollections = financeAnalytics.paidVsOutstanding.find(item => item.name === 'Paid Collections');
    assert.equal(paidCollections?.value, 280, 'paid collections must remain net of refunds');
    assert.equal(grossComponents - financeAnalytics.refundedTotal, paidCollections?.value, 'gross payments less refunds must reconcile to net collections');

    await assert.rejects(
      () => database.updateBooking(booking.id, { refundAmount: 1000 }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE'
    );
    const unchanged = await database.getBookingById(booking.id);
    assert.equal(unchanged?.totalPaid, 55, 'invalid refund must not alter the previously recorded net payment');

    const expense = await database.createExpense({
      amount: 20.5,
      description: 'Emulator test expense',
      category: 'Equipment',
      date: '2026-12-17',
      paymentMethod: 'Mobile Money'
    }, 'ci-test');
    assert.equal(expense.amount, 20.5);

    const expenseAdjustmentInput = {
      amount: -5.5,
      date: '2026-12-18',
      reason: 'Correct duplicate receipt entry',
      paymentMethod: 'Mobile Money',
      reference: 'EXP-ADJ-001',
      idempotencyKey: 'expense-adjustment-001'
    };
    const expenseAdjustment = await database.createExpenseAdjustment(expense.id, expenseAdjustmentInput, 'ci-test');
    assert.equal(expenseAdjustment.amount, -5.5);
    assert.ok(expenseAdjustment.requestFingerprint);
    const adjustmentRetry = await database.createExpenseAdjustment(expense.id, expenseAdjustmentInput, 'ci-test');
    assert.equal(adjustmentRetry.id, expenseAdjustment.id, 'same adjustment key must return the original event');
    await assert.rejects(
      () => database.createExpenseAdjustment(expense.id, { ...expenseAdjustmentInput, amount: -4 }, 'ci-test'),
      (error: any) => error?.code === 'IDEMPOTENCY_CONFLICT',
      'same adjustment key with changed details must be rejected'
    );
    await assert.rejects(
      () => database.createExpenseAdjustment(expense.id, { ...expenseAdjustmentInput, amount: -30, idempotencyKey: 'expense-adjustment-002' }, 'ci-test'),
      (error: any) => error?.code === 'INVALID_FINANCIAL_VALUE',
      'expense adjustment cannot reduce the balance below zero'
    );
    const adjustments = await database.getExpenseAdjustments();
    assert.equal(adjustments.filter(item => item.expenseId === expense.id).length, 1);
    await assert.rejects(
      () => database.updateExpense(expense.id, { amount: 25.75 }, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'expense history must be corrected with append-only adjustments'
    );
    await assert.rejects(
      () => database.deleteExpense(expense.id, 'ci-test'),
      (error: any) => error?.code === 'FINANCIAL_RECORD_LOCKED',
      'expense history must not be deleted'
    );
    assert.ok(await database.getExpenseById(expense.id), 'original expense must remain after correction');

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

    // Concurrent updates to separate payment fields must not overwrite each
    // other or drift the associated client's financial aggregate.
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
      database.updateBooking(concurrentBooking.id, { additionalPayment: 10 }, 'ci-test'),
      database.updateBooking(concurrentBooking.id, { finalPayment: 5 }, 'ci-test')
    ]);
    assert.ok(concurrentResults.every(Boolean), 'both concurrent booking updates must commit');
    const concurrentFinal = await database.getBookingById(concurrentBooking.id);
    assert.equal(concurrentFinal?.additionalPayment, 10, 'first concurrent payment field must be preserved');
    assert.equal(concurrentFinal?.finalPayment, 5, 'second concurrent payment field must be preserved');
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
    for (const action of ['Booking Created', 'Booking Updated', 'Booking Deleted', 'Expense Created', 'Expense Adjusted', 'Inquiry Status Changed', 'Inquiry Deleted', 'Client Profile Updated', 'Admin Login', 'Password Changed', 'Revoke All Sessions', 'Admin Password Reset']) {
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

    // Quote amendments must calculate the balance from immutable ledger events,
    // even if a stale writer has left the booking's financial summary out of sync.
    await (database as any).firestore.collection('bookings').doc(paymentBooking.id).update({
      depositAmount: 0,
      additionalPayment: 0,
      finalPayment: 0,
      refundAmount: 0,
      totalPaid: 0
    });
    const ledgerBackedAmendment = await database.amendBookingQuote(paymentBooking.id, {
      newQuoteAmount: 30,
      reason: 'Client approved revised package after scope discussion',
      clientAccepted: true,
      acceptanceChannel: 'WhatsApp',
      idempotencyKey: 'quote-amendment-ledger-001'
    }, 'ci-test');
    assert.equal(ledgerBackedAmendment.previousQuoteAmount, 200);
    const bookingAfterLedgerAmendment = await database.getBookingById(paymentBooking.id);
    assert.equal(bookingAfterLedgerAmendment?.totalPaid, 40,
      'quote amendment must restore net paid from immutable payment and refund events, not stale projections');
    assert.equal(bookingAfterLedgerAmendment?.flaggedOverpayment, true,
      'quote amendment must flag ledger-backed cash above the revised quote');
    assert.equal(bookingAfterLedgerAmendment?.paymentStatus, 'Paid',
      'quote amendment must derive payment status from ledger-backed cash totals');

    console.log('Firestore transaction tests passed: booking create/update/delete, duplicate conversion protection, client ledger reconciliation, expense CRUD, inquiry update/delete atomicity, atomic password/session rotation and revocation, audit atomicity, and invalid refund rollback.');
  } finally {
    await Promise.all(firebaseApp.getApps().map((app: any) => firebaseApp.deleteApp(app)));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
