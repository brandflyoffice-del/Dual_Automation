import { NextResponse } from "next/server";
import { z } from "zod";
import { callTool, mcpStatus } from "@/lib/smartlead-mcp";
import {
  campaignMailboxes,
  campaignSettings,
  campaignStats,
  dayWiseStats,
  dropCache,
  listCampaigns,
  listMailboxes,
  setSchedule,
  smartleadConfigured,
  updateWarmup,
  viaMcp,
  type SlCampaignSettings,
  type SlCampaignStats,
  type SlMailbox,
} from "@/lib/smartlead";
import { changeDailyLimit, getPauses } from "@/lib/mailbox-control";

export const dynamic = "force-dynamic";

// Mailboxes & Limits page: every mailbox's daily limit, today's sending and warm-up, every campaign's schedule and
// progress, and the problems found, in one answer. POST changes one thing in Smartlead and reads it back.

export type Problem = { level: "error" | "warn" | "info"; text: string };
export type LimitsCampaign = { settings: SlCampaignSettings | null; stats: SlCampaignStats | null; mailboxIds: string[]; error: string | null };
export type LimitsMailbox = SlMailbox & { left: number; stoppedLimit: number | null; stoppedUntil: string | null };
export type LimitsOverview = {
  connection: { via: "sign-in" | "api-key"; plan: string | null; connectedAt: string | null; lastOkAt: string | null };
  mailboxes: LimitsMailbox[];
  campaigns: LimitsCampaign[];
  days: { date: string; sent: number; bounced: number; replied: number }[];
  problems: Problem[];
  checkedAt: string;
};

let planMemo: { at: number; plan: string | null } | null = null;
async function plan(): Promise<string | null> {
  if (planMemo && Date.now() - planMemo.at < 60 * 60_000) return planMemo.plan;
  const a = await callTool<{ plan_details?: { plan_type?: string } }>("get_current_account").catch(() => null);
  const p = a?.plan_details?.plan_type ?? null;
  planMemo = { at: Date.now(), plan: p };
  return p;
}

const settle = <T,>(p: Promise<T>) => p.then((v) => ({ v, e: null as string | null })).catch((e: Error) => ({ v: null as T | null, e: e.message }));

export async function GET() {
  if (!(await smartleadConfigured())) return NextResponse.json({ error: "Smartlead is not connected. Press Connect Smartlead in Settings > Integrations." }, { status: 503 });
  try {
    const signIn = await viaMcp();
    const end = new Date();
    const start = new Date(end.getTime() - 6 * 86_400_000);
    const [status, mailboxes, campaigns, pauses, days, planType] = await Promise.all([
      mcpStatus(),
      listMailboxes(),
      listCampaigns(),
      getPauses(),
      dayWiseStats(start, end).catch(() => []),
      signIn ? plan() : Promise.resolve(null),
    ]);
    const perCampaign = await Promise.all(
      campaigns.map(async (c): Promise<LimitsCampaign> => {
        const [s, st, boxes] = await Promise.all([settle(campaignSettings(c.id)), settle(campaignStats(c)), settle(campaignMailboxes(c.id))]);
        return { settings: s.v, stats: st.v, mailboxIds: boxes.v ?? [], error: s.e || st.e || boxes.e };
      }),
    );
    const boxes: LimitsMailbox[] = mailboxes.map((m) => {
      const p = pauses[m.id];
      return { ...m, left: Math.max(0, m.dailyLimit - m.sentToday), stoppedLimit: p ? p.limit : null, stoppedUntil: p?.until ?? null };
    });

    const problems: Problem[] = [];
    if (!boxes.length) problems.push({ level: "error", text: "Smartlead has no mailboxes, so nothing can be sent. Add or reconnect the sending mailboxes in Smartlead > Email Accounts, then attach them to the campaigns here." });
    for (const m of boxes) {
      if (!m.smtpOk || !m.imapOk) problems.push({ level: "error", text: `${m.fromEmail}: ${!m.smtpOk ? "sending (SMTP)" : "inbox (IMAP)"} login fails in Smartlead. Reconnect it in Smartlead > Email Accounts.` });
      if (m.warmup && m.warmup.sent >= 10 && m.warmup.spam / m.warmup.sent > 0.2)
        problems.push({ level: "warn", text: `${m.fromEmail}: ${Math.round((m.warmup.spam / m.warmup.sent) * 100)}% of warm-up emails landed in spam in the last 7 days. Consider a lower daily limit.` });
    }
    const sentLast3 = days.slice(-3).reduce((n, d) => n + d.sent, 0);
    for (const c of perCampaign) {
      const s = c.settings;
      if (!s) continue;
      if (s.status === "ACTIVE" && !c.mailboxIds.length) problems.push({ level: "error", text: `${s.name} is running but has no mailbox attached, so it sends nothing.` });
      if (s.status === "ACTIVE" && !s.schedule) problems.push({ level: "error", text: `${s.name} is running without a sending schedule.` });
      if (s.status === "PAUSED" && (c.stats?.leads.notStarted ?? 0) > 0) problems.push({ level: "info", text: `${s.name} is paused with ${c.stats?.leads.notStarted} leads not emailed yet.` });
    }
    if (perCampaign.some((c) => c.settings?.status === "ACTIVE") && boxes.length && sentLast3 === 0) problems.push({ level: "warn", text: "A campaign is running but nothing was sent in the last 3 days. Check the schedule days and the mailbox limits." });
    const failed = perCampaign.filter((c) => c.error);
    if (failed.length) problems.push({ level: "warn", text: `Some campaign details could not be read: ${failed[0].error?.slice(0, 160)}` });

    const out: LimitsOverview = {
      connection: { via: signIn ? "sign-in" : "api-key", plan: planType, connectedAt: status.connectedAt, lastOkAt: status.lastOkAt },
      mailboxes: boxes,
      campaigns: perCampaign,
      days: days.map((d) => ({ date: d.date, sent: d.sent, bounced: d.bounced, replied: d.replied })),
      problems,
      checkedAt: new Date().toISOString(),
    };
    return NextResponse.json(out, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    const msg = (e as Error).message;
    return NextResponse.json({ error: msg }, { status: /sign-in expired|revoked|reconnect/i.test(msg) ? 401 : 502 });
  }
}

const HHMM = /^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/;
const validTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("limit"), mailboxId: z.string().regex(/^\d+$/), limit: z.number().int().min(0).max(500) }),
  z.object({
    action: z.literal("warmup"),
    mailboxId: z.string().regex(/^\d+$/),
    enabled: z.boolean(),
    perDay: z.number().int().min(1).max(50),
    rampup: z.number().int().min(5).max(20),
    replyRate: z.number().int().min(20).max(100),
  }),
  z.object({
    action: z.literal("schedule"),
    campaignId: z.string().regex(/^\d+$/),
    schedule: z
      .object({
        timezone: z.string().min(1).max(60).refine(validTz, "Unknown time zone"),
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        startHour: z.string().regex(HHMM, "Use HH:mm"),
        endHour: z.string().regex(HHMM, "Use HH:mm"),
        minGap: z.number().int().min(3).max(1440),
        maxNewLeads: z.number().int().min(1).max(2000),
        // ISO time; without an offset Smartlead reads it as local time in the campaign time zone
        startAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/, "Use a date and time").nullable(),
      })
      .refine((s) => s.endHour > s.startHour, "The end time must be later than the start time"),
  }),
]);

export async function POST(req: Request) {
  if (!(await smartleadConfigured())) return NextResponse.json({ error: "Smartlead is not connected" }, { status: 503 });
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, { status: 400 });
  const a = parsed.data;
  try {
    if (a.action === "schedule") {
      await setSchedule(a.campaignId, { ...a.schedule, days: [...new Set(a.schedule.days)].sort() });
      dropCache(`settings:${a.campaignId}`);
      const back = await campaignSettings(a.campaignId);
      return NextResponse.json({ ok: true, readBack: back });
    }
    if (a.action === "limit") await changeDailyLimit(a.mailboxId, a.limit);
    else await updateWarmup(a.mailboxId, { enabled: a.enabled, perDay: a.perDay, rampup: a.rampup, replyRate: a.replyRate });
    dropCache("mailboxes");
    dropCache(`warmup:${a.mailboxId}`);
    const back = (await listMailboxes()).find((m) => m.id === a.mailboxId) ?? null;
    return NextResponse.json({ ok: true, readBack: back });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
