import { NextResponse } from "next/server";
import { integrationValues } from "@/lib/integrations";
import { internalAuthorized } from "@/lib/internal-auth";

export const dynamic = "force-dynamic";

// Internal: the n8n workflow loads the active API keys here at the start of each run ("Keys: ..." nodes), over the
// Docker network (http://dashboard:3400). Caddy answers 404 for /api/internal/* from the internet, and the header
// x-fenebris-secret must match WEBHOOK_SECRET.
export async function GET(req: Request) {
  if (!internalAuthorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json(await integrationValues(), { headers: { "cache-control": "no-store" } });
}
