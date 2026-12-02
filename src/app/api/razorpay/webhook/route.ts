import { NextRequest, NextResponse } from "next/server";
import { verifyRazorpayWebhookSignature, getRazorpayPayment } from "@/lib/razorpay";
import { processRazorpayWebhookEvent } from "@/lib/razorpay-verification";
import { createAdminSupabaseClient } from "@/lib/supabase/admin";
import { sendBookingConfirmationEmails } from "@/lib/email";
import { revalidatePath } from "next/cache";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature");

    const result = await processRazorpayWebhookEvent(rawBody, signature, {
      verifyWebhookSignature: verifyRazorpayWebhookSignature,
      getPayment: getRazorpayPayment,
      getSupabase: createAdminSupabaseClient,
      sendEmails: sendBookingConfirmationEmails,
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
    console.error("[Razorpay Webhook Fatal Handler Catch]:", err);
    return NextResponse.json({ status: "error", retry: true }, { status: 500 });
  }
}
