import { NextResponse } from "next/server";
import { z } from "zod";
import { getSetting, setSetting } from "@/lib/settings";
import { WA_NUMBER_RE, waDigits } from "@/lib/settings-shared";
import { logoutWhatsApp, sendWhatsApp, startWhatsApp, whatsappInfo } from "@/lib/whatsapp";

export const dynamic = "force-dynamic";

// Settings > WhatsApp alerts (logged-in). GET: connection status (+ QR code while pairing) and the alert numbers.
export async function GET() {
  const [info, alerts] = await Promise.all([whatsappInfo(), getSetting("whatsapp_alerts")]);
  return NextResponse.json({ ...info, numbers: alerts.value.numbers ?? [] }, { headers: { "cache-control": "no-store" } });
}

const numbers = z.array(z.string().max(30)).max(10);

// PUT {numbers}: who gets the alerts.
export async function PUT(req: Request) {
  const parsed = z.object({ numbers }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Send {numbers: [...up to 10]}" }, { status: 400 });
  const list = [...new Set(parsed.data.numbers.map(waDigits).filter(Boolean))];
  const bad = list.filter((n) => !WA_NUMBER_RE.test(n));
  if (bad.length) return NextResponse.json({ error: `Not a full number with country code: ${bad.join(", ")}` }, { status: 400 });
  await setSetting("whatsapp_alerts", { numbers: list });
  return NextResponse.json({ numbers: list });
}

// POST {action}: connect (shows a QR code), logout, or test (sends a test message to the saved numbers).
export async function POST(req: Request) {
  const parsed = z.object({ action: z.enum(["connect", "logout", "test"]) }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Send {action: connect | logout | test}" }, { status: 400 });
  try {
    if (parsed.data.action === "connect") await startWhatsApp();
    if (parsed.data.action === "logout") await logoutWhatsApp();
    if (parsed.data.action === "test") {
      const { value } = await getSetting("whatsapp_alerts");
      if (!value.numbers.length) return NextResponse.json({ error: "Add and save at least one number first." }, { status: 400 });
      const brand = (await getSetting("brand")).value.name || "Outreach";
      const r = await sendWhatsApp(value.numbers, `✅ ${brand}: test alert. You will get a message like this when a launch finishes.`);
      if (r.failed.length && !r.sent) return NextResponse.json({ error: r.failed.map((f) => `${f.number}: ${f.error}`).join("; ") }, { status: 502 });
      return NextResponse.json({ ...(await whatsappInfo()), sent: r.sent, failed: r.failed });
    }
    return NextResponse.json(await whatsappInfo());
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
