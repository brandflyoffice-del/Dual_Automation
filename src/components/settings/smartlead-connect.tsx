"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CheckCircle2, Link2, Loader2, Plug, Unplug, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

type Status = { connected: boolean; connectedAt: string | null; lastOkAt: string | null; lastError: string | null };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "");

/**
 * Settings > Integrations: sign in to Smartlead (OAuth) instead of an API key. Smartlead's Base plan has no API key,
 * but its official connector accepts the account's own sign-in. The token stays on the server.
 */
export function SmartleadConnect() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const params = useSearchParams();
  const router = useRouter();

  useEffect(() => {
    fetch("/api/smartlead/connection", { cache: "no-store" })
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => setStatus({ connected: false, connectedAt: null, lastOkAt: null, lastError: null }));
  }, []);

  // result of the sign-in round trip (?smartlead=connected|error&reason=...)
  useEffect(() => {
    const r = params.get("smartlead");
    if (!r) return;
    if (r === "connected") toast.success("Smartlead connected", { description: "Mailboxes, limits and campaigns now load from Smartlead." });
    else toast.error("Smartlead not connected", { description: params.get("reason") || "Try again", duration: 15000 });
    router.replace("/settings?tab=integrations");
  }, [params, router]);

  async function disconnect() {
    setBusy(true);
    const r = await fetch("/api/smartlead/connection", { method: "DELETE" }).catch(() => null);
    if (r?.ok) setStatus(await r.json());
    setBusy(false);
    toast.success("Smartlead disconnected");
  }

  const needsReconnect = !!status?.lastError;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Link2 className="size-4 text-emerald" /> Smartlead connection
          {!status ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : status.connected ? (
            <Badge variant="emerald">Connected</Badge>
          ) : needsReconnect ? (
            <Badge variant="rose">Sign-in expired</Badge>
          ) : (
            <Badge variant="outline">Not connected</Badge>
          )}
        </CardTitle>
        <CardDescription>
          Smartlead&apos;s Base plan has no API key. Sign in to Smartlead once here instead: the dashboard then reads and changes mailbox limits,
          warm-up and campaign schedules for you. Smartlead opens in this tab; approve the connection and you come back here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {status?.connected && (
          <p className="flex items-center gap-1.5 text-xs text-emerald">
            <CheckCircle2 className="size-3.5" /> Connected {when(status.connectedAt)}
            {status.lastOkAt && <span className="text-muted-foreground">· last worked {when(status.lastOkAt)}</span>}
          </p>
        )}
        {needsReconnect && (
          <p className="flex items-start gap-1.5 text-xs text-rose-600">
            <XCircle className="mt-px size-3.5 shrink-0" /> {status?.lastError}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" asChild>
            <a href="/api/smartlead/connect">
              <Plug className="size-3.5" /> {status?.connected ? "Sign in again" : needsReconnect ? "Reconnect Smartlead" : "Connect Smartlead"}
            </a>
          </Button>
          {(status?.connected || needsReconnect) && (
            <Button size="sm" variant="ghost" onClick={disconnect} disabled={busy}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Unplug className="size-3.5" />} Disconnect
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
