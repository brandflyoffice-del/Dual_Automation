"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Loader2, MailCheck } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Camp = { id: string; name: string; queued: number };
type Check = {
  campaignId: string;
  level: 1 | 2 | 3;
  dryRun: boolean;
  status: "running" | "done" | "failed";
  total: number;
  checked: number;
  paused: number;
  summary: Record<string, number>;
  message: string;
  finishedAt: string | null;
};

const VERDICT: Record<string, string> = {
  ok: "Mailbox confirmed",
  catch_all: "Catch-all company",
  unknown: "Server did not answer",
  blocked: "Server refused the check",
  invalid: "Does not exist",
  disposable: "Throwaway inbox",
};
const LEVEL_KEEPS: Record<1 | 2 | 3, string> = {
  3: "keeps only confirmed mailboxes",
  2: "keeps confirmed mailboxes and catch-all companies",
  1: "removes only addresses that do not exist",
};
const shortName = (n: string) => n.split(/\s+[—–-]\s+/).pop() || n;

/**
 * Email Analytics: checks the emails a campaign has not sent yet against their mail servers and pauses the ones that fail
 * the chosen bounce level. "Check only" changes nothing; paused leads stay in Smartlead and can be resumed there.
 */
export function QueueCheck({ campaigns }: { campaigns: Camp[] }) {
  const withQueue = campaigns.filter((c) => c.queued > 0);
  const [campaignId, setCampaignId] = useState(withQueue[0]?.id ?? campaigns[0]?.id ?? "");
  const [level, setLevel] = useState<1 | 2 | 3>(3);
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (id: string) => {
    if (!id) return;
    const r = await fetch(`/api/smartlead/queue-check?campaignId=${id}`, { cache: "no-store" }).catch(() => null);
    const j = r && r.ok ? ((await r.json()) as { check: Check | null }) : null;
    setCheck(j?.check ?? null);
    if (j?.check?.status === "running") timer.current = setTimeout(() => load(id), 4000);
  }, []);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    void load(campaignId);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [campaignId, load]);

  async function start(dryRun: boolean) {
    const camp = campaigns.find((c) => c.id === campaignId);
    if (!dryRun && !window.confirm(`Pause every queued email in "${shortName(camp?.name ?? campaignId)}" that fails Level ${level} (${LEVEL_KEEPS[level]})?\n\nPaused leads get no email; they stay in Smartlead and can be resumed there.`)) return;
    setBusy(true);
    try {
      const r = await fetch("/api/smartlead/queue-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ campaignId, level, dryRun }) });
      const j = (await r.json()) as { check?: Check; error?: string };
      if (!r.ok || !j.check) throw new Error(j.error || "Could not start the check");
      setCheck(j.check);
      timer.current = setTimeout(() => load(campaignId), 3000);
      toast.info(dryRun ? "Checking the queued emails (nothing is changed)" : "Checking and pausing the failing emails", { description: "This takes about a minute per 40 emails." });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const running = check?.status === "running";
  const pct = check && check.total ? Math.round((check.checked / check.total) * 100) : 0;

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MailCheck className="size-4" /> Check queued emails
        </CardTitle>
        <CardDescription>
          Asks each company&apos;s mail server whether the address exists (no email is sent) for the leads a campaign has not emailed yet, and
          pauses the ones that would likely bounce. New launches are checked automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={campaignId}
            onChange={(e) => setCampaignId(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            disabled={running}
          >
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {shortName(c.name)} · {c.queued} queued
              </option>
            ))}
          </select>
          <div className="inline-flex rounded-md border border-input bg-muted p-0.5">
            {([3, 2, 1] as const).map((n) => (
              <button
                key={n}
                type="button"
                disabled={running}
                onClick={() => setLevel(n)}
                className={cn("rounded px-3 py-1 text-[13px]", level === n ? "bg-background font-medium shadow-sm" : "text-muted-foreground")}
              >
                Level {n}
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" disabled={busy || running || !campaignId} onClick={() => start(true)}>
            Check only
          </Button>
          <Button size="sm" disabled={busy || running || !campaignId} onClick={() => start(false)}>
            {busy && <Loader2 className="size-3.5 animate-spin" />} Check and pause failing
          </Button>
        </div>
        <p className="text-[12px] text-muted-foreground">Level {level} {LEVEL_KEEPS[level]}.</p>

        {check && (
          <div className="rounded-lg border border-border p-3">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              {running && <Loader2 className="size-3.5 animate-spin" />}
              {check.message}
            </div>
            {running && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded bg-foreground/[0.06]">
                <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
              </div>
            )}
            {Object.keys(check.summary).length > 0 && (
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
                {Object.entries(check.summary)
                  .sort((a, b) => b[1] - a[1])
                  .map(([k, v]) => (
                    <span key={k}>
                      {VERDICT[k] ?? k}: <span className="font-medium text-foreground">{v}</span>
                    </span>
                  ))}
              </div>
            )}
            <p className="mt-1 text-[11px] text-muted-foreground">
              Level {check.level} · {check.dryRun ? "check only" : "failing emails paused"}
              {check.finishedAt ? ` · finished ${new Date(check.finishedAt).toLocaleString()}` : ""}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
