import { NextResponse } from "next/server";
import { integrationValue } from "@/lib/integrations";
import { campaignStats, listCampaigns, listMailboxes, smartleadConfigured } from "@/lib/smartlead";
import { mcpStatus, smartleadPlan } from "@/lib/smartlead-mcp";
import { SMARTLEAD_BASE_CONTACTS, type Budget } from "@/lib/budget-shared";

export const dynamic = "force-dynamic";

type Run = { id: string; startedAt: string; usageTotalUsd?: number };
const DAY = 86_400_000;

let lastMemo: { key: string; at: number; value: Budget["apify"]["last"] } | null = null;

async function apify(): Promise<Budget["apify"]> {
  const token = await integrationValue("APIFY_TOKEN");
  if (!token) throw new Error("No Apify token set");
  const get = async <T,>(path: string): Promise<T> => {
    const r = await fetch(`https://api.apify.com/v2${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000), cache: "no-store" });
    if (!r.ok) throw new Error(`Apify answered ${r.status}`);
    return ((await r.json()) as { data: T }).data;
  };
  const [me, lim] = await Promise.all([
    get<{ plan?: { id?: string } }>("/users/me"),
    get<{ monthlyUsageCycle?: { startAt?: string; endAt?: string }; limits?: { maxMonthlyUsageUsd?: number }; current?: { monthlyUsageUsd?: number } }>("/users/me/limits"),
  ]);
  const start = lim.monthlyUsageCycle?.startAt ?? null;
  return {
    plan: me.plan?.id ?? null,
    limitUsd: Number(lim.limits?.maxMonthlyUsageUsd ?? 0),
    usedUsd: Number(lim.current?.monthlyUsageUsd ?? 0),
    resetsAt: lim.monthlyUsageCycle?.endAt ?? null,
    last: start ? await lastCycle(start, get).catch(() => null) : null,
  };
}

/** What the billing month before `start` cost and how many leads and mobile numbers it bought (kept 12 h: it no longer changes). */
async function lastCycle(start: string, get: <T>(path: string) => Promise<T>): Promise<Budget["apify"]["last"]> {
  if (lastMemo?.key === start && Date.now() - lastMemo.at < DAY / 2) return lastMemo.value;
  const before = new Date(Date.parse(start) - DAY).toISOString().slice(0, 10);
  const usage = await get<{ usageCycle: { startAt: string; endAt: string }; totalUsageCreditsUsdAfterVolumeDiscount?: number }>(`/users/me/usage/monthly?date=${before}`);
  const runs = (await get<{ items: Run[] }>("/actor-runs?limit=1000&desc=1")).items.filter((r) => r.startedAt >= usage.usageCycle.startAt && r.startedAt <= usage.usageCycle.endAt && (r.usageTotalUsd ?? 0) > 0.001);
  let leads = 0;
  let phones = 0;
  for (let i = 0; i < Math.min(runs.length, 200); i += 20) {
    const page = await Promise.all(runs.slice(i, i + 20).map((r) => get<{ chargedEventCounts?: Record<string, number> }>(`/actor-runs/${r.id}`)));
    for (const r of page) {
      leads += r.chargedEventCounts?.["lead-found"] ?? 0;
      phones += r.chargedEventCounts?.["phone-found"] ?? 0;
    }
  }
  const value = { usedUsd: Number(usage.totalUsageCreditsUsdAfterVolumeDiscount ?? 0), leads, phones };
  lastMemo = { key: start, at: Date.now(), value };
  return value;
}

async function smartlead(): Promise<Budget["smartlead"]> {
  if (!(await smartleadConfigured())) return null;
  const [boxes, campaigns, st] = await Promise.all([listMailboxes(), listCampaigns(), mcpStatus()]);
  const [stats, plan] = await Promise.all([Promise.all(campaigns.map(campaignStats)), st.connected ? smartleadPlan() : Promise.resolve(null)]);
  const ok = boxes.filter((m) => m.smtpOk && m.imapOk);
  return {
    mailboxes: ok.length,
    perDay: ok.reduce((n, m) => n + m.dailyLimit, 0),
    waiting: stats.reduce((n, s) => n + s.leads.notStarted, 0),
    stored: stats.reduce((n, s) => n + s.leads.total, 0),
    contactLimit: plan === "BASE_PLAN" ? SMARTLEAD_BASE_CONTACTS : null,
  };
}

// Mailboxes & Limits > Monthly lead budget: what Apify credit is left and how many leads the mailboxes can really email.
export async function GET() {
  try {
    const [a, s] = await Promise.all([apify(), smartlead().catch(() => null)]);
    return NextResponse.json({ apify: a, smartlead: s } satisfies Budget, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
