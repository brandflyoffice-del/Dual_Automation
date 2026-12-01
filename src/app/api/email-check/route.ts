import { NextResponse } from "next/server";
import { z } from "zod";
import { checkerHealth, connectionBurst, keepEmail, verifyEmails, type BounceLevel } from "@/lib/email-verify";

export const dynamic = "force-dynamic";

// GET: can this server run the check at all? (DNS lookup + one port-25 connection to Gmail's mail server, ~10 s max)
// GET ?burst=N&gap=ms: N connections in a row, to see whether the hosting company throttles outbound mail connections.
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const n = Math.min(20, Number(sp.get("burst") ?? 0));
  if (n > 0) return NextResponse.json({ burst: await connectionBurst(n, Math.min(30_000, Number(sp.get("gap") ?? 0))) }, { headers: { "cache-control": "no-store" } });
  return NextResponse.json(await checkerHealth(), { headers: { "cache-control": "no-store" } });
}

const schema = z.object({
  emails: z.array(z.string().trim().max(254)).min(1).max(300),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3),
  recheck: z.boolean().default(false), // ignore saved answers (e.g. after the checker improved)
});

// Logged-in check of a list of addresses (same check as Launch), e.g. to compare lead sources before switching.
// Runs on the server, so the answer reflects the server's IP, not the browser's. Answers within about 3.5 minutes;
// addresses not reached by then come back "not checked in time" (ask again: finished ones come from the saved results).
export async function POST(req: Request) {
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Send {emails: [...up to 300], level: 1|2|3}" }, { status: 400 });
  const results = await verifyEmails(parsed.data.emails, { useCache: !parsed.data.recheck, budgetMs: 200_000 });
  const summary: Record<string, number> = {};
  for (const r of results) summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
  return NextResponse.json({ summary, results: results.map((r) => ({ ...r, keep: keepEmail(r, parsed.data.level as BounceLevel) })) });
}
