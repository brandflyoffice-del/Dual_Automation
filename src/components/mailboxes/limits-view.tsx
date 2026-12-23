"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CalendarClock, CheckCircle2, Flame, Info, Loader2, Mail, Pencil, RefreshCw, Send, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { LimitsCampaign, LimitsMailbox, LimitsOverview } from "@/app/api/smartlead/limits/route";
import type { SlSchedule } from "@/lib/smartlead";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TIMEZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Europe/Paris", "Asia/Dubai", "Asia/Kolkata", "Australia/Sydney", "UTC"];
const STATUS_VARIANT: Record<string, "emerald" | "amber" | "outline" | "rose" | "sky"> = { ACTIVE: "emerald", PAUSED: "amber", DRAFTED: "outline", COMPLETED: "sky", STOPPED: "rose" };
const fmt = (n: number) => n.toLocaleString("en-US");
const when = (iso: string | null, tz?: string) =>
  iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", ...(tz ? { timeZone: tz } : {}) }) : "";

async function post(body: unknown): Promise<{ ok?: boolean; readBack?: unknown; error?: string }> {
  const r = await fetch("/api/smartlead/limits", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return ((await r?.json().catch(() => null)) as { ok?: boolean; readBack?: unknown; error?: string } | null) ?? { error: "Could not reach the dashboard" };
}

/** Mailboxes & Limits: what each mailbox may send, has sent today and has left, warm-up, campaign schedules and problems. */
export function LimitsView() {
  const [data, setData] = useState<LimitsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await fetch("/api/smartlead/limits", { cache: "no-store" }).catch(() => null);
    const j = (await r?.json().catch(() => null)) as (LimitsOverview & { error?: string }) | null;
    if (r?.ok && j) {
      setData(j);
      setError(null);
    } else setError(j?.error || "Could not load from Smartlead");
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    // the "Add mailboxes" card tells us when Smartlead has new ones
    window.addEventListener("mailboxes-changed", load);
    return () => window.removeEventListener("mailboxes-changed", load);
  }, [load]);

  if (!data && loading)
    return (
      <Card>
        <CardContent className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Reading mailboxes and campaigns from Smartlead…
        </CardContent>
      </Card>
    );
  if (!data)
    return (
      <Card>
        <CardContent className="space-y-3 p-6">
          <p className="flex items-start gap-2 text-sm text-rose-600">
            <XCircle className="mt-0.5 size-4 shrink-0" /> {error}
          </p>
          <div className="flex gap-2">
            <Button size="sm" asChild>
              <Link href="/settings?tab=integrations">Open Smartlead connection</Link>
            </Button>
            <Button size="sm" variant="outline" onClick={load}>
              <RefreshCw className="size-3.5" /> Try again
            </Button>
          </div>
        </CardContent>
      </Card>
    );

  const boxes = data.mailboxes;
  const working = boxes.filter((m) => m.smtpOk && m.imapOk);
  const limitTotal = working.reduce((n, m) => n + m.dailyLimit, 0);
  const sentToday = boxes.reduce((n, m) => n + m.sentToday, 0);
  const left = working.reduce((n, m) => n + m.left, 0);
  const sent7 = data.days.reduce((n, d) => n + d.sent, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="emerald">{data.connection.via === "sign-in" ? "Connected by Smartlead sign-in" : "Connected by API key"}</Badge>
        {data.connection.plan && <Badge variant="outline">{data.connection.plan.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</Badge>}
        <span>Read from Smartlead {when(data.checkedAt)}</span>
        <Button size="xs" variant="outline" onClick={load} disabled={loading} className="ml-auto">
          {loading ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />} Refresh
        </Button>
      </div>

      {data.problems.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <AlertTriangle className="size-4 text-amber-600" /> Needs attention
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 pt-0">
            {data.problems.map((p, i) => (
              <p key={i} className={cn("flex items-start gap-2 text-[13px]", p.level === "error" ? "text-rose-600" : p.level === "warn" ? "text-amber-700" : "text-muted-foreground")}>
                {p.level === "info" ? <Info className="mt-0.5 size-3.5 shrink-0" /> : p.level === "error" ? <XCircle className="mt-0.5 size-3.5 shrink-0" /> : <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />}
                {p.text}
              </p>
            ))}
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Working mailboxes" value={`${working.length} / ${boxes.length}`} sub="SMTP and IMAP login OK" />
        <Stat label="Daily limit, all mailboxes" value={fmt(limitTotal)} sub="most emails a day" />
        <Stat label="Sent today" value={fmt(sentToday)} sub="Smartlead's count per mailbox" />
        <Stat label="Left today" value={fmt(left)} sub="limit minus sent today" tone="emerald" />
        <Stat label="Sent, last 7 days" value={fmt(sent7)} sub={`${fmt(data.days.reduce((n, d) => n + d.bounced, 0))} bounced`} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mail className="size-4 text-emerald" /> Mailboxes and daily limits
          </CardTitle>
          <CardDescription>
            Each mailbox&apos;s limit is shared by all its campaigns. &quot;Sent today&quot; is Smartlead&apos;s own counter for the mailbox (campaign emails, not warm-up).
            Changes go straight to Smartlead and are read back to confirm.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {boxes.length === 0 ? (
            <div className="space-y-2 px-5 pb-5 text-sm text-muted-foreground">
              <p>Smartlead shows no mailboxes in this account, so no campaign can send.</p>
              <a href="#add" className="text-[13px] text-emerald hover:underline">
                Add them in the &quot;Add mailboxes&quot; card above
              </a>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {boxes.map((m) => (
                <MailboxRow key={m.id} m={m} onSaved={load} />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CalendarClock className="size-4 text-emerald" /> Campaigns: status and sending schedule
          </CardTitle>
          <CardDescription>
            Days, hours, time zone, gap between emails and new leads a day, per campaign. Changing a schedule does not start or pause a campaign.
          </CardDescription>
        </CardHeader>
        <CardContent className="divide-y divide-border p-0">
          {data.campaigns.map((c, i) => (
            <CampaignRow key={c.settings?.id ?? i} c={c} boxes={boxes} onSaved={load} />
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Send className="size-4 text-emerald" /> Sending, last 7 days (all campaigns)
          </CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-7 gap-2 pt-0 text-center">
          {data.days.map((d) => (
            <div key={d.date} className="rounded-md bg-foreground/[0.04] px-1 py-2">
              <div className="text-[10px] text-muted-foreground">{new Date(d.date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric" })}</div>
              <div className="font-metric text-base font-semibold">{fmt(d.sent)}</div>
              <div className="text-[10px] text-muted-foreground">{d.bounced ? `${d.bounced} bounced` : "\u00a0"}</div>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "emerald" }) {
  return (
    <Card>
      <CardContent className="p-4 pt-4">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className={cn("mt-2 font-metric text-2xl font-semibold", tone === "emerald" && "text-emerald")}>{value}</div>
        <div className="mt-1 text-[11px] text-muted-foreground">{sub}</div>
      </CardContent>
    </Card>
  );
}

function NumberField({ label, value, onChange, min, max, hint }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; hint?: string }) {
  return (
    <label className="block text-[11px] text-muted-foreground">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
        className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 font-metric text-[13px] text-foreground outline-none focus:border-emerald/60"
      />
      {hint && <span className="mt-0.5 block text-[10px]">{hint}</span>}
    </label>
  );
}

/** Review step: lists what will change before anything is sent to Smartlead. */
function Review({ changes, busy, onSave, onBack }: { changes: string[]; busy: boolean; onSave: () => void; onBack: () => void }) {
  return (
    <div className="space-y-2 rounded-md border border-amber-300/60 bg-amber-50/60 p-3">
      <p className="text-[12px] font-medium">This will change in Smartlead:</p>
      <ul className="list-disc space-y-0.5 pl-5 text-[12px]">
        {changes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex gap-2 pt-1">
        <Button size="xs" onClick={onSave} disabled={busy}>
          {busy ? <Loader2 className="size-3 animate-spin" /> : <CheckCircle2 className="size-3" />} Save to Smartlead
        </Button>
        <Button size="xs" variant="ghost" onClick={onBack} disabled={busy}>
          Back
        </Button>
      </div>
    </div>
  );
}

function MailboxRow({ m, onSaved }: { m: LimitsMailbox; onSaved: () => void }) {
  const w = m.warmup;
  const stopped = m.stoppedLimit != null;
  const startLimit = stopped ? (m.stoppedLimit as number) : m.dailyLimit;
  const startWarm = { enabled: w?.status === "ACTIVE", perDay: w?.perDay || 20, rampup: Math.max(5, w?.rampup || 5), replyRate: Math.max(20, w?.replyRate ?? 30) };
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(startLimit);
  const [warm, setWarm] = useState(startWarm);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);

  const limitChanged = limit !== startLimit;
  const warmChanged = JSON.stringify(warm) !== JSON.stringify(startWarm);
  const changes = [
    ...(limitChanged ? [`Daily limit ${startLimit} → ${limit}${stopped ? " (kept until the mailbox is started again)" : ""}`] : []),
    ...(warm.enabled !== startWarm.enabled ? [`Warm-up ${warm.enabled ? "on" : "off"}`] : []),
    ...(warm.perDay !== startWarm.perDay ? [`Warm-up emails a day ${startWarm.perDay} → ${warm.perDay}`] : []),
    ...(warm.rampup !== startWarm.rampup ? [`Warm-up daily ramp-up ${startWarm.rampup} → ${warm.rampup}`] : []),
    ...(warm.replyRate !== startWarm.replyRate ? [`Warm-up reply rate ${startWarm.replyRate}% → ${warm.replyRate}%`] : []),
  ];
  const invalid =
    !Number.isInteger(limit) || limit < 0 || limit > 500 || !(warm.perDay >= 1 && warm.perDay <= 50) || !(warm.rampup >= 5 && warm.rampup <= 20) || !(warm.replyRate >= 20 && warm.replyRate <= 100);

  async function save() {
    setBusy(true);
    const problems: string[] = [];
    if (limitChanged) {
      const r = await post({ action: "limit", mailboxId: m.id, limit });
      const back = r.readBack as LimitsMailbox | null;
      if (r.error) problems.push(r.error);
      else if (!stopped && back && back.dailyLimit !== limit) problems.push(`Smartlead still shows a limit of ${back.dailyLimit}`);
    }
    if (warmChanged) {
      const r = await post({ action: "warmup", mailboxId: m.id, ...warm });
      if (r.error) problems.push(r.error);
    }
    setBusy(false);
    if (problems.length) toast.error(`${m.fromEmail}: not fully saved`, { description: problems.join(" · "), duration: 15000 });
    else {
      toast.success(`${m.fromEmail} saved`, { description: "Saved in Smartlead and read back." });
      setOpen(false);
      setReview(false);
    }
    onSaved();
  }

  return (
    <div className="px-5 py-3">
      <div className="grid items-center gap-3 md:grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,0.6fr))_minmax(0,1.3fr)_auto]">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium">{m.fromEmail}</div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {m.fromName}
            {m.smtpOk && m.imapOk ? <Badge variant="emerald">Connected</Badge> : <Badge variant="rose">{!m.smtpOk ? "SMTP fails" : "IMAP fails"}</Badge>}
            {stopped && <Badge variant="amber">Stopped{m.stoppedUntil ? " today" : ""}</Badge>}
            <span>{m.campaigns} campaign{m.campaigns === 1 ? "" : "s"}</span>
          </div>
        </div>
        <Metric label="Daily limit" value={stopped ? `0 (was ${m.stoppedLimit})` : fmt(m.dailyLimit)} />
        <Metric label="Sent today" value={fmt(m.sentToday)} />
        <Metric label="Left today" value={fmt(m.left)} strong />
        <div className="text-[11px] text-muted-foreground">
          <div className="flex items-center gap-1">
            <Flame className={cn("size-3.5", w?.status === "ACTIVE" ? "text-amber-600" : "text-muted-foreground")} /> Warm-up {w ? (w.status === "ACTIVE" ? "on" : "off") : "not set up"}
            {w?.reputation && <span>· reputation {w.reputation}</span>}
          </div>
          {w && (
            <div>
              7 days: {fmt(w.sent)} sent · {fmt(w.spam)} in spam{w.perDay ? ` · ${w.perDay}/day` : ""}
            </div>
          )}
        </div>
        <Button size="xs" variant="outline" onClick={() => setOpen((o) => !o)}>
          <Pencil className="size-3" /> Edit
        </Button>
      </div>
      {open && (
        <div className="mt-3 space-y-3 rounded-md bg-foreground/[0.03] p-3">
          {review ? (
            <Review changes={changes} busy={busy} onSave={save} onBack={() => setReview(false)} />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-5">
                <NumberField label="Daily sending limit" value={limit} onChange={setLimit} min={0} max={500} hint="0 = sends nothing" />
                <label className="flex items-center gap-2 self-center pt-3 text-[12px]">
                  <input type="checkbox" checked={warm.enabled} onChange={(e) => setWarm({ ...warm, enabled: e.target.checked })} className="size-4 accent-[var(--emerald)]" />
                  Warm-up on
                </label>
                <NumberField label="Warm-up emails a day" value={warm.perDay} onChange={(n) => setWarm({ ...warm, perDay: n })} min={1} max={50} hint="1-50" />
                <NumberField label="Daily ramp-up" value={warm.rampup} onChange={(n) => setWarm({ ...warm, rampup: n })} min={5} max={20} hint="5-20" />
                <NumberField label="Warm-up reply rate %" value={warm.replyRate} onChange={(n) => setWarm({ ...warm, replyRate: n })} min={20} max={100} hint="20-100" />
              </div>
              <div className="flex gap-2">
                <Button size="xs" onClick={() => setReview(true)} disabled={!changes.length || invalid}>
                  Review changes
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setLimit(startLimit);
                    setWarm(startWarm);
                    setOpen(false);
                  }}
                >
                  Cancel
                </Button>
                {invalid && <span className="self-center text-[11px] text-rose-600">A value is outside Smartlead&apos;s range.</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Metric({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground md:hidden">{label}</div>
      <div className={cn("font-metric text-[13px]", strong && "font-semibold text-emerald")}>{value}</div>
      <div className="hidden text-[10px] text-muted-foreground md:block">{label}</div>
    </div>
  );
}

function scheduleText(s: SlSchedule) {
  const days = [...s.days].sort().map((d) => DAYS[d]).join(", ");
  return `${days} · ${s.startHour}-${s.endHour} ${s.timezone.replace(/_/g, " ")} · ${s.maxNewLeads} new leads a day · ${s.minGap} min between emails`;
}

function CampaignRow({ c, boxes, onSaved }: { c: LimitsCampaign; boxes: LimitsMailbox[]; onSaved: () => void }) {
  const s = c.settings;
  const st = c.stats;
  const start: SlSchedule = s?.schedule ?? { timezone: "America/New_York", days: [1, 2, 3, 4, 5], startHour: "09:00", endHour: "17:00", minGap: 10, maxNewLeads: 20, startAt: null };
  const [open, setOpen] = useState(false);
  const [sch, setSch] = useState<SlSchedule>(start);
  const [newStart, setNewStart] = useState("");
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!s) return <div className="px-5 py-3 text-[12px] text-rose-600">Could not read this campaign: {c.error}</div>;

  const attached = boxes.filter((b) => c.mailboxIds.includes(b.id));
  const capacity = attached.filter((b) => b.smtpOk && b.imapOk).reduce((n, b) => n + (b.stoppedLimit != null ? 0 : b.dailyLimit), 0);
  const tzList = TIMEZONES.includes(start.timezone) ? TIMEZONES : [start.timezone, ...TIMEZONES];

  const changes = [
    ...(sch.timezone !== start.timezone ? [`Time zone ${start.timezone} → ${sch.timezone}`] : []),
    ...(JSON.stringify([...sch.days].sort()) !== JSON.stringify([...start.days].sort()) ? [`Days ${[...start.days].sort().map((d) => DAYS[d]).join(", ")} → ${[...sch.days].sort().map((d) => DAYS[d]).join(", ")}`] : []),
    ...(sch.startHour !== start.startHour || sch.endHour !== start.endHour ? [`Hours ${start.startHour}-${start.endHour} → ${sch.startHour}-${sch.endHour}`] : []),
    ...(sch.minGap !== start.minGap ? [`Minutes between emails ${start.minGap} → ${sch.minGap}`] : []),
    ...(sch.maxNewLeads !== start.maxNewLeads ? [`New leads a day ${start.maxNewLeads} → ${sch.maxNewLeads}`] : []),
    ...(newStart ? [`Start sending from ${newStart.replace("T", " ")} (${sch.timezone})`] : []),
    ...(!s.schedule ? ["Create the first sending schedule"] : []),
  ];
  const invalid = !sch.days.length || !(sch.endHour > sch.startHour) || !(sch.minGap >= 3) || !(sch.maxNewLeads >= 1) || !Number.isInteger(sch.maxNewLeads) || !Number.isInteger(sch.minGap);

  async function save() {
    setBusy(true);
    const r = await post({ action: "schedule", campaignId: s!.id, schedule: { ...sch, startAt: newStart || sch.startAt } });
    setBusy(false);
    const back = (r.readBack as { schedule?: SlSchedule | null } | undefined)?.schedule;
    if (r.error || !back) toast.error(`${s!.name}: schedule not saved`, { description: r.error || "Smartlead did not return the schedule", duration: 15000 });
    else {
      const same = back.maxNewLeads === sch.maxNewLeads && back.startHour === sch.startHour && back.endHour === sch.endHour && back.timezone === sch.timezone;
      if (same) toast.success(`${s!.name}: schedule saved`, { description: `Smartlead now shows: ${scheduleText(back)}` });
      else toast.warning(`${s!.name}: saved, but Smartlead shows something else`, { description: scheduleText(back), duration: 15000 });
      setOpen(false);
      setReview(false);
      setNewStart("");
    }
    onSaved();
  }

  return (
    <div className="px-5 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-medium">{s.name}</span>
            <Badge variant={STATUS_VARIANT[s.status] ?? "outline"}>{s.status.toLowerCase()}</Badge>
            <span className="font-metric text-[11px] text-muted-foreground">#{s.id}</span>
          </div>
          <div className="text-[12px] text-muted-foreground">{s.schedule ? scheduleText(s.schedule) : "No sending schedule yet"}</div>
          <div className="text-[11px] text-muted-foreground">
            {attached.length} mailbox{attached.length === 1 ? "" : "es"} attached · up to {fmt(capacity)} emails a day
            {st && (
              <>
                {" "}
                · {fmt(st.leads.total)} leads: {fmt(st.leads.inProgress)} in progress, {fmt(st.leads.notStarted)} not started, {fmt(st.leads.completed)} finished,{" "}
                {fmt(st.leads.paused)} paused · {fmt(st.sent)} sent, {fmt(st.bounces)} bounced, {fmt(st.replies)} replies
              </>
            )}
          </div>
          {s.schedule?.startAt && <div className="text-[11px] text-muted-foreground">Sends from {when(s.schedule.startAt, s.schedule.timezone)} ({s.schedule.timezone})</div>}
        </div>
        <Button size="xs" variant="outline" onClick={() => setOpen((o) => !o)}>
          <Pencil className="size-3" /> Edit schedule
        </Button>
      </div>
      {open && (
        <div className="mt-3 space-y-3 rounded-md bg-foreground/[0.03] p-3">
          {review ? (
            <Review changes={changes} busy={busy} onSave={save} onBack={() => setReview(false)} />
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                {DAYS.map((d, i) => {
                  const on = sch.days.includes(i);
                  return (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setSch({ ...sch, days: on ? sch.days.filter((x) => x !== i) : [...sch.days, i] })}
                      className={cn("h-7 rounded-md border px-2.5 text-[12px]", on ? "border-emerald/40 bg-emerald/10 font-medium text-emerald" : "border-border text-muted-foreground hover:bg-foreground/[0.04]")}
                    >
                      {d}
                    </button>
                  );
                })}
              </div>
              <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <label className="block text-[11px] text-muted-foreground lg:col-span-2">
                  Time zone
                  <select value={sch.timezone} onChange={(e) => setSch({ ...sch, timezone: e.target.value })} className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 text-[13px] text-foreground outline-none focus:border-emerald/60">
                    {tzList.map((t) => (
                      <option key={t} value={t}>
                        {t.replace(/_/g, " ")}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-[11px] text-muted-foreground">
                  From
                  <input type="time" value={sch.startHour} onChange={(e) => setSch({ ...sch, startHour: e.target.value })} className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 font-metric text-[13px] text-foreground outline-none focus:border-emerald/60" />
                </label>
                <label className="block text-[11px] text-muted-foreground">
                  Until
                  <input type="time" value={sch.endHour} onChange={(e) => setSch({ ...sch, endHour: e.target.value })} className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 font-metric text-[13px] text-foreground outline-none focus:border-emerald/60" />
                </label>
                <NumberField label="New leads a day" value={sch.maxNewLeads} onChange={(n) => setSch({ ...sch, maxNewLeads: n })} min={1} max={2000} hint={`mailboxes allow ${fmt(capacity)} emails a day`} />
                <NumberField label="Minutes between emails" value={sch.minGap} onChange={(n) => setSch({ ...sch, minGap: n })} min={3} max={1440} hint="at least 3" />
              </div>
              <label className="block max-w-xs text-[11px] text-muted-foreground">
                Start sending from (optional, in the campaign time zone)
                <input type="datetime-local" value={newStart} onChange={(e) => setNewStart(e.target.value)} className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 font-metric text-[13px] text-foreground outline-none focus:border-emerald/60" />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button size="xs" onClick={() => setReview(true)} disabled={!changes.length || invalid}>
                  Review changes
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setSch(start);
                    setNewStart("");
                    setOpen(false);
                  }}
                >
                  Cancel
                </Button>
                {invalid && <span className="self-center text-[11px] text-rose-600">Pick at least one day, an end time after the start, and numbers in range.</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
