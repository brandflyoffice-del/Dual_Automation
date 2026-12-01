import { NextResponse } from "next/server";
import { z } from "zod";
import { getQueueCheck, startQueueCheck } from "@/lib/queue-check";
import { smartleadConfigured } from "@/lib/smartlead";
import type { BounceLevel } from "@/lib/email-verify";

export const dynamic = "force-dynamic";

// Email Analytics "Check queued emails": GET ?campaignId= returns the job's progress, POST starts it.
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("campaignId") ?? "";
  if (!/^\d{3,12}$/.test(id)) return NextResponse.json({ error: "campaignId missing" }, { status: 400 });
  return NextResponse.json({ check: await getQueueCheck(id) }, { headers: { "cache-control": "no-store" } });
}

const schema = z.object({
  campaignId: z.string().regex(/^\d{3,12}$/),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  dryRun: z.boolean().default(true),
});

export async function POST(req: Request) {
  if (!(await smartleadConfigured())) return NextResponse.json({ error: "Smartlead is not connected" }, { status: 503 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Pick a campaign and a level" }, { status: 400 });
  const check = await startQueueCheck(parsed.data.campaignId, parsed.data.level as BounceLevel, parsed.data.dryRun);
  return NextResponse.json({ check });
}
