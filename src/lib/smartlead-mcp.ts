// Server-only client for Smartlead's official MCP server (https://mcp.smartlead.ai/mcp). The Smartlead Base plan has
// no REST API key, but the MCP server accepts the account's own OAuth sign-in ("Connect Smartlead" in Settings >
// Integrations). The access token is stored sealed (AES-GCM, src/lib/secret-box.ts) in app_settings "smartlead_mcp"
// and never leaves the server. Smartlead gives no refresh token and no expiry. One refused request does not end the
// connection: the saved sign-in is tried again first, and keepAlive() (server timer) keeps trying it after that, so only
// a sign-in Smartlead really revoked needs a person.
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { open, seal } from "@/lib/secret-box";

export const MCP_URL = "https://mcp.smartlead.ai/mcp";
const REGISTER_URL = "https://server.smartlead.ai/api/mcp-oauth/register";
const AUTHORIZE_URL = "https://app.smartlead.ai/oauth/authorize";
const TOKEN_URL = "https://server.smartlead.ai/api/mcp-oauth/token";
const SETTING = "smartlead_mcp";

type Stored = {
  /** One registered OAuth client per callback address (local and live differ). */
  clients?: Record<string, string>;
  token?: string; // sealed
  connectedAt?: string;
  lastOkAt?: string;
  /** Set when Smartlead refused the token; cleared by a new sign-in. */
  lastError?: string | null;
};

export class SmartleadMcpError extends Error {
  constructor(message: string, readonly kind: "not_connected" | "auth" | "tool" | "network" | "protocol" = "tool") {
    super(message);
  }
}

const b64u = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function load(): Promise<Stored> {
  const row = await db.appSetting.findUnique({ where: { key: SETTING } });
  return (row?.value as Stored | null) ?? {};
}

async function save(patch: Partial<Stored>): Promise<Stored> {
  const next = { ...(await load()), ...patch };
  const json = next as unknown as Prisma.InputJsonValue;
  await db.appSetting.upsert({ where: { key: SETTING }, create: { key: SETTING, value: json }, update: { value: json } });
  return next;
}

async function token(): Promise<string | null> {
  const s = await load();
  if (!s.token) return null;
  try {
    return open(s.token);
  } catch {
    return null;
  }
}

// ---------- sign-in (OAuth 2.1, public client, PKCE S256) ----------

export const PENDING_COOKIE = "sl_oauth";

/** The address the browser used (behind Caddy the Host header is the public name), so local and live both work. */
export function publicOrigin(req: Request): string {
  const h = req.headers;
  const host = h.get("x-forwarded-host") || h.get("host") || new URL(req.url).host;
  const proto = h.get("x-forwarded-proto") || (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https");
  return `${proto.split(",")[0].trim()}://${host}`;
}

export type PendingAuth = { state: string; verifier: string; redirect: string; clientId: string };

async function clientFor(redirect: string): Promise<string> {
  const s = await load();
  const known = s.clients?.[redirect];
  if (known) return known;
  const r = await fetch(REGISTER_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "BrandFly Outreach Dashboard",
      redirect_uris: [redirect],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json().catch(() => null)) as { client_id?: string; error_description?: string; message?: string } | null;
  if (!body?.client_id) throw new SmartleadMcpError(`Smartlead refused to register this dashboard (${r.status}): ${body?.error_description || body?.message || "no reason given"}`, "protocol");
  await save({ clients: { ...(s.clients ?? {}), [redirect]: body.client_id } });
  return body.client_id;
}

/** Starts a sign-in: returns Smartlead's consent page and what the callback needs to finish (kept in a sealed cookie). */
export async function beginAuth(redirect: string): Promise<{ url: string; pending: PendingAuth }> {
  const clientId = await clientFor(redirect);
  const verifier = b64u(randomBytes(32));
  const state = b64u(randomBytes(16));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const url =
    AUTHORIZE_URL +
    "?" +
    new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, resource: MCP_URL });
  return { url, pending: { state, verifier, redirect, clientId } };
}

export const sealPending = (p: PendingAuth) => seal(JSON.stringify({ ...p, at: Date.now() }));
export function openPending(v: string | undefined): PendingAuth | null {
  if (!v) return null;
  try {
    const p = JSON.parse(open(v)) as PendingAuth & { at: number };
    return Date.now() - p.at < 20 * 60_000 ? p : null; // a sign-in left open longer than 20 minutes starts again
  } catch {
    return null;
  }
}

/** Finishes a sign-in: swaps the code for a token, proves it on the MCP server, stores it. */
export async function finishAuth(p: PendingAuth, code: string): Promise<void> {
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirect, client_id: p.clientId, code_verifier: p.verifier, resource: MCP_URL }),
    signal: AbortSignal.timeout(15_000),
  });
  const t = (await r.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null;
  if (!t?.access_token) throw new SmartleadMcpError(`Smartlead did not give a token (${r.status}): ${t?.error_description || t?.error || "no reason given"}`, "auth");
  session = null;
  await callTool("get_campaigns", {}, t.access_token); // refuses to store a token that does not work
  await save({ token: seal(t.access_token), connectedAt: new Date().toISOString(), lastOkAt: new Date().toISOString(), lastError: null });
}

export async function disconnect(): Promise<void> {
  session = null;
  const s = await load();
  await save({ clients: s.clients, token: undefined, connectedAt: undefined, lastOkAt: undefined, lastError: null });
}

export type McpStatus = { connected: boolean; connectedAt: string | null; lastOkAt: string | null; lastError: string | null };

export async function mcpStatus(): Promise<McpStatus> {
  const s = await load().catch(() => ({}) as Stored);
  return { connected: !!s.token && !s.lastError, connectedAt: s.connectedAt ?? null, lastOkAt: s.lastOkAt ?? null, lastError: s.lastError ?? null };
}

export const mcpConnected = async () => (await mcpStatus()).connected;

// ---------- JSON-RPC over Streamable HTTP ----------

const g = globalThis as unknown as { __slMcp?: { sid: string | null; token: string } | null };
let session: { sid: string | null; token: string } | null = g.__slMcp ?? null;
let rpcId = 0;

type RpcReply = { result?: Record<string, unknown>; error?: { code?: number; message?: string } };

async function post(tok: string, sid: string | null, body: unknown, timeoutMs: number): Promise<{ status: number; sid: string | null; reply: RpcReply | null; text: string }> {
  let res: Response;
  try {
    res = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tok}`,
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new SmartleadMcpError(`Could not reach Smartlead: ${(e as Error).message}`, "network");
  }
  const text = await res.text();
  let reply: RpcReply | null = null;
  const trimmed = text.trim();
  try {
    if (trimmed.startsWith("{")) reply = JSON.parse(trimmed) as RpcReply;
    else {
      // SSE: the answer is the last "data:" line that parses as a JSON-RPC reply
      const datas = trimmed.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
      for (let i = datas.length - 1; i >= 0 && !reply; i--) {
        try {
          const j = JSON.parse(datas[i]) as RpcReply & { id?: unknown };
          if (j.result || j.error) reply = j;
        } catch {
          /* not JSON */
        }
      }
    }
  } catch {
    reply = null;
  }
  return { status: res.status, sid: res.headers.get("mcp-session-id"), reply, text };
}

const INIT = { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "brandfly-dashboard", version: "1" } } };

/** After a 401: returns when the sign-in still works on a second try (the caller repeats its request), else throws. */
async function authFailed(tok: string, override: boolean) {
  session = null;
  g.__slMcp = null;
  if (!override) {
    await new Promise((r) => setTimeout(r, 2000));
    const again = await post(tok, null, { jsonrpc: "2.0", id: ++rpcId, ...INIT }, 20_000); // a network error here is thrown as such
    if (again.reply?.result) return;
    if (again.status !== 401) throw new SmartleadMcpError(`Smartlead did not answer properly (${again.status}); try again in a minute`, "network");
    if ((await token()) === tok) await save({ lastError: "Smartlead no longer accepts the saved sign-in. Press Reconnect Smartlead." });
  }
  throw new SmartleadMcpError("Smartlead sign-in expired or was revoked: reconnect Smartlead in Settings > Integrations", "auth");
}

const refused = () => new SmartleadMcpError("Smartlead refused the request (403); try again in a minute", "network");

async function openSession(tok: string, override: boolean): Promise<{ sid: string | null; token: string }> {
  let r = await post(tok, null, { jsonrpc: "2.0", id: ++rpcId, ...INIT }, 20_000);
  if (r.status === 401) {
    await authFailed(tok, override);
    r = await post(tok, null, { jsonrpc: "2.0", id: ++rpcId, ...INIT }, 20_000);
  }
  if (r.status === 403) throw refused();
  if (!r.reply?.result) throw new SmartleadMcpError(`Smartlead connector did not start (${r.status}): ${r.reply?.error?.message || r.text.slice(0, 200)}`, "protocol");
  await post(tok, r.sid, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, 15_000);
  const s = { sid: r.sid, token: tok };
  if (!override) {
    session = s;
    g.__slMcp = s;
  }
  return s;
}

async function rpc(method: string, params: unknown, override?: string, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  const tok = override ?? (await token());
  if (!tok) throw new SmartleadMcpError("Smartlead is not connected: press Connect Smartlead in Settings > Integrations", "not_connected");
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = !override && session && session.token === tok ? session : await openSession(tok, !!override);
    const r = await post(tok, s.sid, { jsonrpc: "2.0", id: ++rpcId, method, params }, timeoutMs);
    if (r.status === 401) {
      await authFailed(tok, !!override);
      continue; // refused once, but the sign-in works: ask again
    }
    if (r.status === 403) throw refused();
    // an expired or unknown session: start a new one once
    if ((r.status === 404 || r.status === 400) && attempt === 0 && /session/i.test(r.text)) {
      session = null;
      g.__slMcp = null;
      continue;
    }
    if (r.reply?.error) throw new SmartleadMcpError(`Smartlead: ${r.reply.error.message || "error"}`, "protocol");
    if (!r.reply?.result) throw new SmartleadMcpError(`Smartlead answered ${r.status}: ${r.text.slice(0, 200)}`, "protocol");
    return r.reply.result;
  }
  throw new SmartleadMcpError("Smartlead connector session could not be opened", "protocol");
}

/**
 * Calls one Smartlead MCP tool and returns its data: the structured result when the server gives one, else the text
 * content parsed as JSON (or the text itself). A tool error (isError) is thrown with Smartlead's own message.
 */
export async function callTool<T = unknown>(name: string, args: Record<string, unknown> = {}, overrideToken?: string): Promise<T> {
  const res = await rpc("tools/call", { name, arguments: args }, overrideToken);
  const content = Array.isArray(res.content) ? (res.content as { type?: string; text?: string }[]) : [];
  const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
  if (res.isError) throw new SmartleadMcpError(`Smartlead ${name}: ${text.slice(0, 400) || "failed"}`, "tool");
  if (!overrideToken) {
    const s = await load().catch(() => null);
    // remember that it works, at most once a minute
    if (s && (!s.lastOkAt || Date.now() - new Date(s.lastOkAt).getTime() > 60_000)) await save({ lastOkAt: new Date().toISOString(), lastError: null }).catch(() => {});
  }
  if (res.structuredContent !== undefined) return res.structuredContent as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

/**
 * Keeps the connection alive without anyone opening the dashboard: uses the saved sign-in about once an hour, and when
 * Smartlead refused it, tries it again every 10 minutes and clears the error as soon as it works.
 */
export async function keepAlive(): Promise<void> {
  const s = await load();
  const tok = s.token ? await token() : null;
  if (!tok) return;
  if (s.lastError) {
    await callTool("get_current_account", {}, tok);
    if ((await token()) === tok) await save({ lastError: null, lastOkAt: new Date().toISOString() });
    console.log("[smartlead] the saved sign-in works again");
  } else if (!s.lastOkAt || Date.now() - new Date(s.lastOkAt).getTime() > 60 * 60_000) await callTool("get_current_account");
}

let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
export function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    keepAlive().catch((e) => console.error(`[smartlead] keep-alive: ${(e as Error).message}`));
  }, 10 * 60_000);
}

export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };

/** The tool list with argument schemas (cached 30 minutes). */
let toolCache: { at: number; tools: McpTool[] } | null = null;
export async function listTools(force = false): Promise<McpTool[]> {
  if (!force && toolCache && Date.now() - toolCache.at < 30 * 60_000) return toolCache.tools;
  const res = await rpc("tools/list", {});
  const tools = (Array.isArray(res.tools) ? res.tools : []) as McpTool[];
  toolCache = { at: Date.now(), tools };
  return tools;
}

/** A fresh key for write tools, so a retried request is not applied twice by Smartlead. */
export const idempotencyKey = () => b64u(randomBytes(16));

/** The Smartlead plan of the signed-in account, e.g. BASE_PLAN (kept for an hour). */
let planMemo: { at: number; plan: string } | null = null;
export async function smartleadPlan(): Promise<string | null> {
  if (planMemo && Date.now() - planMemo.at < 60 * 60_000) return planMemo.plan;
  const a = await callTool<{ plan_details?: { plan_type?: string } }>("get_current_account").catch(() => null);
  const plan = a?.plan_details?.plan_type ?? null;
  if (plan) planMemo = { at: Date.now(), plan };
  return plan;
}
