import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { BookingRecord, RazorpayPaymentEntity } from "../src/lib/razorpay-verification";

const require = createRequire(import.meta.url);
const {
  processVerifyPayment,
  processRazorpayWebhookEvent,
} = require("../src/lib/razorpay-verification.ts") as typeof import("../src/lib/razorpay-verification");

function makeBooking(overrides: Partial<BookingRecord> = {}): BookingRecord {
  return {
    id: "bk-uuid-1",
    booking_ref: "FRM-TEST01",
    access_token: "tok-123",
    guest_name: "Test Guest",
    phone: "+919876543210",
    email: "guest@example.com",
    room_category: "deluxe",
    rooms_requested: 1,
    rooms_count: 1,
    check_in: "2026-12-10",
    check_out: "2026-12-12",
    nights: 2,
    guests: 2,
    total_amount: 4828,
    currency: "INR",
    status: "pending",
    razorpay_order_id: "order_123",
    razorpay_payment_id: null,
    payment_method: null,
    paid_at: null,
    expires_at: "2099-01-01T00:00:00.000Z",
    special_requests: null,
    confirmation_email_sent: false,
    confirmation_email_sent_at: null,
    ...overrides,
  };
}

function makePayment(overrides: Partial<RazorpayPaymentEntity> = {}): RazorpayPaymentEntity {
  return {
    id: "pay_123",
    order_id: "order_123",
    status: "captured",
    amount: 482800,
    currency: "INR",
    method: "upi",
    ...overrides,
  };
}

interface MockDbOptions {
  booking?: BookingRecord | null;
  existingReservation?: { id: string } | null;
  overlappingBookings?: any[];
  overlappingReservations?: any[];
  failBookingUpdate?: boolean;
  failBookingUpdateCount?: number;
  failReservationInsert?: boolean;
}

function createMockSupabase(opts: MockDbOptions = {}) {
  const bookingUpdates: any[] = [];
  const reservationInserts: any[] = [];
  const reservationUpdates: any[] = [];
  const auditLogs: any[] = [];
  let bookingUpdateFailuresLeft = opts.failBookingUpdateCount ?? 0;

  const supabase = {
    from(table: string) {
      const state: {
        mode: "select" | "update" | "insert";
        payload?: any;
        filters: Record<string, any>;
        isNullFilters: string[];
        inFilters: Record<string, any[]>;
        returnSelected: boolean;
      } = {
        mode: "select",
        filters: {},
        isNullFilters: [],
        inFilters: {},
        returnSelected: false,
      };

      const chain: any = {
        select() {
          if (state.mode === "update") {
            state.returnSelected = true;
          }
          return chain;
        },
        insert(payload: any) {
          state.mode = "insert";
          state.payload = payload;
          if (table === "reservations") {
            if (opts.failReservationInsert) {
              return Promise.resolve({ error: { message: "Reservation insert failed" } });
            }
            reservationInserts.push(payload);
          } else if (table === "audit_logs") {
            auditLogs.push(payload);
          }
          return Promise.resolve({ error: null });
        },
        update(payload: any) {
          state.mode = "update";
          state.payload = payload;
          return chain;
        },
        eq(col: string, val: any) {
          state.filters[col] = val;
          return chain;
        },
        is(col: string, val: any) {
          if (val === null) {
            state.isNullFilters.push(col);
          }
          return chain;
        },
        or() {
          return chain;
        },
        in(col: string, vals: any[]) {
          state.inFilters[col] = vals;
          return chain;
        },
        lt() {
          return chain;
        },
        gt() {
          return chain;
        },
        maybeSingle() {
          if (table === "bookings") {
            return Promise.resolve({ data: opts.booking ? { ...opts.booking } : null, error: null });
          }
          if (table === "reservations") {
            return Promise.resolve({ data: opts.existingReservation ?? null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve: any, reject: any) {
          if (state.mode === "update") {
            if (table === "bookings") {
              if (opts.failBookingUpdate || bookingUpdateFailuresLeft > 0) {
                if (bookingUpdateFailuresLeft > 0) bookingUpdateFailuresLeft -= 1;
                return Promise.resolve({ error: { message: "Booking update failed" } }).then(resolve, reject);
              }
              // Check conditional filters atomically
              if (opts.booking) {
                for (const [k, v] of Object.entries(state.filters)) {
                  if ((opts.booking as any)[k] !== v) {
                    return Promise.resolve({ data: [], error: null }).then(resolve, reject);
                  }
                }
                for (const k of state.isNullFilters) {
                  if ((opts.booking as any)[k] !== null && (opts.booking as any)[k] !== undefined) {
                    return Promise.resolve({ data: [], error: null }).then(resolve, reject);
                  }
                }
                Object.assign(opts.booking, state.payload);
              }
              bookingUpdates.push({ filters: state.filters, payload: state.payload });
              return Promise.resolve({
                data: state.returnSelected && opts.booking ? [{ id: opts.booking.id }] : null,
                error: null,
              }).then(resolve, reject);
            }
            if (table === "reservations") {
              reservationUpdates.push({ filters: state.filters, payload: state.payload });
              return Promise.resolve({ error: null }).then(resolve, reject);
            }
          }
          if (state.mode === "select") {
            if (table === "bookings") {
              return Promise.resolve({ data: opts.overlappingBookings ?? [], error: null }).then(resolve, reject);
            }
            if (table === "reservations") {
              return Promise.resolve({ data: opts.overlappingReservations ?? [], error: null }).then(resolve, reject);
            }
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };

      return chain;
    },
  };

  return { supabase, bookingUpdates, reservationInserts, reservationUpdates, auditLogs };
}

test("verify: confirms booking on valid captured payment with matching payment ID, order ID, exact amount, and INR", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let revalidated = false;

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
      booking_ref: "FRM-TEST01",
      access_token: "tok-123",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
      revalidate: () => {
        revalidated = true;
      },
    }
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.bookingStatus, "CONFIRMED");
  assert.equal(db.bookingUpdates.length, 1);
  assert.equal(db.bookingUpdates[0].payload.status, "paid");
  assert.equal(db.reservationInserts.length, 1);
  assert.equal(revalidated, true);
});

test("verify: returns paymentProcessing (202) for authorized payment instead of encouraging re-payment", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment({ status: "authorized" }),
      isTestMode: () => false,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 202);
  assert.equal(res.body.success, false);
  assert.equal(res.body.paymentProcessing, true);
  assert.equal(res.body.paymentStatus, "AUTHORIZED");
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: rejects invalid signature without touching Razorpay API or DB", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let getPaymentCalled = false;

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_bad",
    },
    {
      verifySignature: () => false,
      getPayment: async () => {
        getPaymentCalled = true;
        return makePayment();
      },
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(getPaymentCalled, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: rejects when getPayment fails (never assumes captured)", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => {
        throw new Error("Razorpay network error");
      },
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 502);
  assert.equal(res.body.success, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: rejects payment ID, order ID, missing stored order ID, amount, and currency mismatches", async () => {
  for (const badPayment of [
    makePayment({ id: "pay_OTHER" }),
    makePayment({ order_id: "order_OTHER" }),
    makePayment({ amount: 100 }),
    makePayment({ currency: "USD" }),
    makePayment({ status: "failed" }),
  ]) {
    const booking = makeBooking();
    const db = createMockSupabase({ booking });

    const res = await processVerifyPayment(
      {
        razorpay_order_id: "order_123",
        razorpay_payment_id: "pay_123",
        razorpay_signature: "sig_valid",
      },
      {
        verifySignature: () => true,
        getPayment: async () => badPayment,
        isTestMode: () => true,
        getSupabase: () => db.supabase,
      }
    );

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(db.bookingUpdates.length, 0);
  }

  // Missing stored razorpay_order_id on booking
  const bookingMissingOrder = makeBooking({ razorpay_order_id: null });
  const dbMissing = createMockSupabase({ booking: bookingMissingOrder });
  const resMissing = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => dbMissing.supabase,
    }
  );
  assert.equal(resMissing.status, 400);
  assert.equal(resMissing.body.success, false);
});

test("verify: does not confirm when DB update or reservation insert fails", async () => {
  const booking1 = makeBooking();
  const db1 = createMockSupabase({ booking: booking1, failBookingUpdate: true });
  const res1 = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db1.supabase,
    }
  );
  assert.equal(res1.status, 500);
  assert.equal(res1.body.success, false);

  const booking2 = makeBooking();
  const db2 = createMockSupabase({ booking: booking2, failReservationInsert: true });
  const res2 = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db2.supabase,
    }
  );
  assert.equal(res2.status, 500);
  assert.equal(res2.body.success, false);
  assert.equal(booking2.status, "pending");
});

test("verify: rejects expired, failed, or cancelled booking with captured payment if rooms unavailable and flags for manual review", async () => {
  for (const status of ["expired", "failed", "cancelled"] as const) {
    const booking = makeBooking({ status, room_category: "premium", rooms_requested: 1 });
    const db = createMockSupabase({
      booking,
      overlappingReservations: [
        { reference_code: "FRM-OTHER1", rooms_requested: 2, check_in: "2026-12-10", check_out: "2026-12-12" },
      ],
    });

    const res = await processVerifyPayment(
      {
        razorpay_order_id: "order_123",
        razorpay_payment_id: "pay_123",
        razorpay_signature: "sig_valid",
      },
      {
        verifySignature: () => true,
        getPayment: async () => makePayment(),
        isTestMode: () => true,
        getSupabase: () => db.supabase,
      }
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.success, false);
    assert.equal(res.body.flaggedForReview, true);
    assert.equal(db.bookingUpdates.length, 0);
    assert.equal(db.auditLogs.length, 1);
    assert.equal(db.auditLogs[0].action, "UNRESOLVED_CAPTURED_PAYMENT_REVIEW");
  }
});

test("verify: confirms expired booking with captured payment when rooms ARE available", async () => {
  const booking = makeBooking({ status: "expired", room_category: "premium", rooms_requested: 1 });
  const db = createMockSupabase({
    booking,
    overlappingReservations: [
      { reference_code: "FRM-OTHER1", rooms_requested: 1, check_in: "2026-12-10", check_out: "2026-12-12" },
    ],
  });

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(booking.status, "paid");
});

test("webhook: sends email only after DB confirmation, retries failed email safely, and prevents duplicates", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let emailAttempts = 0;

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: makePayment(),
      },
    },
  });

  // Attempt 1: DB succeeds, email delivery fails across all 3 retry attempts -> claim released, confirmation_email_sent stays false
  const res1 = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    retryDelayMs: 0,
    sendEmails: async () => {
      assert.equal(booking.status, "paid");
      assert.equal(db.reservationInserts.length, 1);
      emailAttempts += 1;
      return { success: false, customerSent: false };
    },
  });

  assert.equal(res1.status, 200);
  assert.equal(emailAttempts, 3);
  assert.equal(booking.confirmation_email_sent, false);
  assert.equal(booking.confirmation_email_claimed_at, null);

  // Attempt 2 (retry): Booking already paid, claim released -> retries email and marks sent = true
  const res2 = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    retryDelayMs: 0,
    sendEmails: async () => {
      emailAttempts += 1;
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res2.status, 200);
  assert.equal(emailAttempts, 4);
  assert.equal(booking.confirmation_email_sent, true);

  // Attempt 3 (duplicate): confirmation_email_sent is true -> skips email
  const res3 = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    retryDelayMs: 0,
    sendEmails: async () => {
      emailAttempts += 1;
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res3.status, 200);
  assert.equal(res3.body.duplicateSkipped, true);
  assert.equal(emailAttempts, 4);
});

test("webhook: returns 500 for retry and does NOT send email when DB confirmation fails", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking, failBookingUpdate: true });
  let emailCalled = false;

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: makePayment(),
      },
    },
  });

  const res = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    sendEmails: async () => {
      emailCalled = true;
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res.status, 500);
  assert.equal(res.body.retry, true);
  assert.equal(emailCalled, false);
});

test("webhook: flags unresolved captured payment on expired booking with no availability and does not send email", async () => {
  const booking = makeBooking({ status: "expired", room_category: "premium", rooms_requested: 1 });
  const db = createMockSupabase({
    booking,
    overlappingReservations: [
      { reference_code: "FRM-OTHER1", rooms_requested: 2, check_in: "2026-12-10", check_out: "2026-12-12" },
    ],
  });
  let emailCalled = false;

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: makePayment(),
      },
    },
  });

  const res = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    sendEmails: async () => {
      emailCalled = true;
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.rejected, "availability_exhausted");
  assert.equal(res.body.flaggedForReview, true);
  assert.equal(emailCalled, false);
  assert.equal(db.auditLogs.length, 1);
  assert.equal(db.auditLogs[0].action, "UNRESOLVED_CAPTURED_PAYMENT_REVIEW");
});

test("webhook: rejects invalid signature and does not touch DB or email", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let emailCalled = false;

  const res = await processRazorpayWebhookEvent("{}", "bad_sig", {
    verifyWebhookSignature: () => false,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    sendEmails: async () => {
      emailCalled = true;
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res.status, 400);
  assert.equal(emailCalled, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("webhook: simultaneous payment.captured and order.paid send only one confirmation email", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let emailCount = 0;

  const capturedPayload = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: makePayment() } },
  });
  const orderPaidPayload = JSON.stringify({
    event: "order.paid",
    payload: { payment: { entity: makePayment() }, order: { entity: { id: "order_123", status: "paid" } } },
  });

  const [resA, resB] = await Promise.all([
    processRazorpayWebhookEvent(capturedPayload, "sig", {
      verifyWebhookSignature: () => true,
      getPayment: async () => makePayment(),
      getSupabase: () => db.supabase,
      retryDelayMs: 0,
      sendEmails: async () => {
        emailCount += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { success: true, customerSent: true };
      },
    }),
    processRazorpayWebhookEvent(orderPaidPayload, "sig", {
      verifyWebhookSignature: () => true,
      getPayment: async () => makePayment(),
      getSupabase: () => db.supabase,
      retryDelayMs: 0,
      sendEmails: async () => {
        emailCount += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { success: true, customerSent: true };
      },
    }),
  ]);

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(emailCount, 1);
  assert.equal(booking.confirmation_email_sent, true);
});

test("webhook: retries temporary DB and email failures safely", async () => {
  const booking = makeBooking();
  // First DB update fails once, second succeeds; first email attempt fails once, second succeeds
  const db = createMockSupabase({ booking, failBookingUpdateCount: 1 });
  let emailAttempts = 0;

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: makePayment() } },
  });

  const res = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    retryDelayMs: 0,
    sendEmails: async () => {
      emailAttempts += 1;
      if (emailAttempts === 1) {
        return { success: false, customerSent: false };
      }
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.processed, true);
  assert.equal(booking.status, "paid");
  assert.equal(emailAttempts, 2);
  assert.equal(booking.confirmation_email_sent, true);
});
