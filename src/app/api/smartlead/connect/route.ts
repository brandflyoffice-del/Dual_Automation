import { NextResponse } from "next/server";
import { beginAuth, PENDING_COOKIE, publicOrigin, sealPending } from "@/lib/smartlead-mcp";

export const dynamic = "force-dynamic";

// Settings > Integrations > Connect Smartlead: sends the browser to Smartlead's consent page.
export async function GET(req: Request) {
  const origin = publicOrigin(req);
  try {
    const { url, pending } = await beginAuth(`${origin}/api/smartlead/callback`);
    const res = NextResponse.redirect(url);
    res.cookies.set(PENDING_COOKIE, sealPending(pending), { httpOnly: true, sameSite: "lax", secure: origin.startsWith("https:"), path: "/api/smartlead/callback", maxAge: 20 * 60 });
    return res;
  } catch (e) {
    return NextResponse.redirect(`${origin}/settings?tab=integrations&smartlead=error&reason=${encodeURIComponent((e as Error).message.slice(0, 200))}`);
  }
}
