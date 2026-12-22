"use client";

import { useEffect, useState } from "react";
import { ExternalLink, Loader2, Wallet } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EMAILS_PER_LEAD, planBudget, workdaysUntil, WORKDAYS_PER_MONTH, type Budget } from "@/lib/budget-shared";

const usd = (n: number) => `$${n.toFixed(2)}`;
const fmt = (n: number) => n.toLocaleString("en-US");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Monthly lead budget: is the Apify plan the right size for what the mailboxes can send? */
export function LeadBudget() {
  const [data, setData] = useState<Budget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [boxes, setBoxes] = useState(5);
  const [each, setEach] = useState(20);

  useEffect(() => {
    fetch("/api/budget", { cache: "no-store" })
      .then(async (r) => {
        const j = (await r.json()) as Budget & { error?: string };
        if (!r.ok) throw new Error(j.error);
        setData(j);
        if (j.smartlead?.mailboxes && j.smartlead.perDay) {
          setBoxes(j.smartlead.mailboxes);
          setEach(Math.max(1, Math.round(j.smartlead.perDay / j.smartlead.mailboxes)));
        }
      })
      .catch((e: Error) => setError(e.message || "Could not load the budget"));
  }, []);

  if (!data)
    return (
      <Card>
        <CardContent className="flex items-center gap-2 p-5 text-sm text-muted-foreground">
          {error ? `Lead budget could not be loaded: ${error}` : <><Loader2 className="size-4 animate-spin" /> Working out the lead budget…</>}
        </CardContent>
      </Card>
    );

  const { apify: a, smartlead: s } = data;
  const phoneShare = a.last?.leads ? a.last.phones / a.last.leads : 0.15;
  const p = planBudget(boxes, each, phoneShare);
  const left = Math.max(0, a.limitUsd - a.usedUsd);
  const rate = p.options.find((o) => o.id === a.plan) ?? p.starter;
  const creditBuys = Math.floor(left / (rate.lead + rate.phone * phoneShare));
  const daysLeft = a.resetsAt ? workdaysUntil(new Date(a.resetsAt)) : 0;
  const canStart = Math.floor((p.emailsPerDay * daysLeft) / EMAILS_PER_LEAD);
  const waiting = s?.waiting ?? 0;
  const room = s?.contactLimit != null ? Math.max(0, s.contactLimit - s.stored) : Infinity;
  const toFind = Math.max(0, Math.min(canStart - waiting, room));
  const noMailbox = !!s && s.mailboxes === 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Wallet className="size-4 text-emerald" /> Monthly lead budget
          {a.plan && <Badge variant="outline">Apify {a.plan.charAt(0) + a.plan.slice(1).toLowerCase()}</Badge>}
        </CardTitle>
        <CardDescription>
          Compares what the Apify plan can buy with what the mailboxes can send. Each lead gets up to {EMAILS_PER_LEAD} emails; a month has about {WORKDAYS_PER_MONTH} sending days.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Fact label="Last billing month" value={a.last ? `${usd(a.last.usedUsd)} used` : "Not available"} sub={a.last ? `${fmt(a.last.leads)} leads found, ${fmt(a.last.phones)} with a mobile` : ""} />
          <Fact label="Credit left now" value={`${usd(left)} of ${usd(a.limitUsd)}`} sub={`buys about ${fmt(creditBuys)} leads${a.resetsAt ? ` · expires ${day(a.resetsAt)}` : ""}`} />
          <Fact label="Leads waiting for their first email" value={s ? fmt(waiting) : "Not available"} sub={s ? (s.contactLimit ? `${fmt(s.stored)} of ${fmt(s.contactLimit)} contacts used in Smartlead` : `${fmt(s.stored)} contacts in Smartlead`) : "Smartlead is not connected"} />
        </div>

        <div className="rounded-lg bg-foreground/[0.03] p-4">
          <div className="flex flex-wrap items-end gap-4">
            <Num label="Mailboxes" value={boxes} max={500} onChange={setBoxes} />
            <Num label="Emails a day, each" value={each} max={200} onChange={setEach} />
            <p className="pb-1.5 text-[13px] text-muted-foreground">
              = {fmt(p.emailsPerDay)} emails a day, <span className="font-medium text-foreground">about {fmt(p.leads)} new leads a month</span>
            </p>
          </div>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {p.options.map((o) => {
              const fits = o.cost <= o.credit;
              const best = p.best?.id === o.id;
              return (
                <div key={o.id} className={`rounded-md border bg-card px-3 py-2.5 ${best ? "border-emerald/50" : "border-border"}`}>
                  <div className="flex items-center justify-between gap-2 text-[13px] font-medium">
                    <span>
                      Apify {o.name} · ${o.price} a month
                    </span>
                    {best && <Badge variant="emerald">Best fit</Badge>}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {fmt(p.leads)} leads cost {usd(o.cost)} of the {usd(o.credit)} credit{fits ? "" : ": not enough"}. Room for {fmt(o.maxLeads)} leads.
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            To use all of Starter&apos;s ${p.starter.credit} you would need about {fmt(p.mailboxesForStarter)} mailboxes at {fmt(each)} emails a day each.
          </p>
        </div>

        <p className="text-[13px]">
          <span className="font-medium">{a.resetsAt ? `Until ${day(a.resetsAt)}: ` : "Now: "}</span>
          {noMailbox && "no mailbox is connected, so new leads would only wait. Once these mailboxes send, "}
          {!s
            ? `The mailboxes above can start about ${fmt(canStart)} new leads. Connect Smartlead to see how many are already waiting.`
            : toFind > 0
            ? `${noMailbox ? "find" : "Find"} about ${fmt(toFind)} more leads on top of the ${fmt(waiting)} waiting (about ${fmt(Math.ceil(toFind / Math.max(1, daysLeft / 5)))} a week).`
            : room <= 0
              ? `${noMailbox ? "remove" : "Remove"} finished contacts in Smartlead first: its contact limit is reached.`
              : `${noMailbox ? "email" : "Email"} the ${fmt(waiting)} waiting leads first; more leads are not needed yet.`}
        </p>
        <a href="https://console.apify.com/billing" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-emerald hover:underline">
          <ExternalLink className="size-3" /> Change the Apify plan
        </a>
      </CardContent>
    </Card>
  );
}

function Fact({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 font-metric text-lg font-semibold">{value}</div>
      <div className="text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}

function Num({ label, value, max, onChange }: { label: string; value: number; max: number; onChange: (n: number) => void }) {
  return (
    <label className="block w-32 text-[11px] text-muted-foreground">
      {label}
      <input
        type="number"
        min={0}
        max={max}
        value={value}
        onChange={(e) => onChange(Math.max(0, Math.min(max, Math.round(Number(e.target.value) || 0))))}
        className="mt-1 block h-8 w-full rounded-md border border-border bg-card px-2 font-metric text-[13px] text-foreground outline-none focus:border-emerald/60"
      />
    </label>
  );
}
