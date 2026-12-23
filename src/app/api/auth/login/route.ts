import { NextResponse } from "next/server";
import { z } from "zod";
import { authConfigured, checkCredentials, createSession, SESSION_COOKIE, SESSION_HOURS } from "@/lib/auth";
import { brakeMessage, brakeMinutes, clearFails, noteFail } from "@/lib/login-brake";

export const dynamic = "force-dynamic";

const schema = z.object({ user: z.string().trim().min(1).max(120), password: z.string().min(1).max(200), remember: z.boolean().optional() });

export async function POST(req: Request) {
  if (!authConfigured()) return NextResponse.json({ error: "Login is not configured on this server." }, { status: 503 });
  const wait = brakeMinutes(req);
  if (wait) return NextResponse.json({ error: brakeMessage(wait) }, { status: 429 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || !(await checkCredentials(parsed.data.user, parsed.data.password))) {
    noteFail(req);
    return NextResponse.json({ error: "Wrong username or password." }, { status: 401 });
  }
  clearFails(req);
  const hours = parsed.data.remember ? SESSION_HOURS.long : SESSION_HOURS.short;
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, await createSession(parsed.data.user.toLowerCase(), hours), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: hours * 3600,
  });
  return res;
}
