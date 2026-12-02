import "server-only";
import crypto from "crypto";

export interface CreateOrderParams {
  amountPaise: number;
  currency?: string;
  receipt: string;
  notes?: Record<string, string>;
}

export interface RazorpayOrderResponse {
  id: string;
  entity: string;
  amount: number;
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt: string;
  status: string;
  attempts: number;
  created_at: number;
}

export function isRazorpayKeyValid(keyId: string | undefined | null): boolean {
  if (!keyId || typeof keyId !== "string") return false;
  const trimmed = keyId.trim();
  return trimmed.startsWith("rzp_live_") || trimmed.startsWith("rzp_test_");
}

export function isRazorpayTestMode(): boolean {
  const keyId = (process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "").trim();
  if (keyId.startsWith("rzp_live_")) return false;
  if (keyId.startsWith("rzp_test_")) return true;
  if (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production") {
    return false;
  }
  return true;
}

export function isTestCleanupAllowed(): boolean {
  // Disabled in all environments until a separate test database is configured.
  return false;
}

export function getRazorpayCredentials() {
  const keyId = (process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();

  if (!keyId || !keySecret || !isRazorpayKeyValid(keyId)) {
    throw new Error(
      "Razorpay credentials missing or invalid. Please configure valid RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in environment variables."
    );
  }

  const isTestMode = isRazorpayTestMode();
  return { keyId, keySecret, isTestMode };
}

/**
 * Fetches verified payment entity directly from Razorpay API.
 */
export async function getRazorpayPayment(paymentId: string): Promise<any> {
  const { keyId, keySecret } = getRazorpayCredentials();
  const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  const response = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
    method: "GET",
    headers: {
      Authorization: `Basic ${authHeader}`,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(`Failed to fetch payment details for ${paymentId}: ${response.status} ${errorBody}`);
  }

  return await response.json();
}

/**
 * Captures an authorized Razorpay payment directly via API.
 */
export async function captureRazorpayPayment(
  paymentId: string,
  amountPaise: number,
  currency = "INR"
): Promise<any> {
  const { keyId, keySecret } = getRazorpayCredentials();
  const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  const response = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}/capture`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${authHeader}`,
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency,
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(`Razorpay payment capture failed for ${paymentId}: ${response.status} ${errorBody}`);
  }

  return await response.json();
}

/**
 * Creates an order directly with the Razorpay API.
 * Uses HTTP Basic Authentication with server-only key & secret.
 */
export async function createRazorpayOrder(
  params: CreateOrderParams
): Promise<RazorpayOrderResponse> {
  const { keyId, keySecret } = getRazorpayCredentials();

  const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${authHeader}`,
    },
    body: JSON.stringify({
      amount: params.amountPaise,
      currency: params.currency || "INR",
      receipt: params.receipt,
      notes: params.notes || {},
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    console.error("[Razorpay API Error] Status:", response.status, "Receipt:", params.receipt);
    throw new Error(`Razorpay order creation failed: ${response.status} ${response.statusText}`);
  }

  const orderData: RazorpayOrderResponse = await response.json();
  return orderData;
}

/**
 * Verifies Razorpay checkout signature using HMAC SHA256 and timing-safe comparison.
 */
export function verifyRazorpayPaymentSignature({
  orderId,
  paymentId,
  signature,
}: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  try {
    const { keySecret } = getRazorpayCredentials();
    const payload = `${orderId}|${paymentId}`;
    const expectedSignature = crypto
      .createHmac("sha256", keySecret)
      .update(payload)
      .digest("hex");

    const a = Buffer.from(expectedSignature, "utf8");
    const b = Buffer.from(signature, "utf8");

    if (a.length !== b.length) {
      return false;
    }

    return crypto.timingSafeEqual(a, b);
  } catch (err) {
    console.error("[Razorpay Signature Error] Failed to verify payment signature:", err);
    return false;
  }
}

/**
 * Verifies Razorpay Webhook signature using x-razorpay-signature and RAZORPAY_WEBHOOK_SECRET.
 */
export function verifyRazorpayWebhookSignature({
  rawBody,
  signature,
}: {
  rawBody: string;
  signature: string;
}): boolean {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.warn(
        "[Razorpay Webhook Warning] RAZORPAY_WEBHOOK_SECRET is not configured. Webhook signature verification rejected."
      );
      return false;
    }

    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(rawBody)
      .digest("hex");

    const a = Buffer.from(expectedSignature, "utf8");
    const b = Buffer.from(signature, "utf8");

    if (a.length !== b.length) {
      return false;
    }

    return crypto.timingSafeEqual(a, b);
  } catch (err) {
    console.error("[Razorpay Webhook Signature Error]:", err);
    return false;
  }
}
