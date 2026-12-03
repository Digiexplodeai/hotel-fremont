const ROOM_CATALOG = [
  { code: "deluxe", slug: "deluxe-room", name: "Deluxe Room", totalRooms: 9, roomsTotal: 9 },
  { code: "super-deluxe", slug: "super-deluxe-room", name: "Super Deluxe Room", totalRooms: 10, roomsTotal: 10 },
  { code: "premium", slug: "premium-room", name: "Premium Room", totalRooms: 2, roomsTotal: 2 },
] as const;

export interface RazorpayPaymentEntity {
  id?: string;
  order_id?: string;
  status?: string;
  amount?: number;
  currency?: string;
  method?: string;
}

export interface RazorpayOrderEntity {
  id?: string;
  status?: string;
  amount?: number;
  amount_paid?: number;
  currency?: string;
}

export interface BookingRecord {
  id: string;
  booking_ref: string;
  access_token: string;
  guest_name: string;
  phone: string;
  email: string;
  room_category: string;
  rooms_requested?: number | null;
  rooms_count?: number | null;
  check_in: string;
  check_out: string;
  nights: number;
  guests: number;
  total_amount: number | string;
  currency?: string | null;
  status: string;
  razorpay_order_id?: string | null;
  razorpay_payment_id?: string | null;
  payment_method?: string | null;
  paid_at?: string | null;
  expires_at?: string | null;
  special_requests?: string | null;
  confirmation_email_sent?: boolean | null;
  confirmation_email_sent_at?: string | null;
  confirmation_email_claimed_at?: string | null;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    shouldRetry?: (result: T) => boolean;
    shouldRetryError?: (err: unknown) => boolean;
  } = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 150;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      if (options.shouldRetry && options.shouldRetry(result) && attempt < maxAttempts) {
        await sleep(baseDelayMs * attempt);
        continue;
      }
      return result;
    } catch (err) {
      lastError = err;
      const retryable = options.shouldRetryError ? options.shouldRetryError(err) : true;
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      await sleep(baseDelayMs * attempt);
    }
  }

  throw lastError;
}

export interface PaymentValidationResult {
  valid: boolean;
  error?: string;
  expectedAmountPaise: number;
}

export function getExpectedAmountPaise(totalAmount: number | string): number {
  const numeric = Number(totalAmount);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.round(numeric * 100);
}

export function isBookingExpired(booking: Pick<BookingRecord, "status" | "expires_at">, now: Date = new Date()): boolean {
  if (booking.status === "expired") return true;
  if (booking.status === "pending" && booking.expires_at) {
    const expiresAtMs = new Date(booking.expires_at).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= now.getTime()) {
      return true;
    }
  }
  return false;
}

export function isBookingCancelled(booking: Pick<BookingRecord, "status">): boolean {
  return booking.status === "cancelled";
}

export function isBookingFailed(booking: Pick<BookingRecord, "status">): boolean {
  return booking.status === "failed";
}

export function isBookingInactiveOrExpired(
  booking: Pick<BookingRecord, "status" | "expires_at">,
  now: Date = new Date()
): boolean {
  return isBookingExpired(booking, now) || isBookingCancelled(booking) || isBookingFailed(booking);
}

export function validateRazorpayPaymentForBooking(
  payment: RazorpayPaymentEntity | null | undefined,
  booking: Pick<BookingRecord, "razorpay_order_id" | "total_amount" | "currency">,
  expectedOrderId: string,
  expectedPaymentId?: string
): PaymentValidationResult {
  const expectedAmountPaise = getExpectedAmountPaise(booking.total_amount);

  if (expectedAmountPaise <= 0) {
    return { valid: false, error: "Invalid booking total amount.", expectedAmountPaise };
  }

  if (!expectedOrderId) {
    return { valid: false, error: "Missing Razorpay order ID.", expectedAmountPaise };
  }

  if (!booking.razorpay_order_id || booking.razorpay_order_id !== expectedOrderId) {
    return {
      valid: false,
      error: "Order ID does not match the stored booking order ID.",
      expectedAmountPaise,
    };
  }

  if (!payment) {
    return {
      valid: false,
      error: "Payment details could not be verified with Razorpay.",
      expectedAmountPaise,
    };
  }

  if (!payment.id || (expectedPaymentId && payment.id !== expectedPaymentId)) {
    return {
      valid: false,
      error: "Payment ID mismatch.",
      expectedAmountPaise,
    };
  }

  if (payment.order_id !== expectedOrderId) {
    return {
      valid: false,
      error: "Payment order ID mismatch.",
      expectedAmountPaise,
    };
  }

  const expectedCurrency = (booking.currency || "INR").toUpperCase();
  const paymentCurrency = String(payment.currency || "").toUpperCase();
  if (paymentCurrency !== "INR" || paymentCurrency !== expectedCurrency) {
    return {
      valid: false,
      error: `Invalid payment currency: expected INR, received ${paymentCurrency || "unknown"}.`,
      expectedAmountPaise,
    };
  }

  if (Number(payment.amount) !== expectedAmountPaise) {
    return {
      valid: false,
      error: `Payment amount mismatch: expected ${expectedAmountPaise} paise, received ${payment.amount ?? "unknown"}.`,
      expectedAmountPaise,
    };
  }

  if (payment.status !== "captured") {
    return {
      valid: false,
      error: `Payment is not captured (status: ${payment.status || "unknown"}).`,
      expectedAmountPaise,
    };
  }

  return { valid: true, expectedAmountPaise };
}

export function resolveRoomConfig(roomCategory: string) {
  return ROOM_CATALOG.find(
    (r) =>
      r.code === roomCategory ||
      r.slug === roomCategory ||
      r.name.toLowerCase() === roomCategory.toLowerCase()
  );
}

export function getCategoryTotalRooms(roomCategory: string): number {
  const room = resolveRoomConfig(roomCategory);
  if (room) return room.totalRooms;
  const rc = roomCategory.toLowerCase();
  if (rc === "deluxe-room" || rc === "deluxe") return 9;
  if (rc === "super-deluxe" || rc === "super-deluxe-room") return 10;
  if (rc === "premium" || rc === "premium-room") return 2;
  return 1;
}

export async function checkBookingAvailability(
  supabase: any,
  booking: Pick<BookingRecord, "booking_ref" | "room_category" | "rooms_requested" | "rooms_count" | "check_in" | "check_out">,
  now: Date = new Date()
): Promise<{ available: boolean; roomsRemaining: number; error?: string }> {
  const room = resolveRoomConfig(booking.room_category);
  const roomCode = room?.code || booking.room_category;
  const roomSlug = room?.slug || roomCode;
  const roomName = room?.name || booking.room_category;
  const totalCategoryRooms = getCategoryTotalRooms(booking.room_category);
  const requestedRooms = Math.max(1, Number(booking.rooms_requested || booking.rooms_count || 1));

  if (requestedRooms > totalCategoryRooms) {
    return {
      available: false,
      roomsRemaining: 0,
      error: `Requested ${requestedRooms} rooms exceeds total inventory (${totalCategoryRooms}).`,
    };
  }

  const { data: overlappingBookings, error: bErr } = await supabase
    .from("bookings")
    .select("booking_ref, rooms_requested, rooms_count, check_in, check_out, status, expires_at")
    .or(`room_category.eq.${roomCode},room_category.eq.${roomSlug}`)
    .in("status", ["paid", "pending", "checked_in"])
    .lt("check_in", booking.check_out)
    .gt("check_out", booking.check_in);

  if (bErr) {
    return { available: false, roomsRemaining: 0, error: "Failed to verify room availability." };
  }

  const { data: overlappingReservations, error: rErr } = await supabase
    .from("reservations")
    .select("reference_code, rooms_requested, check_in, check_out")
    .or(`room_type_code.eq.${roomCode},room_type.ilike.%${roomName}%`)
    .in("status", ["confirmed", "converted", "paid", "checked_in"])
    .lt("check_in", booking.check_out)
    .gt("check_out", booking.check_in);

  if (rErr) {
    return { available: false, roomsRemaining: 0, error: "Failed to verify reservation availability." };
  }

  const activeReservations = (overlappingReservations || []).filter(
    (r: any) => r.reference_code !== booking.booking_ref
  );
  const countedRefs = new Set(activeReservations.map((r: any) => r.reference_code).filter(Boolean));

  const activeBookings = (overlappingBookings || []).filter((b: any) => {
    if (b.booking_ref === booking.booking_ref) return false;
    if (b.booking_ref && countedRefs.has(b.booking_ref)) return false;
    if (b.status === "paid" || b.status === "checked_in") return true;
    if (b.status === "pending" && b.expires_at && new Date(b.expires_at) > now) return true;
    return false;
  });

  const [inY, inM, inD] = booking.check_in.split("-").map(Number);
  const [outY, outM, outD] = booking.check_out.split("-").map(Number);
  const dInUtc = new Date(Date.UTC(inY, inM - 1, inD));
  const dOutUtc = new Date(Date.UTC(outY, outM - 1, outD));
  const stayDays = Math.max(1, Math.round((dOutUtc.getTime() - dInUtc.getTime()) / (1000 * 3600 * 24)));

  const occupancyByDate: Record<string, number> = {};
  for (let i = 0; i < stayDays; i++) {
    const cur = new Date(dInUtc);
    cur.setUTCDate(cur.getUTCDate() + i);
    occupancyByDate[cur.toISOString().slice(0, 10)] = 0;
  }

  for (const res of activeReservations) {
    const count = Number(res.rooms_requested || 1);
    for (const night of Object.keys(occupancyByDate)) {
      if (res.check_in <= night && res.check_out > night) {
        occupancyByDate[night] = (occupancyByDate[night] || 0) + count;
      }
    }
  }

  for (const b of activeBookings) {
    const count = Number(b.rooms_count || b.rooms_requested || 1);
    for (const night of Object.keys(occupancyByDate)) {
      if (b.check_in <= night && b.check_out > night) {
        occupancyByDate[night] = (occupancyByDate[night] || 0) + count;
      }
    }
  }

  const peakOccupied = Math.max(0, ...Object.values(occupancyByDate));
  const roomsRemaining = Math.max(0, totalCategoryRooms - peakOccupied);

  if (peakOccupied + requestedRooms > totalCategoryRooms) {
    return {
      available: false,
      roomsRemaining,
      error: `Only ${roomsRemaining} room(s) available for ${roomName} on the selected dates.`,
    };
  }

  return { available: true, roomsRemaining };
}

export async function flagCapturedPaymentForManualReview(
  supabase: any,
  booking: Pick<BookingRecord, "id" | "booking_ref" | "status" | "total_amount">,
  params: {
    orderId: string;
    paymentId?: string;
    reason: string;
    source: "verify" | "webhook";
  }
): Promise<void> {
  try {
    await supabase.from("audit_logs").insert({
      action: "UNRESOLVED_CAPTURED_PAYMENT_REVIEW",
      entity_type: "booking",
      entity_id: booking.booking_ref,
      user_email: "system",
      changes: {
        outcome: "blocked",
        source: params.source,
        bookingId: booking.id,
        bookingStatus: booking.status,
        orderId: params.orderId,
        paymentId: params.paymentId || null,
        totalAmount: booking.total_amount,
        details: params.reason,
      },
      created_at: new Date().toISOString(),
    });
  } catch {
    // Non-blocking audit log fallback
  }
}

export async function confirmBookingAndReservationInDb(
  supabase: any,
  booking: BookingRecord,
  params: {
    orderId: string;
    paymentId: string;
    paymentMethod: string;
    paidAt?: string;
    retryDelayMs?: number;
  }
): Promise<{ success: boolean; targetStatus: string; error?: string }> {
  return withRetry(
    () => executeConfirmBookingAndReservationInDb(supabase, booking, params),
    {
      maxAttempts: 3,
      baseDelayMs: params.retryDelayMs ?? 150,
      shouldRetry: (res) =>
        !res.success &&
        !res.error?.includes("Conflicting payment ID") &&
        !res.error?.includes("Order ID does not match"),
    }
  );
}

async function executeConfirmBookingAndReservationInDb(
  supabase: any,
  booking: BookingRecord,
  params: {
    orderId: string;
    paymentId: string;
    paymentMethod: string;
    paidAt?: string;
  }
): Promise<{ success: boolean; targetStatus: string; error?: string }> {
  const previousStatus = booking.status;
  if (
    previousStatus === "paid" &&
    booking.razorpay_payment_id &&
    booking.razorpay_payment_id !== params.paymentId
  ) {
    return {
      success: false,
      targetStatus: previousStatus,
      error: "Conflicting payment ID for an already paid booking.",
    };
  }

  const paidAt = booking.paid_at || params.paidAt || new Date().toISOString();
  const isAlreadyOperational = ["checked_in", "checked_out"].includes(previousStatus);
  const targetStatus = isAlreadyOperational ? previousStatus : "paid";
  const nowIso = new Date().toISOString();
  const room = resolveRoomConfig(booking.room_category);
  const roomName = room?.name || booking.room_category;

  // Prefer single-transaction PostgreSQL RPC when available
  if (typeof supabase.rpc === "function") {
    try {
      const { data: rpcData, error: rpcErr } = await supabase.rpc("confirm_booking_payment_atomic", {
        p_booking_id: booking.id,
        p_order_id: params.orderId,
        p_payment_id: params.paymentId,
        p_payment_method: params.paymentMethod || "online",
        p_paid_at: paidAt,
        p_room_name: roomName,
      });

      if (!rpcErr && rpcData) {
        if (rpcData.success) {
          return { success: true, targetStatus: rpcData.targetStatus || targetStatus };
        }
        return {
          success: false,
          targetStatus,
          error: rpcData.error || "Atomic booking confirmation rejected.",
        };
      }

      const code = rpcErr?.code || "";
      const isMissingRpc = code === "42883" || code === "PGRST202" || String(rpcErr?.message || "").includes("Could not find the function");
      if (rpcErr && !isMissingRpc) {
        return {
          success: false,
          targetStatus,
          error: rpcErr.message || "Atomic booking confirmation failed.",
        };
      }
    } catch {
      // Fall back to application-level compensating transaction
    }
  }

  const { error: updateError } = await supabase
    .from("bookings")
    .update({
      status: targetStatus,
      amount_paid: booking.total_amount,
      razorpay_payment_id: params.paymentId,
      payment_method: params.paymentMethod,
      paid_at: paidAt,
      updated_at: nowIso,
    })
    .eq("id", booking.id);

  if (updateError) {
    return {
      success: false,
      targetStatus,
      error: updateError.message || "Failed to update booking record.",
    };
  }

  const { data: existingRes, error: resFetchErr } = await supabase
    .from("reservations")
    .select("id")
    .eq("reference_code", booking.booking_ref)
    .maybeSingle();

  if (resFetchErr) {
    await rollbackBookingStatus(supabase, booking, previousStatus);
    return {
      success: false,
      targetStatus,
      error: resFetchErr.message || "Failed to query reservation record.",
    };
  }

  if (!existingRes) {
    const { error: insertErr } = await supabase.from("reservations").insert({
      reference_code: booking.booking_ref,
      full_name: booking.guest_name,
      phone: booking.phone,
      email: booking.email,
      room_type: roomName,
      room_type_code: booking.room_category,
      rooms_requested: booking.rooms_requested || 1,
      check_in: booking.check_in,
      check_out: booking.check_out,
      guests: booking.guests || 1,
      estimated_total: booking.total_amount,
      amount_paid: booking.total_amount,
      status: "confirmed",
      channel: "razorpay",
      special_request: booking.special_requests,
      razorpay_order_id: params.orderId,
      razorpay_payment_id: params.paymentId,
      payment_method: params.paymentMethod,
      paid_at: paidAt,
    });

    if (insertErr) {
      await rollbackBookingStatus(supabase, booking, previousStatus);
      return {
        success: false,
        targetStatus,
        error: insertErr.message || "Failed to create reservation record.",
      };
    }
  } else {
    const { error: resUpdateErr } = await supabase
      .from("reservations")
      .update({
        status: "confirmed",
        channel: "razorpay",
        estimated_total: booking.total_amount,
        amount_paid: booking.total_amount,
        razorpay_order_id: params.orderId,
        razorpay_payment_id: params.paymentId,
        payment_method: params.paymentMethod,
        paid_at: paidAt,
        updated_at: nowIso,
      })
      .eq("id", existingRes.id);

    if (resUpdateErr) {
      await rollbackBookingStatus(supabase, booking, previousStatus);
      return {
        success: false,
        targetStatus,
        error: resUpdateErr.message || "Failed to update reservation record.",
      };
    }
  }

  return { success: true, targetStatus };
}

async function rollbackBookingStatus(supabase: any, booking: BookingRecord, previousStatus: string) {
  if (["checked_in", "checked_out", "paid"].includes(previousStatus)) return;
  try {
    await supabase
      .from("bookings")
      .update({
        status: previousStatus,
        amount_paid: 0,
        razorpay_payment_id: booking.razorpay_payment_id ?? null,
        payment_method: booking.payment_method ?? null,
        paid_at: booking.paid_at ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", booking.id);
  } catch {
    // Best-effort rollback
  }
}

export interface VerifyPaymentDeps {
  verifySignature: (params: { orderId: string; paymentId: string; signature: string }) => boolean;
  getPayment: (paymentId: string) => Promise<RazorpayPaymentEntity>;
  isTestMode: () => boolean;
  getSupabase: () => any;
  revalidate?: () => void;
  now?: () => Date;
}

export async function processVerifyPayment(
  body: any,
  deps: VerifyPaymentDeps
): Promise<{ status: number; body: Record<string, any> }> {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    booking_ref,
    access_token,
  } = body || {};

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return {
      status: 400,
      body: { success: false, error: "Missing required Razorpay payment verification parameters." },
    };
  }

  const isValidSig = deps.verifySignature({
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
  });

  if (!isValidSig) {
    return {
      status: 400,
      body: { success: false, error: "Payment verification failed. Signature mismatch." },
    };
  }

  const supabase = deps.getSupabase();
  if (!supabase) {
    return {
      status: 503,
      body: { success: false, error: "Database service unavailable. Cannot confirm booking." },
    };
  }

  let query = supabase.from("bookings").select("*");
  if (booking_ref && access_token) {
    query = query.eq("booking_ref", booking_ref).eq("access_token", access_token);
  } else {
    query = query.eq("razorpay_order_id", razorpay_order_id);
  }

  const { data: booking, error: fetchError } = await query.maybeSingle();
  if (fetchError || !booking) {
    return {
      status: 404,
      body: { success: false, error: "Booking record not found for this transaction." },
    };
  }

  if (!booking.razorpay_order_id || booking.razorpay_order_id !== razorpay_order_id) {
    return {
      status: 400,
      body: { success: false, error: "Order ID does not match the stored booking order ID." },
    };
  }

  const now = deps.now ? deps.now() : new Date();
  const isInactiveOrExpired = isBookingInactiveOrExpired(booking, now);

  let paymentDetails: RazorpayPaymentEntity | null = null;
  try {
    paymentDetails = await deps.getPayment(razorpay_payment_id);
  } catch {
    return {
      status: 502,
      body: { success: false, error: "Unable to verify payment status with Razorpay." },
    };
  }

  if (!paymentDetails) {
    return {
      status: 502,
      body: { success: false, error: "Payment details not returned by Razorpay." },
    };
  }

  const validation = validateRazorpayPaymentForBooking(
    paymentDetails,
    booking,
    razorpay_order_id,
    razorpay_payment_id
  );
  if (!validation.valid) {
    if (paymentDetails.status === "authorized") {
      const authorizedCheck = validateRazorpayPaymentForBooking(
        { ...paymentDetails, status: "captured" },
        booking,
        razorpay_order_id,
        razorpay_payment_id
      );
      if (authorizedCheck.valid) {
        return {
          status: 202,
          body: {
            success: false,
            paymentProcessing: true,
            paymentStatus: "AUTHORIZED",
            bookingRef: booking.booking_ref,
            accessToken: booking.access_token,
            error:
              "Your payment is currently being processed by your bank/Razorpay. Please do not pay again — your booking will confirm automatically once captured.",
          },
        };
      }
    }

    if (paymentDetails.status === "captured") {
      await flagCapturedPaymentForManualReview(supabase, booking, {
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        reason: validation.error || "Captured payment failed validation",
        source: "verify",
      });
    }
    return {
      status: 400,
      body: { success: false, error: validation.error || "Payment verification failed." },
    };
  }

  if (isInactiveOrExpired) {
    const availability = await checkBookingAvailability(supabase, booking, now);
    if (!availability.available) {
      await flagCapturedPaymentForManualReview(supabase, booking, {
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        reason: `Captured payment on ${booking.status} booking with no availability: ${availability.error || "inventory exhausted"}`,
        source: "verify",
      });
      return {
        status: 409,
        body: {
          success: false,
          flaggedForReview: true,
          error:
            availability.error ||
            "Room availability is no longer available for this booking. Payment has been flagged for manual review.",
        },
      };
    }
  }

  const dbResult = await confirmBookingAndReservationInDb(supabase, booking, {
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    paymentMethod: paymentDetails.method || "online",
  });

  if (!dbResult.success) {
    if (dbResult.error?.includes("Conflicting payment ID")) {
      await flagCapturedPaymentForManualReview(supabase, booking, {
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        reason: dbResult.error,
        source: "verify",
      });
    }
    return {
      status: dbResult.error?.includes("Conflicting payment ID") ? 409 : 500,
      body: { success: false, error: dbResult.error || "Database confirmation failed." },
    };
  }

  try {
    deps.revalidate?.();
  } catch {}

  return {
    status: 200,
    body: {
      success: true,
      bookingRef: booking.booking_ref,
      accessToken: booking.access_token,
      isTestMode: deps.isTestMode(),
      paymentStatus: "PAID",
      bookingStatus: "CONFIRMED",
      paymentGateway: "Razorpay",
    },
  };
}

export interface WebhookDeps {
  verifyWebhookSignature: (params: { rawBody: string; signature: string }) => boolean;
  getPayment: (paymentId: string) => Promise<RazorpayPaymentEntity>;
  getSupabase: () => any;
  sendEmails: (data: any) => Promise<{ success: boolean; customerSent?: boolean }>;
  revalidate?: () => void;
  now?: () => Date;
  retryDelayMs?: number;
}

async function claimConfirmationEmail(supabase: any, bookingId: string): Promise<boolean> {
  if (typeof supabase.rpc === "function") {
    try {
      const { data, error } = await supabase.rpc("claim_booking_confirmation_email", {
        p_booking_id: bookingId,
        p_stale_after_seconds: 120,
      });
      if (!error && typeof data === "boolean") {
        return data;
      }
    } catch {
      // Fall back to conditional update
    }
  }

  try {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from("bookings")
      .update({
        confirmation_email_claimed_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", bookingId)
      .eq("confirmation_email_sent", false)
      .is("confirmation_email_claimed_at", null)
      .select("id");

    if (error) return false;
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

async function releaseConfirmationEmailClaim(supabase: any, bookingId: string): Promise<void> {
  try {
    await supabase
      .from("bookings")
      .update({
        confirmation_email_claimed_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", bookingId)
      .eq("confirmation_email_sent", false);
  } catch {
    // Best-effort claim release
  }
}

export async function processRazorpayWebhookEvent(
  rawBody: string,
  signature: string | null,
  deps: WebhookDeps
): Promise<{ status: number; body: Record<string, any> }> {
  if (!signature) {
    return { status: 400, body: { error: "Missing signature header." } };
  }

  const isValid = deps.verifyWebhookSignature({ rawBody, signature });
  if (!isValid) {
    return { status: 400, body: { error: "Invalid signature." } };
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "Invalid JSON payload." } };
  }

  const supabase = deps.getSupabase();
  if (!supabase) {
    return { status: 500, body: { status: "error", retry: true, error: "DB unavailable" } };
  }

  const eventType = event.event;

  if (eventType === "payment.captured" || eventType === "order.paid") {
    const paymentEntity: RazorpayPaymentEntity | undefined = event.payload?.payment?.entity;
    const orderEntity: RazorpayOrderEntity | undefined = event.payload?.order?.entity;

    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = paymentEntity?.id;

    if (!orderId) {
      return { status: 200, body: { status: "ok", warning: "No order ID in payload" } };
    }

    const { data: booking, error: fetchErr } = await supabase
      .from("bookings")
      .select("*")
      .eq("razorpay_order_id", orderId)
      .maybeSingle();

    if (fetchErr) {
      return { status: 500, body: { status: "error", retry: true, error: "Failed to fetch booking" } };
    }

    if (!booking) {
      return { status: 200, body: { status: "ok", note: "Booking not found" } };
    }

    const alreadyConfirmed = ["paid", "checked_in", "checked_out"].includes(booking.status);
    if (alreadyConfirmed && booking.confirmation_email_sent === true) {
      return {
        status: 200,
        body: {
          status: "ok",
          duplicateSkipped: true,
          bookingRef: booking.booking_ref,
          note: "Confirmation email already sent",
        },
      };
    }

    let verifiedPayment: RazorpayPaymentEntity | null = paymentEntity || null;
    if ((!verifiedPayment || verifiedPayment.status !== "captured") && paymentId) {
      try {
        verifiedPayment = await deps.getPayment(paymentId);
      } catch {
        return {
          status: 500,
          body: { status: "error", retry: true, error: "Failed to verify payment with Razorpay" },
        };
      }
    }

    const validation = validateRazorpayPaymentForBooking(verifiedPayment, booking, orderId, paymentId);
    if (!validation.valid) {
      if (verifiedPayment?.status === "captured") {
        await flagCapturedPaymentForManualReview(supabase, booking, {
          orderId,
          paymentId: paymentId || verifiedPayment?.id,
          reason: validation.error || "Webhook captured payment failed validation",
          source: "webhook",
        });
      }
      return {
        status: 200,
        body: {
          status: "ok",
          rejected: validation.error || "Payment validation failed",
          flaggedForReview: verifiedPayment?.status === "captured",
          bookingRef: booking.booking_ref,
        },
      };
    }

    const now = deps.now ? deps.now() : new Date();
    if (!alreadyConfirmed && isBookingInactiveOrExpired(booking, now)) {
      const availability = await checkBookingAvailability(supabase, booking, now);
      if (!availability.available) {
        await flagCapturedPaymentForManualReview(supabase, booking, {
          orderId,
          paymentId: paymentId || verifiedPayment?.id,
          reason: `Webhook captured payment on ${booking.status} booking with no availability: ${availability.error || "inventory exhausted"}`,
          source: "webhook",
        });
        return {
          status: 200,
          body: {
            status: "ok",
            rejected: "availability_exhausted",
            flaggedForReview: true,
            error: availability.error,
            bookingRef: booking.booking_ref,
          },
        };
      }
    }

    const resolvedPaymentId = paymentId || verifiedPayment?.id || booking.razorpay_payment_id || "";
    const dbResult = await confirmBookingAndReservationInDb(supabase, booking, {
      orderId,
      paymentId: resolvedPaymentId,
      paymentMethod: verifiedPayment?.method || booking.payment_method || "online",
      paidAt: now.toISOString(),
      retryDelayMs: deps.retryDelayMs,
    });

    if (!dbResult.success) {
      if (dbResult.error?.includes("Conflicting payment ID")) {
        await flagCapturedPaymentForManualReview(supabase, booking, {
          orderId,
          paymentId: resolvedPaymentId,
          reason: dbResult.error,
          source: "webhook",
        });
        return {
          status: 200,
          body: {
            status: "ok",
            rejected: "conflicting_payment_id",
            flaggedForReview: true,
            bookingRef: booking.booking_ref,
          },
        };
      }
      return {
        status: 500,
        body: {
          status: "error",
          retry: true,
          error: dbResult.error || "Database confirmation failed",
        },
      };
    }

    try {
      deps.revalidate?.();
    } catch {}

    if (booking.confirmation_email_sent !== true) {
      const claimed = await claimConfirmationEmail(supabase, booking.id);
      if (!claimed) {
        return {
          status: 200,
          body: {
            status: "ok",
            processed: true,
            duplicateEmailSkipped: true,
            bookingRef: booking.booking_ref,
          },
        };
      }

      try {
        const roomConfig = resolveRoomConfig(booking.room_category);
        const emailResult = await withRetry(
          () =>
            deps.sendEmails({
              bookingRef: booking.booking_ref,
              accessToken: booking.access_token,
              guestName: booking.guest_name,
              phone: booking.phone,
              email: booking.email,
              roomCategory: roomConfig?.name || booking.room_category,
              roomsRequested: booking.rooms_requested || 1,
              checkIn: booking.check_in,
              checkOut: booking.check_out,
              nights: booking.nights,
              guests: booking.guests,
              totalAmount: Number(booking.total_amount),
              currency: booking.currency || "INR",
              razorpayPaymentId: resolvedPaymentId,
              specialRequests: booking.special_requests || undefined,
            }),
          {
            maxAttempts: 3,
            baseDelayMs: deps.retryDelayMs ?? 150,
            shouldRetry: (r) => !(r?.customerSent || r?.success),
          }
        );

        if (emailResult?.customerSent || emailResult?.success) {
          await supabase
            .from("bookings")
            .update({
              confirmation_email_sent: true,
              confirmation_email_sent_at: new Date().toISOString(),
            })
            .eq("id", booking.id);
        } else {
          await releaseConfirmationEmailClaim(supabase, booking.id);
        }
      } catch {
        // Release claim so a subsequent webhook retry can safely attempt email delivery
        await releaseConfirmationEmailClaim(supabase, booking.id);
      }
    }

    return {
      status: 200,
      body: {
        status: "ok",
        processed: true,
        bookingRef: booking.booking_ref,
      },
    };
  }

  if (eventType === "payment.failed") {
    const paymentEntity = event.payload?.payment?.entity;
    const orderId = paymentEntity?.order_id;
    if (orderId) {
      const { error: failErr } = await supabase
        .from("bookings")
        .update({
          status: "failed",
          updated_at: new Date().toISOString(),
        })
        .eq("razorpay_order_id", orderId)
        .eq("status", "pending");
      if (failErr) {
        return { status: 500, body: { status: "error", retry: true, error: "Failed to log payment failure" } };
      }
    }
    return { status: 200, body: { status: "ok", paymentFailedLogged: true } };
  }

  return { status: 200, body: { status: "ok", ignored: eventType } };
}
