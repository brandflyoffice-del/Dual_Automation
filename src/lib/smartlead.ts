// Server-only Smartlead client for the dashboard's Inbox and Email Analytics pages (never import from client components).
// Two ways in: the Smartlead sign-in (official MCP connector, src/lib/smartlead-mcp.ts; works on every plan, incl. Base)
// and the REST API key (Pro plan and up: Settings > Integrations, else SMARTLEAD_API_KEY or the n8n config file). When
// the sign-in is connected it is used for everything; the connector returns the same field names as the REST API.
// Only whitelisted fields leave this file: Smartlead's email-account rows include SMTP/IMAP passwords.
import { integrationValue } from "@/lib/integrations";
import { callTool, idempotencyKey, mcpConnected, SmartleadMcpError } from "@/lib/smartlead-mcp";

const API = "https://server.smartlead.ai/api/v1";

async function apiKey(): Promise<string | null> {
  return (await integrationValue("SMARTLEAD_API_KEY")) || null;
}

// is the sign-in connected (checked at most every 10 s: every page makes many calls)
let mcpMemo: { at: number; on: Promise<boolean> } | null = null;
export function viaMcp(): Promise<boolean> {
  if (!mcpMemo || Date.now() - mcpMemo.at > 10_000) mcpMemo = { at: Date.now(), on: mcpConnected().catch(() => false) };
  return mcpMemo.on;
}
export const forgetMcpState = () => {
  mcpMemo = null;
};

export const smartleadConfigured = async () => (await viaMcp()) || !!(await apiKey());

export class SmartleadError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
  }
}

/** One connector tool call; its errors become SmartleadError (401 = sign in again) like the REST ones. */
async function mcp<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await callTool<T>(tool, args);
  } catch (e) {
    if (e instanceof SmartleadMcpError) {
      if (e.kind === "auth") forgetMcpState();
      throw new SmartleadError(e.message, e.kind === "auth" ? 401 : e.kind === "not_connected" ? 503 : 0);
    }
    throw e;
  }
}
const write = (args: Record<string, unknown>) => ({ ...args, idempotency_key: idempotencyKey() });

async function sl<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  const key = await apiKey();
  if (!key) throw new SmartleadError("Smartlead API key is not configured");
  const url = `${API}${path}${path.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(key)}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new SmartleadError(`Could not reach Smartlead: ${(e as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new SmartleadError(`Smartlead ${res.status}: ${text.slice(0, 200)}`, res.status);
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

// Small in-memory cache: pages re-render often (live refresh) and Smartlead rate-limits per key.
const cache = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = load().catch((e) => {
    cache.delete(key);
    throw e;
  });
  cache.set(key, { at: Date.now(), value });
  return value;
}
export function dropCache(prefix: string) {
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k);
}

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** The connector wraps REST bodies in one named key ({ stats: {...} }); this takes the body out. */
function unwrap(r: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  if (!r) return null;
  const inner = r[key] ?? r.data;
  return inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as Record<string, unknown>) : r;
}

/** Every mailbox row as Smartlead's REST API shapes it (includes logins: never send these to the browser). */
async function emailAccountRows(): Promise<Record<string, unknown>[]> {
  if (!(await viaMcp())) {
    const r = await sl<Record<string, unknown>[]>("GET", "/email-accounts/?offset=0&limit=100");
    return Array.isArray(r) ? r : [];
  }
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const page = (await mcp<{ email_accounts?: Record<string, unknown>[] }>("get_email_accounts", { offset, limit: 100 })).email_accounts ?? [];
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

/** The full campaign record (settings and schedule). */
async function campaignRecord(campaignId: string): Promise<Record<string, unknown>> {
  if (await viaMcp()) return (await mcp<{ campaign?: Record<string, unknown> }>("get_campaign_by_id", { id: Number(campaignId) })).campaign ?? {};
  return sl<Record<string, unknown>>("GET", `/campaigns/${campaignId}`);
}

// ---------- sending schedule + warm-up settings (Mailboxes & Limits page) ----------

export type SlSchedule = {
  timezone: string;
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
  startHour: string;
  endHour: string;
  /** minutes between two emails of the campaign */
  minGap: number;
  maxNewLeads: number;
  /** ISO time it starts sending from, or null */
  startAt: string | null;
};

export type SlCampaignSettings = { id: string; name: string; status: string; schedule: SlSchedule | null; updatedAt: string | null };

export function campaignSettings(campaignId: string): Promise<SlCampaignSettings> {
  return cached(`settings:${campaignId}`, 60_000, () => campaignRecord(campaignId).then((c) => toSettings(campaignId, c)));
}

function toSettings(campaignId: string, c: Record<string, unknown>): SlCampaignSettings {
  const cron = (c.scheduler_cron_value ?? null) as { tz?: string; days?: number[]; startHour?: string; endHour?: string } | null;
  return {
    id: String(c.id ?? campaignId),
    name: String(c.name ?? ""),
    status: String(c.status ?? ""),
    updatedAt: (c.updated_at as string) || null,
    schedule: cron
      ? {
          timezone: cron.tz || "America/New_York",
          days: Array.isArray(cron.days) ? cron.days.map(Number) : [],
          startHour: cron.startHour || "09:00",
          endHour: cron.endHour || "17:00",
          minGap: num(c.min_time_btwn_emails) || 10,
          maxNewLeads: num(c.max_leads_per_day) || 20,
          startAt: (c.schedule_start_time as string) || null,
        }
      : null,
  };
}

/** Replaces the whole sending schedule of a campaign (Smartlead needs every field). */
export async function setSchedule(campaignId: string, s: SlSchedule): Promise<void> {
  const body = {
    timezone: s.timezone,
    days_of_the_week: s.days,
    start_hour: s.startHour,
    end_hour: s.endHour,
    min_time_btw_emails: s.minGap,
    max_new_leads_per_day: s.maxNewLeads,
    ...(s.startAt ? { schedule_start_time: s.startAt } : {}),
  };
  if (await viaMcp()) await mcp("update_campaign_schedule", write({ campaign_id: Number(campaignId), ...body }));
  else await sl("POST", `/campaigns/${campaignId}/schedule`, body);
  dropCache(`settings:${campaignId}`);
}

export type SlWarmupSettings = { enabled: boolean; perDay: number; rampup: number; replyRate: number };

/** Warm-up settings of one mailbox (Smartlead limits: 1-50 a day, ramp-up 5-20, reply rate 20-100 %). */
export async function updateWarmup(mailboxId: string, w: SlWarmupSettings): Promise<void> {
  const body = { warmup_enabled: w.enabled, total_warmup_per_day: w.perDay, daily_rampup: w.rampup, reply_rate_percentage: w.replyRate };
  if (await viaMcp()) await mcp("update_email_warmup_details", write({ account_id: Number(mailboxId), ...body }));
  else await sl("POST", `/email-accounts/${mailboxId}/warmup`, body);
  dropCache("mailboxes");
  dropCache(`warmup:${mailboxId}`);
}

// ---------- campaigns + analytics ----------

export type SlCampaign = { id: string; name: string; status: string; createdAt: string };

export function listCampaigns(): Promise<SlCampaign[]> {
  return cached("campaigns", 60_000, async () => {
    type Row = { id: number; name: string; status: string; created_at: string };
    let rows: Row[] = [];
    if (await viaMcp()) {
      for (let offset = 0; offset < 1000; offset += 100) {
        const page = (await mcp<{ campaigns?: Row[] }>("get_campaigns", { limit: 100, offset })).campaigns ?? [];
        rows.push(...page);
        if (page.length < 100) break;
      }
    } else rows = await sl<Row[]>("GET", "/campaigns");
    return (Array.isArray(rows) ? rows : [])
      .filter((c) => c.status !== "DELETED")
      .map((c) => ({ id: String(c.id), name: c.name, status: c.status, createdAt: c.created_at }));
  });
}

export type SlCampaignStats = SlCampaign & {
  sent: number;
  uniqueSent: number;
  opens: number;
  clicks: number;
  replies: number;
  bounces: number;
  unsubscribed: number;
  leads: { total: number; notStarted: number; inProgress: number; completed: number; paused: number; stopped: number; blocked: number; interested: number };
};

export function campaignStats(c: SlCampaign): Promise<SlCampaignStats> {
  return cached(`analytics:${c.id}`, 60_000, async () => {
    type A = Record<string, unknown> & { campaign_lead_stats?: Record<string, unknown> };
    const a = (await viaMcp())
      ? ((await mcp<{ analytics?: A }>("get_campaign_analytics", { campaign_id: Number(c.id) })).analytics ?? ({} as A))
      : await sl<A>("GET", `/campaigns/${c.id}/analytics`);
    const s = a.campaign_lead_stats ?? {};
    return {
      ...c,
      sent: num(a.sent_count),
      uniqueSent: num(a.unique_sent_count),
      opens: num(a.unique_open_count),
      clicks: num(a.unique_click_count),
      replies: num(a.reply_count),
      bounces: num(a.bounce_count),
      unsubscribed: num(a.unsubscribed_count),
      leads: {
        total: num(s.total),
        notStarted: num(s.notStarted),
        inProgress: num(s.inprogress),
        completed: num(s.completed),
        paused: num(s.paused),
        stopped: num(s.stopped),
        blocked: num(s.blocked),
        interested: num(s.interested),
      },
    };
  });
}

export type SlDay = { date: string; sent: number; opened: number; replied: number; bounced: number; unsubscribed: number };

/** Account-wide day-by-day counts. Smartlead labels days "3 Nov" (no year), so dates are rebuilt from the range. */
export function dayWiseStats(start: Date, end: Date): Promise<SlDay[]> {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return cached(`daywise:${iso(start)}:${iso(end)}`, 120_000, async () => {
    type D = { data?: { day_wise_stats?: { email_engagement_metrics?: Record<string, unknown> }[] } };
    const r = (await viaMcp())
      ? await mcp<D>("get_day_wise_overall_stats", { start_date: iso(start), end_date: iso(end) })
      : await sl<D>("GET", `/analytics/day-wise-overall-stats?start_date=${iso(start)}&end_date=${iso(end)}`);
    const rows = r.data?.day_wise_stats ?? [];
    return rows.map((row, i) => {
      const m = row.email_engagement_metrics ?? {};
      const d = new Date(start.getTime() + i * 86_400_000);
      return { date: iso(d), sent: num(m.sent), opened: num(m.opened), replied: num(m.replied), bounced: num(m.bounced), unsubscribed: num(m.unsubscribed) };
    });
  });
}

// ---------- mailboxes ----------

export type SlMailbox = {
  id: string;
  fromName: string;
  fromEmail: string;
  type: string;
  dailyLimit: number;
  sentToday: number;
  smtpOk: boolean;
  imapOk: boolean;
  campaigns: number;
  /** sent / spam = warm-up emails of the last 7 days (warmup_details totals are always 0, so they come from warmup-stats). */
  warmup: { status: string; reputation: string; sent: number; spam: number; replyRate: number | null; perDay: number; rampup: number } | null;
};

/** Last 7 days of warm-up for one mailbox: how many warm-up emails went out and how many landed in spam. */
function warmupStats(id: string): Promise<{ sent: number; spam: number } | null> {
  return cached(`warmup:${id}`, 10 * 60_000, async () => {
    const w = (await viaMcp())
      ? await mcp<Record<string, unknown>>("get_email_warmup_stats", { email_account_id: Number(id) })
          .then((r) => unwrap(r, "warmup_stats"))
          .catch(() => null)
      : await sl<Record<string, unknown>>("GET", `/email-accounts/${id}/warmup-stats`).catch(() => null);
    return w ? { sent: num(w.sent_count), spam: num(w.spam_count) } : null;
  });
}

export function listMailboxes(): Promise<SlMailbox[]> {
  return cached("mailboxes", 60_000, async () => {
    const list = await emailAccountRows();
    const stats = await Promise.all(list.map((a) => (a.warmup_details ? warmupStats(String(a.id)) : Promise.resolve(null))));
    return list.map((a, i) => {
      const w = (a.warmup_details ?? null) as Record<string, unknown> | null;
      const ws = stats[i];
      return {
        id: String(a.id),
        fromName: String(a.from_name ?? ""),
        fromEmail: String(a.from_email ?? ""),
        type: String(a.type ?? ""),
        dailyLimit: num(a.message_per_day),
        sentToday: num(a.daily_sent_count),
        smtpOk: a.is_smtp_success === true,
        imapOk: a.is_imap_success === true,
        campaigns: num(a.campaign_count),
        warmup: w
          ? {
              status: String(w.status ?? ""),
              reputation: String(w.warmup_reputation ?? ""),
              sent: ws ? ws.sent : num(w.total_sent_count),
              spam: ws ? ws.spam : num(w.total_spam_count),
              replyRate: w.reply_rate == null ? null : num(w.reply_rate),
              perDay: num(w.warmup_max_count) || num(w.max_email_per_day),
              rampup: num(w.rampup_value),
            }
          : null,
      };
    });
  });
}

// ---------- sent emails (per campaign) ----------

export type SlSentRow = {
  campaignId: string;
  leadEmail: string;
  leadName: string;
  category: string | null;
  step: number;
  statsId: string;
  subject: string;
  sentAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  repliedAt: string | null;
  bounced: boolean;
  unsubscribed: boolean;
};

/** Every sequence email Smartlead sent in a campaign (up to 2,000 rows), newest data within 30 s. */
export function campaignSent(campaignId: string): Promise<SlSentRow[]> {
  return cached(`sent:${campaignId}`, 30_000, async () => {
    const out: SlSentRow[] = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      type St = { total_stats?: string; data?: Record<string, unknown>[] };
      const r = (await viaMcp())
        ? ((await mcp<{ stats?: St }>("get_campaign_stats", { campaign_id: Number(campaignId), offset, limit: 100 })).stats ?? {})
        : await sl<St>("GET", `/campaigns/${campaignId}/statistics?offset=${offset}&limit=100`);
      const data = r.data ?? [];
      for (const s of data) {
        out.push({
          campaignId,
          leadEmail: String(s.lead_email ?? "").toLowerCase(),
          leadName: String(s.lead_name ?? ""),
          category: (s.lead_category as string) || null,
          step: num(s.sequence_number),
          statsId: String(s.stats_id ?? ""),
          subject: String(s.email_subject ?? ""),
          sentAt: (s.sent_time as string) || null,
          openedAt: (s.open_time as string) || null,
          clickedAt: (s.click_time as string) || null,
          repliedAt: (s.reply_time as string) || null,
          bounced: s.is_bounced === true,
          unsubscribed: s.is_unsubscribed === true,
        });
      }
      if (data.length < 100 || out.length >= num(r.total_stats)) break;
    }
    return out;
  });
}

// ---------- threads ----------

export type SlMessage = {
  type: "SENT" | "REPLY";
  from: string;
  to: string;
  time: string;
  subject: string | null;
  html: string;
  messageId: string;
  statsId: string;
  step: number | null;
};

export type SlCampaignLead = { leadId: string; email: string; status: string };

/** Every lead of a campaign with its campaign status (STARTED = queued, nothing sent yet; INPROGRESS, PAUSED, …). */
export async function campaignLeads(campaignId: string): Promise<SlCampaignLead[]> {
  const out: SlCampaignLead[] = [];
  for (let offset = 0; offset < 20_000; offset += 100) {
    type Lr = { data?: { status?: string; lead?: { id?: number | string; email?: string } }[] };
    const r = (await viaMcp())
      ? await mcp<{ leads?: { lead_id?: number; email?: string; status?: string }[] }>("get_campaign_leads", { campaign_id: Number(campaignId), offset, limit: 100 }).then(
          (m): Lr => ({ data: (m.leads ?? []).map((l) => ({ status: l.status, lead: { id: l.lead_id, email: l.email } })) }),
        )
      : await sl<Lr>("GET", `/campaigns/${campaignId}/leads?offset=${offset}&limit=100`);
    const rows = r.data ?? [];
    for (const x of rows) if (x.lead?.id && x.lead.email) out.push({ leadId: String(x.lead.id), email: String(x.lead.email).toLowerCase(), status: String(x.status ?? "") });
    // after a lead is deleted Smartlead can return a short page in the middle of the list, so only an empty page ends it
    if (rows.length === 0) break;
  }
  return out;
}

/** Stops one lead in one campaign (it gets no further email); reversible with resume in Smartlead. */
export async function pauseCampaignLead(campaignId: string, leadId: string): Promise<void> {
  if (await viaMcp()) await mcp("pause_lead", { campaign_id: Number(campaignId), lead_id: Number(leadId) });
  else await sl("POST", `/campaigns/${campaignId}/leads/${leadId}/pause`);
}

/** Lets a paused lead continue in one campaign. */
export async function resumeCampaignLead(campaignId: string, leadId: string): Promise<void> {
  if (await viaMcp()) await mcp("resume_lead", write({ campaign_id: Number(campaignId), lead_id: Number(leadId) }));
  else await sl("POST", `/campaigns/${campaignId}/leads/${leadId}/resume`, {});
}

// ---------- calls the n8n workflow makes (/api/internal/smartlead): REST bodies and answers, never cached ----------

/** The lead with its campaigns, or {} when Smartlead does not know the address. */
export async function leadRecord(email: string): Promise<Record<string, unknown>> {
  if (await viaMcp()) return (await mcp<{ lead?: Record<string, unknown> }>("get_lead_by_email", { email })).lead ?? {};
  return (await sl<Record<string, unknown> | null>("GET", `/leads/?email=${encodeURIComponent(email)}`)) ?? {};
}

export async function addCampaignLeads(campaignId: string, body: { lead_list: Record<string, unknown>[]; settings: Record<string, unknown> }): Promise<unknown> {
  const r = (await viaMcp()) ? await mcp("add_leads_to_campaign", write({ campaign_id: Number(campaignId), ...body })) : await sl("POST", `/campaigns/${campaignId}/leads`, body);
  dropCache(`analytics:${campaignId}`);
  return r;
}

/** Puts addresses on the account-wide block list (Smartlead takes emails as well as domains there). */
export async function blockEmails(emails: string[]): Promise<unknown> {
  return (await viaMcp()) ? mcp("add_domain_block_list", write({ domains: emails })) : sl("POST", "/leads/add-domain-block-list", { domain_block_list: emails });
}

export async function rawMessageHistory(campaignId: string, leadId: string): Promise<Record<string, unknown>> {
  if (await viaMcp()) return (await mcp<{ history?: Record<string, unknown> }>("get_campaign_lead_message_history", { campaign_id: Number(campaignId), lead_id: Number(leadId) })).history ?? {};
  return sl<Record<string, unknown>>("GET", `/campaigns/${campaignId}/leads/${leadId}/message-history`);
}

export async function leadIdByEmail(email: string): Promise<string | null> {
  return cached(`leadid:${email.toLowerCase()}`, 300_000, async () => {
    if (await viaMcp()) {
      const r = await mcp<{ lead?: { id?: number | string } }>("get_lead_by_email", { email });
      return r.lead?.id ? String(r.lead.id) : null;
    }
    try {
      const r = await sl<{ id?: number | string } | null>("GET", `/leads/?email=${encodeURIComponent(email)}`);
      return r && r.id ? String(r.id) : null;
    } catch (e) {
      if (e instanceof SmartleadError && e.status === 404) return null;
      throw e;
    }
  });
}

export function messageHistory(campaignId: string, leadId: string): Promise<SlMessage[]> {
  return cached(`thread:${campaignId}:${leadId}`, 15_000, async () => {
    type H = { history?: Record<string, unknown>[] };
    const r = (await viaMcp())
      ? ((await mcp<{ history?: H }>("get_campaign_lead_message_history", { campaign_id: Number(campaignId), lead_id: Number(leadId) })).history ?? {})
      : await sl<H>("GET", `/campaigns/${campaignId}/leads/${leadId}/message-history`);
    return (r.history ?? []).map((m) => ({
      type: m.type === "REPLY" ? "REPLY" : "SENT",
      from: String(m.from ?? ""),
      to: String(m.to ?? ""),
      time: String(m.time ?? ""),
      subject: (m.subject as string) || null,
      html: String(m.email_body ?? ""),
      messageId: String(m.message_id ?? ""),
      statsId: String(m.stats_id ?? ""),
      step: m.email_seq_number == null ? null : num(m.email_seq_number),
    }));
  });
}

/** Answers in the same thread. Smartlead quotes reply_email_body under our text, so only the prospect's own words go there. */
export async function replyInThread(
  campaignId: string,
  to: SlMessage,
  emailBodyHtml: string,
  quotedHtml: string,
): Promise<void> {
  const body = {
    email_stats_id: to.statsId,
    email_body: emailBodyHtml,
    reply_message_id: to.messageId,
    reply_email_time: new Date(to.time || Date.now()).toISOString(),
    reply_email_body: quotedHtml,
  };
  // the person pressed Send in the Inbox: that is the confirmation the connector asks for; never retried automatically
  if (await viaMcp()) await mcp("send_campaign_email_thread", { campaign_id: Number(campaignId), ...body });
  else await sl("POST", `/campaigns/${campaignId}/reply-email-thread`, body);
}

// ---------- controls (Email Analytics buttons) ----------

/** Turns warm-up on or off for one mailbox, keeping its current warm-up numbers (Smartlead defaults when it has none). */
export async function setWarmup(mailboxId: string, enabled: boolean): Promise<void> {
  const row = (await emailAccountRows()).find((r) => String(r.id) === mailboxId);
  if (!row) throw new SmartleadError("Mailbox not found in Smartlead", 404);
  const w = (row.warmup_details ?? {}) as Record<string, unknown>;
  await updateWarmup(mailboxId, {
    enabled,
    perDay: num(w.warmup_max_count) || num(w.max_email_per_day) || 20,
    rampup: Math.max(5, num(w.rampup_value)), // Smartlead refuses less than 5
    replyRate: num(w.reply_rate) || 30,
  });
}

export async function campaignMailboxIds(campaignId: string): Promise<string[]> {
  const rows = (await viaMcp())
    ? ((await mcp<{ email_accounts?: { id: number | string }[] }>("get_campaign_email_accounts", { campaign_id: Number(campaignId), summary: true })).email_accounts ?? [])
    : await sl<{ id: number | string }[]>("GET", `/campaigns/${campaignId}/email-accounts`);
  return (Array.isArray(rows) ? rows : []).map((r) => String(r.id));
}

/**
 * Starts or pauses sending for one campaign. Starting attaches every connected mailbox first when the campaign has
 * none (Smartlead cannot send without one). Smartlead's own error text is passed back if it refuses.
 */
export async function setSending(campaignId: string, on: boolean): Promise<{ attached: number }> {
  let attached = 0;
  if (on) {
    // Smartlead cannot start a campaign without a sending window. Default: Mon-Fri 07:00-15:00 New York
    // (12:00-20:00 UK), at most 20 new leads a day, 10 minutes between emails. Change it in Smartlead if needed.
    const c = await campaignRecord(campaignId);
    if (!c.scheduler_cron_value) {
      await setSchedule(campaignId, {
        timezone: "America/New_York",
        days: [1, 2, 3, 4, 5],
        startHour: "07:00",
        endHour: "15:00",
        minGap: 10,
        maxNewLeads: 20,
        startAt: new Date().toISOString(),
      });
    }
    const current = await campaignMailboxIds(campaignId);
    if (!current.length) {
      const boxes = (await listMailboxes()).filter((m) => m.smtpOk && m.imapOk).map((m) => Number(m.id));
      if (!boxes.length) throw new SmartleadError("No connected mailbox to send from");
      if (await viaMcp()) await mcp("add_email_accounts_to_campaign", write({ campaign_id: Number(campaignId), email_account_ids: boxes }));
      else await sl("POST", `/campaigns/${campaignId}/email-accounts`, { email_account_ids: boxes });
      attached = boxes.length;
    }
  }
  if (await viaMcp()) await mcp("update_campaign_status", write({ id: Number(campaignId), status: on ? "START" : "PAUSED" }));
  else await sl("POST", `/campaigns/${campaignId}/status`, { status: on ? "START" : "PAUSED" });
  dropCache("campaigns");
  dropCache(`analytics:${campaignId}`);
  return { attached };
}

// ---------- which mailbox sends for which campaign (Email Analytics board) ----------

export function campaignMailboxes(campaignId: string): Promise<string[]> {
  return cached(`campaign-boxes:${campaignId}`, 30_000, () => campaignMailboxIds(campaignId));
}

export async function attachMailbox(campaignId: string, mailboxId: string): Promise<void> {
  if (await viaMcp()) await mcp("add_email_accounts_to_campaign", write({ campaign_id: Number(campaignId), email_account_ids: [Number(mailboxId)] }));
  else await sl("POST", `/campaigns/${campaignId}/email-accounts`, { email_account_ids: [Number(mailboxId)] });
  dropCache(`campaign-boxes:${campaignId}`);
  dropCache("mailboxes");
}

export async function detachMailbox(campaignId: string, mailboxId: string): Promise<void> {
  // the person confirmed this in the board (it asks before removing the last working mailbox)
  if (await viaMcp()) await mcp("delete_email_accounts_from_campaign", { campaign_id: Number(campaignId), email_account_ids: [Number(mailboxId)] });
  else await sl("DELETE", `/campaigns/${campaignId}/email-accounts`, { email_account_ids: [Number(mailboxId)] });
  dropCache(`campaign-boxes:${campaignId}`);
  dropCache("mailboxes");
}

/** Emails a day the mailbox may send across all its campaigns. 0 = it sends nothing (used by "Stop"); warm-up is separate. */
export async function setDailyLimit(mailboxId: string, limit: number): Promise<void> {
  if (await viaMcp()) await mcp("update_email_account_details", write({ account_id: Number(mailboxId), max_email_per_day: limit }));
  else await sl("POST", `/email-accounts/${mailboxId}`, { max_email_per_day: limit });
  dropCache("mailboxes");
}

// ---------- email templates (sequence steps) ----------

export type SlSequenceVariant = { id: number; variant_label: string | null; subject: string; email_body: string; is_deleted?: boolean };
export type SlSequenceStep = {
  id: number;
  seq_number: number;
  subject: string;
  email_body: string;
  seq_delay_details?: { delayInDays?: number; delay_in_days?: number };
  sequence_variants?: SlSequenceVariant[] | null;
};

export async function getSequences(campaignId: string): Promise<SlSequenceStep[]> {
  const rows = (await viaMcp())
    ? ((await mcp<{ sequences?: SlSequenceStep[] }>("get_campaign_sequences", { campaign_id: Number(campaignId) })).sequences ?? [])
    : await sl<SlSequenceStep[]>("GET", `/campaigns/${campaignId}/sequences`);
  return (Array.isArray(rows) ? rows : []).sort((a, b) => a.seq_number - b.seq_number);
}

/** Writes all steps of a campaign at once (Smartlead replaces the sequence; ids keep each step and A/B version in place). */
export async function saveSequences(campaignId: string, sequences: unknown[]): Promise<void> {
  if (await viaMcp()) await mcp("save_campaign_sequences", { campaign_id: Number(campaignId), sequences });
  else await sl("POST", `/campaigns/${campaignId}/sequences`, { sequences });
}

// ---------- mailbox accounts (raw rows include logins; only src/lib/mailboxes.ts may use these) ----------

export function rawEmailAccounts(): Promise<Record<string, unknown>[]> {
  return emailAccountRows();
}

/** Creates (or, with id, updates) an SMTP/IMAP mailbox in Smartlead. Smartlead tests both logins and refuses bad ones. */
export async function saveEmailAccount(body: Record<string, unknown>): Promise<{ id: string | null; message: string }> {
  // The sign-in has no tool for this, so it always goes through the API key. 501 = no usable key (Base plan).
  const needsFile = () => new SmartleadError("Smartlead only lets the Pro plan add mailboxes by API. Use the upload file on the Mailboxes page.", 501);
  if (!(await apiKey())) throw needsFile();
  const r = await sl<Record<string, unknown>>("POST", "/email-accounts/save", body).catch((e) => {
    throw e instanceof SmartleadError && (e.status === 401 || e.status === 403) ? needsFile() : e;
  });
  dropCache("mailboxes");
  const id = (r && (r.emailAccountId ?? r.id ?? (r.data as Record<string, unknown> | undefined)?.id)) as string | number | undefined;
  return { id: id != null ? String(id) : null, message: String((r && (r.message as string)) || "saved") };
}
