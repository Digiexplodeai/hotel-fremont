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
  failReservationInsert?: boolean;
}

function createMockSupabase(opts: MockDbOptions = {}) {
  const bookingUpdates: any[] = [];
  const reservationInserts: any[] = [];
  const reservationUpdates: any[] = [];

  const supabase = {
    from(table: string) {
      const state: {
        mode: "select" | "update" | "insert";
        payload?: any;
        filters: Record<string, any>;
        inFilters: Record<string, any[]>;
      } = {
        mode: "select",
        filters: {},
        inFilters: {},
      };

      const chain: any = {
        select() {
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
            return Promise.resolve({ data: opts.booking ?? null, error: null });
          }
          if (table === "reservations") {
            return Promise.resolve({ data: opts.existingReservation ?? null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve: any, reject: any) {
          if (state.mode === "update") {
            if (table === "bookings") {
              if (opts.failBookingUpdate) {
                return Promise.resolve({ error: { message: "Booking update failed" } }).then(resolve, reject);
              }
              bookingUpdates.push({ filters: state.filters, payload: state.payload });
              if (opts.booking) {
                Object.assign(opts.booking, state.payload);
              }
              return Promise.resolve({ error: null }).then(resolve, reject);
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

  return { supabase, bookingUpdates, reservationInserts, reservationUpdates };
}

test("verify: confirms booking on valid captured payment with matching order, exact amount, and INR", async () => {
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
      capturePayment: async () => {
        throw new Error("Should not capture already captured payment");
      },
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

test("verify: captures authorized payment within timeout and confirms booking", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  let captureCalled = false;

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment({ status: "authorized" }),
      capturePayment: async (paymentId, amountPaise, currency) => {
        captureCalled = true;
        assert.equal(paymentId, "pay_123");
        assert.equal(amountPaise, 482800);
        assert.equal(currency, "INR");
        return makePayment({ status: "captured" });
      },
      isTestMode: () => false,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(captureCalled, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(db.bookingUpdates[0].payload.status, "paid");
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
      capturePayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(getPaymentCalled, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: blocks manual capture when booking hold has expired", async () => {
  const booking = makeBooking({
    status: "pending",
    expires_at: "2020-01-01T00:00:00.000Z",
  });
  const db = createMockSupabase({ booking });
  let captureCalled = false;

  const res = await processVerifyPayment(
    {
      razorpay_order_id: "order_123",
      razorpay_payment_id: "pay_123",
      razorpay_signature: "sig_valid",
    },
    {
      verifySignature: () => true,
      getPayment: async () => makePayment({ status: "authorized" }),
      capturePayment: async () => {
        captureCalled = true;
        return makePayment();
      },
      isTestMode: () => true,
      getSupabase: () => db.supabase,
      now: () => new Date("2026-12-02T12:00:00.000Z"),
    }
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.equal(captureCalled, false);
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
      capturePayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 502);
  assert.equal(res.body.success, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: rejects when capture fails on authorized payment", async () => {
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
      capturePayment: async () => {
        throw new Error("Capture rejected");
      },
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 502);
  assert.equal(res.body.success, false);
  assert.equal(db.bookingUpdates.length, 0);
});

test("verify: rejects order ID, amount, and currency mismatches", async () => {
  for (const badPayment of [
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
        capturePayment: async () => makePayment(),
        isTestMode: () => true,
        getSupabase: () => db.supabase,
      }
    );

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(db.bookingUpdates.length, 0);
  }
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
      capturePayment: async () => makePayment(),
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
      capturePayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db2.supabase,
    }
  );
  assert.equal(res2.status, 500);
  assert.equal(res2.body.success, false);
  // Booking status was rolled back to pending
  assert.equal(booking2.status, "pending");
});

test("verify: rejects expired/cancelled booking with captured payment if rooms are unavailable", async () => {
  const booking = makeBooking({ status: "expired", room_category: "premium", rooms_requested: 1 });
  // Premium has 2 total rooms; 2 already booked on overlapping dates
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
      capturePayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.equal(db.bookingUpdates.length, 0);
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
      capturePayment: async () => makePayment(),
      isTestMode: () => true,
      getSupabase: () => db.supabase,
    }
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(booking.status, "paid");
});

test("webhook: sends email only after DB confirmation and is idempotent on retries", async () => {
  const booking = makeBooking();
  const db = createMockSupabase({ booking });
  const eventsOrder: string[] = [];

  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: makePayment(),
      },
    },
  });

  const res1 = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    sendEmails: async () => {
      assert.equal(booking.status, "paid");
      assert.equal(db.reservationInserts.length, 1);
      eventsOrder.push("email_sent");
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res1.status, 200);
  assert.equal(res1.body.processed, true);
  assert.deepEqual(eventsOrder, ["email_sent"]);
  assert.equal(booking.confirmation_email_sent, true);

  // Duplicate webhook retry should skip sending email again
  const res2 = await processRazorpayWebhookEvent(payload, "valid_sig", {
    verifyWebhookSignature: () => true,
    getPayment: async () => makePayment(),
    getSupabase: () => db.supabase,
    sendEmails: async () => {
      eventsOrder.push("duplicate_email");
      return { success: true, customerSent: true };
    },
  });

  assert.equal(res2.status, 200);
  assert.equal(res2.body.duplicateSkipped, true);
  assert.deepEqual(eventsOrder, ["email_sent"]);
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
