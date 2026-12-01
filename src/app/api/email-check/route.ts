import { NextResponse } from "next/server";
import { z } from "zod";
import { keepEmail, verifyEmails, type BounceLevel } from "@/lib/email-verify";

export const dynamic = "force-dynamic";

const schema = z.object({
  emails: z.array(z.string().trim().max(254)).min(1).max(300),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3),
});

// Logged-in check of a list of addresses (same check as Launch), e.g. to compare lead sources before switching.
// Runs on the server, so the answer reflects the server's IP, not the browser's. Can take a few minutes for 300.
export async function POST(req: Request) {
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Send {emails: [...up to 300], level: 1|2|3}" }, { status: 400 });
  const results = await verifyEmails(parsed.data.emails);
  const summary: Record<string, number> = {};
  for (const r of results) summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
  return NextResponse.json({ summary, results: results.map((r) => ({ ...r, keep: keepEmail(r, parsed.data.level as BounceLevel) })) });
}
