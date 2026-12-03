-- ==============================================================================
-- HOTEL FREMONT: ATOMIC PAYMENT CONFIRMATION & PERSISTENT EMAIL IDEMPOTENCY
-- Prepare migration for Supabase SQL Editor (DO NOT auto-execute on production)
-- ==============================================================================

-- 1. Add persistent email claim timestamp column on bookings for concurrent webhook deduplication
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'bookings' AND column_name = 'confirmation_email_claimed_at'
  ) THEN
    ALTER TABLE public.bookings ADD COLUMN confirmation_email_claimed_at TIMESTAMPTZ;
  END IF;
END $$;

-- 2. Atomic database transaction for confirming a booking and syncing public.reservations
CREATE OR REPLACE FUNCTION public.confirm_booking_payment_atomic(
  p_booking_id UUID,
  p_order_id TEXT,
  p_payment_id TEXT,
  p_payment_method TEXT,
  p_paid_at TIMESTAMPTZ,
  p_room_name TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_target_status TEXT;
  v_res_id UUID;
BEGIN
  -- Lock the booking row for the duration of this transaction
  SELECT * INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Booking record not found.');
  END IF;

  IF v_booking.razorpay_order_id IS NULL OR v_booking.razorpay_order_id <> p_order_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order ID does not match stored booking order ID.');
  END IF;

  IF v_booking.status = 'paid'
     AND v_booking.razorpay_payment_id IS NOT NULL
     AND v_booking.razorpay_payment_id <> p_payment_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'Conflicting payment ID for an already paid booking.');
  END IF;

  IF v_booking.status IN ('checked_in', 'checked_out') THEN
    v_target_status := v_booking.status;
  ELSE
    v_target_status := 'paid';
  END IF;

  UPDATE public.bookings
  SET
    status = v_target_status,
    amount_paid = v_booking.total_amount,
    razorpay_payment_id = p_payment_id,
    payment_method = COALESCE(NULLIF(p_payment_method, ''), v_booking.payment_method, 'online'),
    paid_at = COALESCE(v_booking.paid_at, p_paid_at, now()),
    updated_at = now()
  WHERE id = v_booking.id;

  SELECT id INTO v_res_id
  FROM public.reservations
  WHERE reference_code = v_booking.booking_ref
  LIMIT 1
  FOR UPDATE;

  IF v_res_id IS NULL THEN
    INSERT INTO public.reservations (
      reference_code,
      full_name,
      phone,
      email,
      room_type,
      room_type_code,
      rooms_requested,
      check_in,
      check_out,
      guests,
      estimated_total,
      amount_paid,
      status,
      channel,
      special_request,
      razorpay_order_id,
      razorpay_payment_id,
      payment_method,
      paid_at
    ) VALUES (
      v_booking.booking_ref,
      v_booking.guest_name,
      v_booking.phone,
      v_booking.email,
      COALESCE(NULLIF(p_room_name, ''), v_booking.room_category),
      v_booking.room_category,
      COALESCE(v_booking.rooms_requested, 1),
      v_booking.check_in,
      v_booking.check_out,
      COALESCE(v_booking.guests, 1),
      v_booking.total_amount,
      v_booking.total_amount,
      'confirmed',
      'razorpay',
      v_booking.special_requests,
      p_order_id,
      p_payment_id,
      COALESCE(NULLIF(p_payment_method, ''), 'online'),
      COALESCE(v_booking.paid_at, p_paid_at, now())
    );
  ELSE
    UPDATE public.reservations
    SET
      status = 'confirmed',
      channel = 'razorpay',
      estimated_total = v_booking.total_amount,
      amount_paid = v_booking.total_amount,
      razorpay_order_id = p_order_id,
      razorpay_payment_id = p_payment_id,
      payment_method = COALESCE(NULLIF(p_payment_method, ''), 'online'),
      paid_at = COALESCE(v_booking.paid_at, p_paid_at, now()),
      updated_at = now()
    WHERE id = v_res_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'targetStatus', v_target_status,
    'bookingRef', v_booking.booking_ref
  );
END;
$$;

-- 3. Persistent atomic email-claim RPC to prevent duplicate emails from simultaneous webhooks
CREATE OR REPLACE FUNCTION public.claim_booking_confirmation_email(
  p_booking_id UUID,
  p_stale_after_seconds INTEGER DEFAULT 120
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claimed_id UUID;
BEGIN
  UPDATE public.bookings
  SET
    confirmation_email_claimed_at = now(),
    updated_at = now()
  WHERE id = p_booking_id
    AND COALESCE(confirmation_email_sent, false) = false
    AND (
      confirmation_email_claimed_at IS NULL
      OR confirmation_email_claimed_at < now() - make_interval(secs => GREATEST(10, p_stale_after_seconds))
    )
  RETURNING id INTO v_claimed_id;

  RETURN v_claimed_id IS NOT NULL;
END;
$$;

-- 4. Restrict execution strictly to service_role (revoke from PUBLIC, anon, authenticated)
REVOKE ALL ON FUNCTION public.confirm_booking_payment_atomic(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_booking_payment_atomic(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.claim_booking_confirmation_email(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_booking_confirmation_email(UUID, INTEGER) TO service_role;
