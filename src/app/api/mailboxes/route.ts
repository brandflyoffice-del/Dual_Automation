import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { saveMailbox } from "@/lib/mailboxes";
import { testMailbox } from "@/lib/mailbox-test";
import { dropMailboxCache } from "@/lib/mailer";
import { refreshMailboxWatch, watchStatus } from "@/lib/mailbox-watch";
import { rawEmailAccounts, saveEmailAccount, SmartleadError, smartleadConfigured } from "@/lib/smartlead";

export const dynamic = "force-dynamic";

/** Mailboxes saved in the dashboard (no passwords) and whether Smartlead has them. inSmartlead is null when Smartlead could not be read. */
export async function GET() {
  const [rows, there] = await Promise.all([
    db.mailbox.findMany({
      orderBy: { createdAt: "asc" },
      select: { email: true, name: true, smartleadId: true, watchedAt: true, watchError: true, smtpHost: true, smtpPort: true, imapHost: true, imapPort: true },
    }),
    smartleadConfigured()
      .then((on) => (on ? rawEmailAccounts() : null))
      .then((r) => r && new Set(r.map((a) => String(a.from_email ?? "").toLowerCase())))
      .catch(() => null),
  ]);
  const live = watchStatus();
  return NextResponse.json({ mailboxes: rows.map((r) => ({ ...r, watching: !!live[r.email], inSmartlead: there ? there.has(r.email) : null })) });
}

const body = z.object({
  fromName: z.string().trim().min(2).max(60),
  fromEmail: z.string().trim().toLowerCase().email(),
  username: z.string().trim().max(120).optional(),
  password: z.string().min(4).max(200),
  smtpHost: z.string().trim().min(3).max(120),
  smtpPort: z.number().int().min(1).max(65535),
  imapHost: z.string().trim().min(3).max(120),
  imapPort: z.number().int().min(1).max(65535),
  dailyLimit: z.number().int().min(1).max(200).default(20),
  warmup: z.boolean().default(true),
});

/**
 * Adds a sending mailbox. The dashboard signs in to it first (SMTP and IMAP), then stores it encrypted for in-thread
 * answers and watches it for replies within a minute. With a working Smartlead API key (Pro plan) it is also created in
 * Smartlead right away; on the Base plan the answer says inSmartlead: false and the mailbox goes in with the upload
 * file (POST /api/mailboxes/smartlead-file). Gmail / Outlook "Sign in with ..." mailboxes are connected in Smartlead itself.
 */
export async function POST(req: Request) {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const f = String(parsed.error.issues[0]?.path[0] ?? "");
    const label = { fromName: "sender name (at least 2 letters)", fromEmail: "email address", password: "password", smtpHost: "SMTP server", smtpPort: "SMTP port", imapHost: "IMAP server", imapPort: "IMAP port", dailyLimit: "emails per day (1-200)" }[f] ?? "form";
    return NextResponse.json({ error: `Check the ${label}` }, { status: 400 });
  }
  const d = parsed.data;
  const user = d.username || d.fromEmail;
  const smtp = { host: d.smtpHost, port: d.smtpPort, secure: d.smtpPort === 465, user, password: d.password };
  const imap = { host: d.imapHost, port: d.imapPort, secure: d.imapPort === 993, user, password: d.password };

  const problem = await testMailbox(smtp, imap);
  if (problem) return NextResponse.json({ error: problem }, { status: 422 });

  let smartleadId = (await db.mailbox.findUnique({ where: { email: d.fromEmail }, select: { smartleadId: true } }))?.smartleadId ?? null;
  let inSmartlead = false;
  let note: string | null = null;
  try {
    const known = (await smartleadConfigured()) ? (await rawEmailAccounts()).find((a) => String(a.from_email ?? "").toLowerCase() === d.fromEmail) : undefined;
    if (known) {
      smartleadId = String(known.id);
      inSmartlead = true;
    } else {
      const r = await saveEmailAccount({
        id: null,
        from_name: d.fromName,
        from_email: d.fromEmail,
        user_name: user,
        password: d.password,
        smtp_host: d.smtpHost,
        smtp_port: d.smtpPort,
        imap_host: d.imapHost,
        imap_port: d.imapPort,
        max_email_per_day: d.dailyLimit,
        warmup_enabled: d.warmup,
        total_warmup_per_day: Math.min(20, d.dailyLimit),
        daily_rampup: 5,
        reply_rate_percentage: 30,
      });
      smartleadId = r.id;
      inSmartlead = true;
    }
  } catch (e) {
    // 501 = this plan cannot create mailboxes by API: the upload file does it. Anything else is worth showing.
    if (!(e instanceof SmartleadError && e.status === 501)) note = (e as Error).message;
  }
  await saveMailbox({ email: d.fromEmail, name: d.fromName, smartleadId, smtp, imap });
  dropMailboxCache();
  refreshMailboxWatch();
  return NextResponse.json({ ok: true, inSmartlead, note });
}
