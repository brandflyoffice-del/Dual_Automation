import { NextResponse } from "next/server";
import { disconnect, mcpStatus } from "@/lib/smartlead-mcp";
import { forgetMcpState } from "@/lib/smartlead";
import { forgetServiceHealth } from "@/lib/service-health";

export const dynamic = "force-dynamic";

// Settings > Integrations: is the Smartlead sign-in connected (never returns the token).
export async function GET() {
  return NextResponse.json(await mcpStatus(), { headers: { "cache-control": "no-store" } });
}

export async function DELETE() {
  await disconnect();
  forgetMcpState();
  forgetServiceHealth();
  return NextResponse.json(await mcpStatus());
}
