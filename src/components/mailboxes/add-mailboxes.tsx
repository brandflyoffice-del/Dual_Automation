"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, ExternalLink, Eye, EyeOff, Loader2, MailPlus, Plus, X, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Saved = { email: string; name: string; watching: boolean; watchError: string | null; inSmartlead: boolean | null; smtpHost: string; smtpPort: number; imapHost: string; imapPort: number };
type Server = { smtpHost: string; smtpPort: number; imapHost: string; imapPort: number };
type Row = { email: string; password: string; name: string; state?: "busy" | "ok" | "error"; note?: string };

const PRESETS: { label: string; server: Server }[] = [
  { label: "Google Workspace (app password)", server: { smtpHost: "smtp.gmail.com", smtpPort: 465, imapHost: "imap.gmail.com", imapPort: 993 } },
  { label: "Microsoft 365", server: { smtpHost: "smtp.office365.com", smtpPort: 587, imapHost: "outlook.office365.com", imapPort: 993 } },
  { label: "Zoho Mail", server: { smtpHost: "smtp.zoho.com", smtpPort: 465, imapHost: "imap.zoho.com", imapPort: 993 } },
];
const SMARTLEAD_URL = "https://app.smartlead.ai/app/email-accounts/emails";
const EMPTY: Row = { email: "", password: "", name: "" };
const POLL_MS = 20_000;
const POLL_FOR_MS = 15 * 60_000;

/** Add sending mailboxes once, here: each login is tested and saved, then all of them go into Smartlead with one upload. */
export function AddMailboxes() {
  const [saved, setSaved] = useState<Saved[] | null>(null);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[]>([EMPTY]);
  const [server, setServer] = useState<Server>(PRESETS[0].server);
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [limit, setLimit] = useState("20");
  const [warmup, setWarmup] = useState(true);
  const [dashPassword, setDashPassword] = useState("");
  const [showDash, setShowDash] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const serverTouched = useRef(false);

  const load = useCallback(async () => {
    const r = await fetch("/api/mailboxes", { cache: "no-store" }).catch(() => null);
    const j = (await r?.json().catch(() => null)) as { mailboxes?: Saved[] } | null;
    if (!r?.ok || !j?.mailboxes) return null;
    setSaved(j.mailboxes);
    const last = j.mailboxes[j.mailboxes.length - 1];
    if (last && !serverTouched.current) setServer({ smtpHost: last.smtpHost, smtpPort: last.smtpPort, imapHost: last.imapHost, imapPort: last.imapPort });
    return j.mailboxes;
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // After the file is downloaded: watch Smartlead until the uploaded mailboxes show up, then link them here.
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const t = setInterval(async () => {
      const list = await load();
      if (list?.length && list.every((m) => m.inSmartlead)) {
        setWaiting(false);
        await fetch("/api/mailboxes/sync", { method: "POST" }).catch(() => null);
        window.dispatchEvent(new Event("mailboxes-changed"));
        toast.success("All mailboxes are in Smartlead", { description: "They are linked to this dashboard and ready for your campaigns." });
      } else if (Date.now() - started > POLL_FOR_MS) setWaiting(false);
    }, POLL_MS);
    return () => clearInterval(t);
  }, [waiting, load]);

  const setRow = (i: number, p: Partial<Row>) => setRows((o) => o.map((r, n) => (n === i ? { ...r, ...p } : r)));

  /** Cells copied from Excel / Google Sheets (email, password, name) fill as many rows as they need. */
  function onPaste(i: number, e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text.trim())) return;
    e.preventDefault();
    const name = rows[i].name || rows[0].name;
    const add = text.split(/\r?\n/).map((l) => l.split("\t").map((c) => c.trim())).filter((c) => c[0]?.includes("@")).map((c) => ({ email: c[0], password: c[1] ?? "", name: c[2] || name }));
    if (add.length) setRows((o) => [...o.slice(0, i), ...add, ...o.slice(i + 1).filter((r) => r.email || r.password)]);
  }

  const filled = rows.filter((r) => r.email.trim() || r.password);
  const dailyLimit = Number(limit);
  const limitOk = Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 200;
  const ready = filled.length > 0 && limitOk && filled.every((r) => r.email.includes("@") && r.password.length >= 4 && r.name.trim().length >= 2);

  async function save() {
    setSaving(true);
    const left: Row[] = [];
    let ok = 0;
    let direct = 0;
    for (const [i, r] of rows.entries()) {
      if (!r.email.trim() && !r.password) continue;
      setRow(i, { state: "busy", note: undefined });
      const res = await fetch("/api/mailboxes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromName: r.name, fromEmail: r.email, password: r.password, ...server, dailyLimit, warmup }),
      }).catch(() => null);
      const j = (await res?.json().catch(() => null)) as { ok?: boolean; inSmartlead?: boolean; note?: string | null; error?: string } | null;
      if (res?.ok && j?.ok) {
        ok++;
        if (j.inSmartlead) direct++;
        setRow(i, { state: "ok" });
        if (j.note) toast.warning(`${r.email}: saved here, not in Smartlead yet`, { description: j.note, duration: 15000 });
      } else {
        const note = j?.error || "Could not reach the dashboard";
        setRow(i, { state: "error", note });
        left.push({ ...r, state: "error", note });
      }
    }
    setSaving(false);
    setRows(left.length ? left : [EMPTY]);
    if (!left.length) setOpen(false);
    if (ok) toast.success(`${ok} mailbox${ok === 1 ? "" : "es"} tested and saved`, { description: direct === ok ? "Already in Smartlead." : "Next: put them in Smartlead with one upload (step 2)." });
    if (left.length) toast.error(`${left.length} not saved`, { description: "The reason is shown next to each one." });
    await load();
    if (direct) window.dispatchEvent(new Event("mailboxes-changed"));
  }

  async function download(e: React.FormEvent) {
    e.preventDefault();
    setDownloading(true);
    const r = await fetch("/api/mailboxes/smartlead-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: dashPassword, dailyLimit, warmup }),
    }).catch(() => null);
    setDownloading(false);
    if (!r?.ok) {
      const j = (await r?.json().catch(() => null)) as { error?: string } | null;
      toast.error("File not made", { description: j?.error || "Could not reach the dashboard" });
      return;
    }
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = "smartlead-mailboxes.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setDashPassword("");
    setWaiting(true);
    toast.success(`File ready: ${r.headers.get("x-mailbox-count")} mailboxes`, { description: "Upload it in Smartlead, then delete it: it contains the mailbox passwords.", duration: 12000 });
  }

  const missing = saved?.filter((m) => m.inSmartlead === false) ?? [];
  const last = saved?.[saved.length - 1];
  const presets = last ? [{ label: "Same server as my mailboxes", server: { smtpHost: last.smtpHost, smtpPort: last.smtpPort, imapHost: last.imapHost, imapPort: last.imapPort } }, ...PRESETS] : PRESETS;
  const same = (a: Server, b: Server) => a.smtpHost === b.smtpHost && a.imapHost === b.imapHost;
  const pickServer = (s: Partial<Server>) => {
    serverTouched.current = true;
    setServer((o) => ({ ...o, ...s }));
  };

  const options = (
    <div className="flex flex-wrap items-center gap-4 text-[12px]">
      <label className="flex items-center gap-2">
        Emails a day, each mailbox
        <Input className="h-8 w-16" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={warmup} onChange={(e) => setWarmup(e.target.checked)} className="size-4 accent-[var(--emerald)]" /> Warm-up on
      </label>
      {!limitOk && <span className="text-rose-600">Use 1 to 200</span>}
    </div>
  );

  return (
    <Card id="add" className="scroll-mt-4">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <MailPlus className="size-4 text-emerald" /> Add mailboxes
          </CardTitle>
          {!open && (
            <Button size="xs" onClick={() => setOpen(true)}>
              <Plus className="size-3" /> Add mailboxes
            </Button>
          )}
        </div>
        <CardDescription>Type each mailbox once, here. The login is tested and stored encrypted, then all of them go into Smartlead together.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {open && (
          <div className="space-y-3 rounded-md bg-foreground/[0.03] p-3">
            <div className="text-[13px] font-medium">1. Enter the mailboxes</div>
            <div className="flex flex-wrap gap-1">
              {presets.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => pickServer(p.server)}
                  className={cn("rounded-full border px-2.5 py-1 text-[11px]", same(p.server, server) ? "border-emerald/40 bg-emerald/10 font-medium text-emerald" : "border-border text-muted-foreground")}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px] text-muted-foreground md:grid-cols-[1fr_5rem_1fr_5rem]">
              <label>SMTP server<Input className="mt-1 h-8 text-[13px] text-foreground" value={server.smtpHost} onChange={(e) => pickServer({ smtpHost: e.target.value })} /></label>
              <label>Port<Input className="mt-1 h-8 text-[13px] text-foreground" inputMode="numeric" value={server.smtpPort || ""} onChange={(e) => pickServer({ smtpPort: Number(e.target.value) || 0 })} /></label>
              <label>IMAP server<Input className="mt-1 h-8 text-[13px] text-foreground" value={server.imapHost} onChange={(e) => pickServer({ imapHost: e.target.value })} /></label>
              <label>Port<Input className="mt-1 h-8 text-[13px] text-foreground" inputMode="numeric" value={server.imapPort || ""} onChange={(e) => pickServer({ imapPort: Number(e.target.value) || 0 })} /></label>
            </div>
            <div className="space-y-2">
              {rows.map((r, i) => (
                <div key={i}>
                  <div className="grid items-center gap-2 md:grid-cols-[1.3fr_1fr_0.8fr_2rem]">
                    <Input aria-label="Email address" placeholder="name@yourdomain.com" autoComplete="off" className="h-8 text-[13px]" value={r.email} disabled={saving} onPaste={(e) => onPaste(i, e)} onChange={(e) => setRow(i, { email: e.target.value })} />
                    <div className="relative">
                      <Input aria-label="Mailbox password" placeholder="Password or app password" type={show ? "text" : "password"} autoComplete="new-password" className="h-8 pr-9 text-[13px]" value={r.password} disabled={saving} onChange={(e) => setRow(i, { password: e.target.value })} />
                      <button type="button" onClick={() => setShow((v) => !v)} aria-label={show ? "Hide passwords" : "Show passwords"} className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground">
                        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </button>
                    </div>
                    <Input aria-label="Sender name" placeholder="Sender name" className="h-8 text-[13px]" value={r.name} disabled={saving} onChange={(e) => setRow(i, { name: e.target.value })} />
                    <div className="flex justify-center">
                      {r.state === "busy" ? (
                        <Loader2 className="size-4 animate-spin text-muted-foreground" />
                      ) : r.state === "ok" ? (
                        <CheckCircle2 className="size-4 text-emerald" />
                      ) : (
                        rows.length > 1 && (
                          <button type="button" aria-label="Remove row" onClick={() => setRows((o) => o.filter((_, n) => n !== i))} className="text-muted-foreground hover:text-foreground">
                            <X className="size-4" />
                          </button>
                        )
                      )}
                    </div>
                  </div>
                  {r.state === "error" && (
                    <p className="mt-1 flex items-start gap-1.5 text-[12px] text-rose-600">
                      <XCircle className="mt-0.5 size-3.5 shrink-0" /> {r.note}
                    </p>
                  )}
                </div>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">Many mailboxes? Copy the columns email, password, sender name from Excel or Google Sheets and paste into the first email box.</p>
            {options}
            <div className="flex flex-wrap gap-2">
              <Button size="xs" variant="outline" disabled={saving} onClick={() => setRows((o) => [...o, { ...EMPTY, name: o[o.length - 1]?.name ?? "" }])}>
                <Plus className="size-3" /> Another mailbox
              </Button>
              <Button size="xs" onClick={save} disabled={saving || !ready}>
                {saving ? <Loader2 className="size-3 animate-spin" /> : <CheckCircle2 className="size-3" />} Test and save{filled.length > 1 ? ` ${filled.length}` : ""}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setOpen(false)} disabled={saving}>
                Close
              </Button>
            </div>
          </div>
        )}

        {missing.length > 0 && (
          <form onSubmit={download} className="space-y-3 rounded-md border border-amber-300/60 bg-amber-50/60 p-3">
            <div className="text-[13px] font-medium">
              {open ? "2. " : ""}Put {missing.length} saved mailbox{missing.length === 1 ? "" : "es"} into Smartlead with one upload
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-[12px]">
              <li>Type your dashboard password and download the file. No mailbox password has to be typed again.</li>
              <li>
                <a href={SMARTLEAD_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-emerald hover:underline">
                  Open Smartlead <ExternalLink className="size-3" />
                </a>{" "}
                &gt; <b>Connect Mailbox</b> (or <b>+ Add</b>) &gt; <b>Bulk upload email accounts</b>, and choose the file.
              </li>
              <li>Delete the file. It contains the mailbox passwords.</li>
            </ol>
            {!open && options}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-56">
                <Input aria-label="Dashboard password" placeholder="Your dashboard password" type={showDash ? "text" : "password"} autoComplete="current-password" className="h-8 pr-9 text-[13px]" value={dashPassword} onChange={(e) => setDashPassword(e.target.value)} />
                <button type="button" onClick={() => setShowDash((v) => !v)} aria-label={showDash ? "Hide password" : "Show password"} className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground">
                  {showDash ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              <Button size="sm" type="submit" disabled={downloading || !limitOk || !dashPassword}>
                {downloading ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />} Download file for Smartlead
              </Button>
              {waiting && (
                <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> Waiting for them to appear in Smartlead…
                </span>
              )}
            </div>
          </form>
        )}

        {saved && saved.length > 0 && (
          <div className="divide-y divide-border rounded-md border border-border">
            {saved.map((m) => (
              <div key={m.email} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate font-medium">{m.email}</span>
                {m.watching ? <Badge variant="emerald">Dashboard login works</Badge> : <Badge variant="amber">{m.watchError ? "Dashboard login fails" : "Dashboard connecting"}</Badge>}
                {m.inSmartlead === null ? <Badge variant="outline">Smartlead not read</Badge> : m.inSmartlead ? <Badge variant="emerald">In Smartlead</Badge> : <Badge variant="amber">Not in Smartlead yet</Badge>}
              </div>
            ))}
          </div>
        )}
        {saved?.length === 0 && !open && <p className="text-sm text-muted-foreground">No mailboxes saved yet.</p>}
      </CardContent>
    </Card>
  );
}
