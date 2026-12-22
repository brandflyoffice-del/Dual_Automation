import { NextResponse, type NextRequest } from "next/server";
import { finishAuth, openPending, PENDING_COOKIE, publicOrigin } from "@/lib/smartlead-mcp";
import { dropCache, forgetMcpState } from "@/lib/smartlead";
import { forgetServiceHealth } from "@/lib/service-health";

export const dynamic = "force-dynamic";

// Smartlead sends the browser back here after the person approves (or refuses) the connection.
export async function GET(req: NextRequest) {
  const origin = publicOrigin(req);
  const back = (q: string) => {
    const res = NextResponse.redirect(`${origin}/settings?tab=integrations&${q}`);
    res.cookies.set(PENDING_COOKIE, "", { path: "/api/smartlead/callback", maxAge: 0 });
    return res;
  };
  const p = req.nextUrl.searchParams;
  const pending = openPending(req.cookies.get(PENDING_COOKIE)?.value);
  if (!pending || p.get("state") !== pending.state) return back(`smartlead=error&reason=${encodeURIComponent("The sign-in took too long or was opened in another browser. Press Connect Smartlead again.")}`);
  const code = p.get("code");
  if (!code) return back(`smartlead=error&reason=${encodeURIComponent(p.get("error_description") || p.get("error") || "Smartlead did not approve the connection")}`);
  try {
    await finishAuth(pending, code);
    dropCache("");
    forgetMcpState();
    forgetServiceHealth();
    return back("smartlead=connected");
  } catch (e) {
    return back(`smartlead=error&reason=${encodeURIComponent((e as Error).message.slice(0, 200))}`);
  }
}
