import { NextResponse } from "next/server";
import { z } from "zod";
import { internalAuthorized } from "@/lib/internal-auth";
import { keepEmail, verifyEmails, type BounceLevel } from "@/lib/email-verify";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

const schema = z.object({
  emails: z.array(z.string().trim().max(254)).max(1000),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3),
});

// Internal: the lead lane of the n8n workflow sends every new lead's email here before the AI writes to it. The check
// runs in the dashboard because n8n Code nodes cannot open SMTP connections. Answer: one verdict per email + keep flag.
export async function POST(req: Request) {
  if (!internalAuthorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "send {emails: [...], level: 1|2|3}" }, { status: 400 });
  const level = parsed.data.level as BounceLevel;
  // n8n waits up to 10 min: 6 min for our own check, the rest for the optional MillionVerifier step
  const results = await verifyEmails(parsed.data.emails, { budgetMs: 6 * 60_000 });
  const summary: Record<string, number> = {};
  for (const r of results) summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
  return NextResponse.json({
    level,
    summary,
    results: results.map((r) => ({ ...r, keep: keepEmail(r, level) })),
  });
}
