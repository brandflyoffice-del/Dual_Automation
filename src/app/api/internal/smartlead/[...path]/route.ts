import { NextResponse } from "next/server";
import { internalAuthorized } from "@/lib/internal-auth";
import { addCampaignLeads, blockEmails, leadRecord, pauseCampaignLead, rawMessageHistory, resumeCampaignLead, SmartleadError } from "@/lib/smartlead";

export const dynamic = "force-dynamic";

// Internal: the n8n workflow's only way to Smartlead. Same paths, bodies and answers as Smartlead's REST API for the six
// calls the workflow makes, but run through the dashboard's Smartlead sign-in (src/lib/smartlead.ts), so it works on the
// Base plan, which has no API key. Anything else is 404. Caddy hides /api/internal/* from the internet, and the header
// x-fenebris-secret must match WEBHOOK_SECRET.
type Ctx = { params: Promise<{ path: string[] }> };
const isId = (s: string | undefined): s is string => !!s && /^\d+$/.test(s);
const isEmail = (v: unknown): v is string => typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

async function run(work: () => Promise<unknown>) {
  try {
    return NextResponse.json((await work()) ?? { ok: true }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    const status = e instanceof SmartleadError && [401, 404, 503].includes(e.status) ? e.status : 502;
    console.error(`[internal/smartlead] ${(e as Error).message}`);
    return bad((e as Error).message, status);
  }
}

export async function GET(req: Request, { params }: Ctx) {
  if (!internalAuthorized(req)) return bad("unauthorized", 401);
  const p = (await params).path;
  // GET /leads?email=
  if (p.length === 1 && p[0] === "leads") {
    const email = new URL(req.url).searchParams.get("email")?.trim();
    return isEmail(email) ? run(() => leadRecord(email)) : bad("email is required");
  }
  // GET /campaigns/{id}/leads/{lead}/message-history
  if (p.length === 5 && p[0] === "campaigns" && p[2] === "leads" && p[4] === "message-history" && isId(p[1]) && isId(p[3])) return run(() => rawMessageHistory(p[1], p[3]));
  return bad("Not found", 404);
}

export async function POST(req: Request, { params }: Ctx) {
  if (!internalAuthorized(req)) return bad("unauthorized", 401);
  const p = (await params).path;
  // POST /campaigns/{id}/leads/{lead}/pause | resume
  if (p.length === 5 && p[0] === "campaigns" && p[2] === "leads" && isId(p[1]) && isId(p[3])) {
    if (p[4] === "pause") return run(() => pauseCampaignLead(p[1], p[3]));
    if (p[4] === "resume") return run(() => resumeCampaignLead(p[1], p[3]));
  }
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  // POST /campaigns/{id}/leads
  if (p.length === 3 && p[0] === "campaigns" && p[2] === "leads" && isId(p[1])) {
    const list = body?.lead_list;
    if (!Array.isArray(list) || !list.length || !list.every((l) => isEmail((l as { email?: unknown })?.email))) return bad("lead_list needs leads with an email");
    return run(() => addCampaignLeads(p[1], { lead_list: list as Record<string, unknown>[], settings: (body?.settings as Record<string, unknown>) ?? {} }));
  }
  // POST /leads/add-domain-block-list (emails only: this workflow never blocks a whole domain)
  if (p.length === 2 && p[0] === "leads" && p[1] === "add-domain-block-list") {
    const list = body?.domain_block_list;
    if (!Array.isArray(list) || !list.length || !list.every(isEmail)) return bad("domain_block_list needs email addresses");
    return run(() => blockEmails(list));
  }
  return bad("Not found", 404);
}
