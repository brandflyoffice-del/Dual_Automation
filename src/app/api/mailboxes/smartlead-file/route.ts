import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { authRequired, checkCredentials, SESSION_COOKIE, verifySession } from "@/lib/auth";
import { brakeMessage, brakeMinutes, clearFails, noteFail } from "@/lib/login-brake";
import { listMailboxCreds } from "@/lib/mailboxes";
import { rawEmailAccounts } from "@/lib/smartlead";
import { smartleadCsv } from "@/lib/smartlead-file";

export const dynamic = "force-dynamic";

const body = z.object({ password: z.string().max(200).default(""), dailyLimit: z.number().int().min(1).max(200).default(20), warmup: z.boolean().default(true) });

/**
 * The upload file for Smartlead > Email Accounts > Bulk upload: every saved mailbox Smartlead does not have yet.
 * It contains the mailbox passwords, so a signed-in session is not enough: the dashboard password is asked again.
 */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Emails per day must be 1-200" }, { status: 400 });
  if (authRequired()) {
    const wait = brakeMinutes(req);
    if (wait) return NextResponse.json({ error: brakeMessage(wait) }, { status: 429 });
    const session = await verifySession((await cookies()).get(SESSION_COOKIE)?.value);
    if (!session) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
    if (!(await checkCredentials(session.user, parsed.data.password))) {
      noteFail(req);
      return NextResponse.json({ error: "Wrong dashboard password." }, { status: 403 });
    }
    clearFails(req);
  }
  let there: Set<string>;
  try {
    there = new Set((await rawEmailAccounts()).map((a) => String(a.from_email ?? "").toLowerCase()));
  } catch (e) {
    return NextResponse.json({ error: `Could not check which mailboxes Smartlead already has: ${(e as Error).message}` }, { status: 502 });
  }
  const missing = (await listMailboxCreds()).filter((m) => !there.has(m.email) && m.smtp.host && m.smtp.password && m.imap.host);
  if (!missing.length) return NextResponse.json({ error: "Every saved mailbox is already in Smartlead." }, { status: 409 });
  console.log(`[mailboxes] Smartlead upload file made for ${missing.length} mailboxes`);
  return new Response(smartleadCsv(missing, parsed.data), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="smartlead-mailboxes.csv"',
      "cache-control": "no-store",
      "x-mailbox-count": String(missing.length),
    },
  });
}
