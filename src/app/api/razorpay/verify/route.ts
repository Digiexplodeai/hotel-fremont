import { NextRequest, NextResponse } from "next/server";
import {
  verifyRazorpayPaymentSignature,
  getRazorpayPayment,
  captureRazorpayPayment,
  isRazorpayTestMode,
} from "@/lib/razorpay";
import { processVerifyPayment } from "@/lib/razorpay-verification";
import { createAdminSupabaseClient } from "@/lib/supabase/admin";
import { revalidatePath } from "next/cache";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ success: false, error: "Invalid JSON payload." }, { status: 400 });
    }

    const result = await processVerifyPayment(body, {
      verifySignature: verifyRazorpayPaymentSignature,
      getPayment: getRazorpayPayment,
      capturePayment: captureRazorpayPayment,
      isTestMode: isRazorpayTestMode,
      getSupabase: createAdminSupabaseClient,
      revalidate: () => {
        revalidatePath("/admin");
        revalidatePath("/admin/reservations");
        revalidatePath("/admin/payments");
        revalidatePath("/admin/rooms");
        revalidatePath("/admin/calendar");
        revalidatePath("/", "layout");
        revalidatePath("/");
      },
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to verify payment.";
    console.error("[Payment Verify Exception]:", err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
