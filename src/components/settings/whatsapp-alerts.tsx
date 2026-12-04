"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BellRing, Link2, Loader2, LogOut, MessageCircle, Phone, Save, Send, Smartphone, X } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { WA_NUMBER_RE, waDigits } from "@/lib/settings-shared";
import { cn } from "@/lib/utils";

type Info = { status: "off" | "connecting" | "qr" | "open"; qr: string | null; phone: string | null; error: string | null; paired: boolean; numbers: string[] };

const MAX = 10;
const PAIR_STEPS = [
  "Open WhatsApp on the phone that should send the alerts (a spare number is best).",
  "Tap ⋮ (Android) or Settings (iPhone), then Linked devices, then Link a device.",
  "Point the phone at the QR code on this page.",
];

export function WhatsAppAlerts() {
  const input = useRef<HTMLInputElement>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [numbers, setNumbers] = useState<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "connect" | "logout" | "test" | "save">("");

  const load = useCallback(async (first = false) => {
    const r = await fetch("/api/whatsapp", { cache: "no-store" });
    const d: Info = await r.json();
    setInfo(d);
    if (first) {
      setNumbers(d.numbers);
      setSaved(d.numbers);
    }
  }, []);

  useEffect(() => {
    load(true).catch(() => toast.error("Could not load WhatsApp alerts"));
  }, [load]);
  // while pairing or reconnecting, refresh every 2 s (the QR code changes about every 20 s)
  useEffect(() => {
    if (!info || info.status === "open" || (info.status === "off" && !info.paired)) return;
    const t = setInterval(() => load().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [info, load]);

  function add(text = draft): string[] | null {
    const parts = text.split(/[,;\n]+/).map(waDigits).filter(Boolean);
    if (!parts.length) return numbers;
    const bad = parts.filter((p) => !WA_NUMBER_RE.test(p));
    const next = [...numbers];
    for (const p of parts) if (WA_NUMBER_RE.test(p) && !next.includes(p) && next.length < MAX) next.push(p);
    setNumbers(next);
    if (bad.length) {
      setDraft(bad.join(", "));
      setError("Use the full number with the country code, e.g. 91 98765 43210.");
      return null;
    }
    setError("");
    setDraft("");
    return next;
  }

  async function act(action: "connect" | "logout" | "test") {
    setBusy(action);
    try {
      const r = await fetch("/api/whatsapp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
      const d = await r.json();
      if (!r.ok) return toast.error(d.error || "Something went wrong");
      setInfo((i) => ({ ...(i as Info), ...d }));
      if (action === "test") toast.success(`Test sent to ${d.sent} ${d.sent === 1 ? "number" : "numbers"}`, d.failed?.length ? { description: `Not sent: ${d.failed.map((f: { number: string }) => f.number).join(", ")}` } : undefined);
      if (action === "logout") toast.success("Disconnected from WhatsApp");
    } catch (e) {
      toast.error("Network error", { description: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  async function save() {
    const list = draft.trim() ? add() : numbers;
    if (!list) return;
    setBusy("save");
    try {
      const r = await fetch("/api/whatsapp", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ numbers: list }) });
      const d = await r.json();
      if (!r.ok) return toast.error(d.error || "Could not save");
      setNumbers(d.numbers);
      setSaved(d.numbers);
      toast.success("Saved. These numbers get a WhatsApp when a launch ends.");
    } catch (e) {
      toast.error("Network error", { description: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  if (!info) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading WhatsApp alerts…
      </div>
    );
  }

  const open = info.status === "open";
  const dirty = saved.join() !== numbers.join();
  const pretty = (n: string) => `+${n}`;

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <span className="flex size-8 items-center justify-center rounded-lg bg-emerald/10 text-emerald">
                <Smartphone className="size-4" />
              </span>
              Sending WhatsApp
            </CardTitle>
            <Badge variant={open ? "emerald" : info.status === "off" ? "outline" : "amber"}>
              {open ? "Connected" : info.status === "qr" ? "Waiting for scan" : info.status === "connecting" ? "Connecting…" : "Not connected"}
            </Badge>
          </div>
          <CardDescription>
            Alerts are sent from a WhatsApp account linked here like WhatsApp Web. Link it once; it stays linked after restarts until someone logs it out on the phone.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 pt-5">
          {open ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald/25 bg-emerald/[0.06] px-3 py-3">
              <span className="flex items-center gap-2 text-[13px]">
                <Link2 className="size-4 text-emerald" />
                Linked to <span className="font-metric font-medium">{info.phone ? pretty(info.phone) : "WhatsApp"}</span>
              </span>
              <Button size="sm" variant="secondary" onClick={() => act("logout")} disabled={!!busy}>
                {busy === "logout" ? <Loader2 className="animate-spin" /> : <LogOut />}
                Disconnect
              </Button>
            </div>
          ) : info.status === "qr" && info.qr ? (
            <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={info.qr} alt="WhatsApp QR code" className="size-56 shrink-0 rounded-lg border border-border bg-white p-1" />
              <ol className="space-y-2.5 text-[13px]">
                {PAIR_STEPS.map((s, i) => (
                  <li key={s} className="flex gap-2.5">
                    <span className="font-metric flex size-6 shrink-0 items-center justify-center rounded-full border border-emerald/30 text-[11px] font-semibold text-emerald">{i + 1}</span>
                    <span className="pt-0.5 leading-snug">{s}</span>
                  </li>
                ))}
                <li className="text-[11px] text-muted-foreground">The code refreshes by itself; this page updates when the phone is linked.</li>
              </ol>
            </div>
          ) : (
            <div className="space-y-3">
              {info.error && <p className="rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-[12px] text-amber-900">{info.error}</p>}
              <Button onClick={() => act("connect")} disabled={!!busy || info.status === "connecting"}>
                {busy === "connect" || info.status === "connecting" ? <Loader2 className="animate-spin" /> : <MessageCircle />}
                {info.status === "connecting" ? "Connecting…" : "Connect WhatsApp"}
              </Button>
            </div>
          )}
          <p className="rounded-lg bg-muted/60 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            This uses WhatsApp Web, not the paid WhatsApp Business API. Use it only for your own team&apos;s alerts (a few messages a day); a spare number is
            safest.
          </p>
        </CardContent>
      </Card>

      <Card className="h-fit">
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <span className="flex size-8 items-center justify-center rounded-lg bg-indigo/10 text-indigo">
                <BellRing className="size-4" />
              </span>
              Who gets the alerts
            </CardTitle>
            <Badge variant={numbers.length ? "emerald" : "outline"}>
              <span className="font-metric">
                {numbers.length}/{MAX}
              </span>
              numbers
            </Badge>
          </div>
          <CardDescription>A WhatsApp goes to these numbers when a launch finishes (how many leads were added), fails or ends without new leads.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 pt-5">
          <div>
            <label htmlFor="wa-number" className="mb-1.5 block text-[13px] font-medium">
              WhatsApp numbers
            </label>
            <div
              onClick={() => input.current?.focus()}
              className={cn(
                "flex min-h-11 cursor-text flex-wrap items-center gap-1.5 rounded-md border bg-card px-2 py-1.5 transition-colors focus-within:ring-2",
                error ? "border-rose-500 focus-within:ring-rose-500/25" : "border-input focus-within:border-ring focus-within:ring-ring/30",
              )}
            >
              {numbers.map((n) => (
                <span key={n} className="inline-flex items-center gap-1 rounded-md border border-emerald/25 bg-emerald/[0.07] py-0.5 pl-2 pr-1 text-[12px]">
                  <Phone className="size-3 shrink-0 text-emerald" />
                  <span className="font-metric">{pretty(n)}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${pretty(n)}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setNumbers(numbers.filter((x) => x !== n));
                    }}
                    className="rounded p-0.5 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
              <input
                id="wa-number"
                ref={input}
                value={draft}
                type="tel"
                autoComplete="off"
                disabled={numbers.length >= MAX}
                placeholder={numbers.length >= MAX ? "List is full" : numbers.length ? "Add another…" : "+91 98765 43210"}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (error) setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === ",") {
                    if (!draft.trim()) return;
                    e.preventDefault();
                    add();
                  }
                  if (e.key === "Backspace" && !draft && numbers.length) setNumbers(numbers.slice(0, -1));
                }}
                onBlur={() => draft.trim() && add()}
                className="h-7 min-w-40 flex-1 bg-transparent px-1 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
              />
            </div>
            <p className={cn("mt-1.5 text-[11px]", error ? "text-rose-600" : "text-muted-foreground")}>
              {error || "Full number with the country code. Press Enter after each one."}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button onClick={save} disabled={(!dirty && !draft.trim()) || !!busy}>
              {busy === "save" ? <Loader2 className="animate-spin" /> : <Save />}
              Save numbers
            </Button>
            <Button variant="secondary" onClick={() => act("test")} disabled={!open || !saved.length || dirty || !!busy} title={!open ? "Connect WhatsApp first" : dirty ? "Save the numbers first" : ""}>
              {busy === "test" ? <Loader2 className="animate-spin" /> : <Send />}
              Send a test
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
