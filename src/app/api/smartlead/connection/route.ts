import { NextResponse } from "next/server";
import { disconnect, mcpStatus } from "@/lib/smartlead-mcp";
import { forgetMcpState } from "@/lib/smartlead";

export const dynamic = "force-dynamic";

// Settings > Integrations: is the Smartlead sign-in connected (never returns the token).
export async function GET() {
  return NextResponse.json(await mcpStatus(), { headers: { "cache-control": "no-store" } });
}

export async function DELETE() {
  await disconnect();
  forgetMcpState();
  return NextResponse.json(await mcpStatus());
}
