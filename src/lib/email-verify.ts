// Free mailbox check before an email goes to Smartlead (server only: needs outbound port 25).
// MX lookup -> EHLO -> MAIL FROM -> RCPT TO:<person> (+ two random addresses for the catch-all test) -> QUIT. Nothing is sent.
// Measured on the first 100 campaign emails (22 bounced): "ok" 23 sent / 0 bounced; "invalid" 11 / 10 bounced;
// catch-all 25 / 3; blocked 26 / 4; no answer 14 / 4 (that test ran from a home IP, which many servers refuse).
import net from "node:net";
import { Resolver } from "node:dns/promises";
import { db } from "@/lib/db";
import { config } from "@/lib/config";
import { integrationValue } from "@/lib/integrations";

export type Verdict = "ok" | "invalid" | "catch_all" | "unknown" | "blocked" | "disposable";
export type EmailCheck = {
  email: string;
  verdict: Verdict;
  reason: string;
  /** info@, sales@ … (a shared inbox, not a person) */
  role: boolean;
  provider: string;
  source: "smtp" | "millionverifier" | "cache";
};

/** Bounce protection level chosen on the Launch form. */
export type BounceLevel = 1 | 2 | 3;
export const KEEP_BY_LEVEL: Record<BounceLevel, Verdict[]> = {
  3: ["ok"], // strict: only mailboxes the server confirmed
  2: ["ok", "catch_all"], // balanced: also domains that accept every address
  1: ["ok", "catch_all", "unknown", "blocked"], // loose: drop only the confirmed dead ones
};
export const keepEmail = (c: Pick<EmailCheck, "verdict">, level: BounceLevel) => KEEP_BY_LEVEL[level].includes(c.verdict);

const ROLE = new Set(
  "info,sales,contact,hello,hi,admin,administrator,support,help,office,team,marketing,enquiries,enquiry,inquiries,inquiry,mail,email,jobs,careers,hr,recruitment,billing,accounts,accounting,finance,noreply,no-reply,postmaster,webmaster,abuse,service,customerservice,orders,shop,store,booking,bookings,reception,general,press,media,partners,feedback,newsletter".split(","),
);
// Throwaway inbox providers (B2B lists rarely have them; a short list is enough).
const DISPOSABLE = new Set(
  "mailinator.com,guerrillamail.com,10minutemail.com,tempmail.com,temp-mail.org,yopmail.com,trashmail.com,getnada.com,sharklasers.com,dispostable.com,maildrop.cc,throwawaymail.com,fakeinbox.com,mintemail.com,emailondeck.com,moakt.com,mohmal.com,tempail.com,burnermail.io,spamgourmet.com".split(","),
);

const resolver = new Resolver({ timeout: 6000, tries: 2 });
resolver.setServers(["1.1.1.1", "8.8.8.8"]);

const SYNTAX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;

function providerOf(mx: string) {
  const h = mx.toLowerCase();
  if (/google|gmail|googlemail/.test(h)) return "google";
  if (/outlook|protection\.outlook|office365|hotmail/.test(h)) return "microsoft";
  if (/mimecast/.test(h)) return "mimecast";
  if (/pphosted|proofpoint/.test(h)) return "proofpoint";
  if (/barracuda/.test(h)) return "barracuda";
  if (/zoho/.test(h)) return "zoho";
  return h.split(".").slice(-2).join(".") || "other";
}

/** Mail servers of a domain, best first; [] = the domain receives no mail. null = DNS did not answer (unknown). */
async function mxHosts(domain: string): Promise<string[] | null> {
  try {
    const mx = (await resolver.resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange.replace(/\.$/, ""));
    return mx.filter((h) => h && h !== "."); // a null MX (".") means "no mail here"
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOTFOUND") return []; // the domain does not exist
    if (code === "ENODATA") {
      // no MX record: mail goes to the domain's own address (RFC 5321 implicit MX)
      const a = await resolver.resolve4(domain).catch(() => []);
      return a.length ? [domain] : [];
    }
    return null;
  }
}

type Reply = { code: number; text: string };
const USER_UNKNOWN =
  /5\.1\.[0-3]|5\.1\.10|5\.4\.1|no such (user|mailbox|recipient)|user (unknown|not found|doesn'?t exist)|unknown (user|recipient|mailbox)|recipient (not found|unknown|address rejected|rejected)|does not exist|doesn'?t exist|invalid (recipient|mailbox|address)|mailbox (not found|unavailable|does not exist|disabled|inactive)|address (rejected|not found|unknown)|not a valid|account (disabled|has been disabled|inactive|does not exist)|disableduser|nosuchuser|undeliverable address/i;
const BLOCKED = /5\.7\.\d|spamhaus|blocked|block list|blocklist|blacklist|listed|client host|reputation|banned|denied by policy|policy rejection|not allowed|rejected due to|rdns|reverse dns|ptr|helo|too many|rate limit|throttl|try again later/i;

function classify(r: Reply): "accepted" | "invalid" | "blocked" | "temp" | "other" {
  if (r.code === 250 || r.code === 251) return "accepted";
  if (r.code >= 400 && r.code < 500) return "temp"; // greylisting, mailbox full, Google 421 4.7.x / Microsoft 451 4.7.650 throttling
  // Google uses 5.2.1 both for a disabled account and for "receiving mail too fast"
  if (/5\.2\.1/.test(r.text)) return /rate|too fast|too many/i.test(r.text) ? "temp" : "invalid";
  // "Relay access denied" at RCPT: this mail server does not take mail for the domain at all, so the email would bounce
  if (/relay(ing)? (access )?(denied|not permitted)|not permitted to relay|unable to relay/i.test(r.text)) return "invalid";
  // Microsoft 365 "5.4.1 Recipient address rejected: Access denied" is its directory check (the user does not exist)
  if (/5\.4\.1/.test(r.text) && /access denied/i.test(r.text)) return "invalid";
  if (BLOCKED.test(r.text) && !/5\.1\.1|no such user|user unknown/i.test(r.text)) return "blocked";
  if (USER_UNKNOWN.test(r.text)) return "invalid";
  if (r.code === 552 || /full|quota/i.test(r.text)) return "temp"; // mailbox full: exists, may accept later
  return "other";
}

/** One SMTP session: checks several addresses of the same domain, plus two random ones for the catch-all test. */
function smtpSession(host: string, rcpts: string[], helo: string, from: string): Promise<{ replies: Map<string, Reply>; error?: string; greeting?: Reply }> {
  return new Promise((resolve) => {
    const replies = new Map<string, Reply>();
    const s = net.connect({ host, port: 25, family: 4 }); // IPv4: home/VPS IPv6 ranges are often on block lists
    s.setTimeout(25_000);
    let buf = "";
    let step = 0;
    let i = 0;
    let greeting: Reply | undefined;
    let finished = false;
    // Hard limit: Microsoft "tarpits" unknown IPs (sends its greeting a few bytes at a time), so the idle timeout alone
    // never fires and one session could hang for minutes.
    const deadline = setTimeout(() => {
      const partial = buf.replace(/\s+/g, " ").trim().slice(0, 80);
      finish(`${host} stalled for 40 s at step ${step}${partial ? ` (sent only "${partial}")` : ""}: the server is slowing down checks from our IP`);
    }, Number(process.env.VERIFY_SESSION_MS ?? 40_000));
    const finish = (error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      try { s.write("QUIT\r\n"); } catch { /* closed */ }
      s.destroy();
      resolve({ replies, error, greeting });
    };
    const send = (l: string) => s.write(l + "\r\n");
    s.on("data", (b) => {
      buf += String(b);
      const lines = buf.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] ?? "";
      if (!/^\d{3} /.test(last)) return; // multi-line reply not finished
      const reply = { code: Number(last.slice(0, 3)), text: lines.join(" ").slice(0, 300) };
      buf = "";
      if (step === 0) {
        greeting = reply;
        if (reply.code !== 220) return finish("greeting " + reply.text.slice(0, 120));
        step = 1;
        send(`EHLO ${helo}`);
      } else if (step === 1) {
        if (reply.code !== 250) { step = 1.5; send(`HELO ${helo}`); return; }
        step = 2;
        send(`MAIL FROM:<${from}>`);
      } else if (step === 1.5) {
        step = 2;
        send(`MAIL FROM:<${from}>`);
      } else if (step === 2) {
        if (reply.code >= 400) {
          if (from) { from = ""; step = 2; send("RSET"); step = 2.5; return; } // some servers reject our sender: try the null sender
          return finish("sender refused: " + reply.text.slice(0, 120));
        }
        step = 3;
        send(`RCPT TO:<${rcpts[i]}>`);
      } else if (step === 2.5) {
        step = 2;
        send("MAIL FROM:<>");
      } else if (step === 3) {
        replies.set(rcpts[i], reply);
        i++;
        if (i < rcpts.length && classify(reply) !== "blocked") send(`RCPT TO:<${rcpts[i]}>`);
        else finish();
      }
    });
    s.on("timeout", () => finish(`no answer from ${host} (step ${step})`));
    s.on("error", (e) => finish(`${(e as { code?: string }).code ?? "error"} ${host}`));
    s.on("close", () => finish(step === 0 ? `closed by ${host}` : undefined));
  });
}

const rand = (domain: string) => `zz${Math.random().toString(36).slice(2, 14)}q@${domain}`;
const FIRST = ["daniel", "laura", "martin", "sophie", "thomas", "julia", "peter", "anna"];
const LAST = ["whitcombe", "farrowell", "brenholt", "kessington", "aldermoor", "quillfield"];
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
/** A plausible but almost certainly unused firstname.lastname, for servers that only accept name-shaped addresses. */
const fakePerson = (domain: string) => `${pick(FIRST)}.${pick(LAST)}${Math.floor(10 + Math.random() * 89)}@${domain}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Politeness, so the server IP does not get listed for probing: a gap between new connections, at most 3 sessions at a
// time per big provider (Google, Microsoft, gateways) and 1 per other mail server, and a provider that answers 5.7.x is
// left alone for 6 hours. (One session at a time for all of Microsoft made a 200-lead check take over an hour.)
// The hosting company (Hostinger VPS) lets the server open only about 5 port-25 connections a minute and silently
// swallows the rest (measured 2026-12-01: 5 answered, the next ones hung), so new connections are spaced 12.5 s apart.
let nextSlot = 0;
async function pace() {
  const gap = Number(process.env.VERIFY_GAP_MS ?? 12_500);
  const at = Math.max(Date.now(), nextSlot);
  nextSlot = at + gap;
  if (at > Date.now()) await sleep(at - Date.now());
}
const slots = new Map<string, { busy: number; waiting: (() => void)[] }>();
class LateError extends Error {}
/** Runs fn when a session slot for k is free; throws LateError if the slot is not free before the deadline. */
async function withLock<T>(k: string, fn: () => Promise<T>, deadline = Infinity): Promise<T> {
  const cap = BIG.has(k) ? Number(process.env.VERIFY_PROVIDER_SESSIONS ?? 3) : 1;
  const s = slots.get(k) ?? { busy: 0, waiting: [] };
  slots.set(k, s);
  if (s.busy >= cap) {
    let wake!: () => void;
    const turn = new Promise<void>((r) => (wake = r));
    s.waiting.push(wake);
    const left = deadline - Date.now() - 45_000;
    const late = Number.isFinite(left) ? new Promise<"late">((r) => setTimeout(() => r("late"), Math.max(0, left))) : null;
    if ((await (late ? Promise.race([turn, late]) : turn)) === "late") {
      const i = s.waiting.indexOf(wake);
      if (i >= 0) s.waiting.splice(i, 1);
      else s.waiting.shift()?.(); // our turn came at the same moment: pass it on
      throw new LateError();
    }
  }
  s.busy++;
  try {
    return await fn();
  } finally {
    s.busy--;
    s.waiting.shift()?.();
  }
}
const blockedUntil = new Map<string, number>();
const blockedProviders = { has: (p: string) => (blockedUntil.get(p) ?? 0) > Date.now(), add: (p: string) => blockedUntil.set(p, Date.now() + 6 * 3_600_000) };
const BIG = new Set(["google", "microsoft", "mimecast", "proofpoint", "barracuda", "zoho"]);

let identity: Promise<{ helo: string; from: string }> | null = null;
/**
 * EHLO name = the server's own reverse-DNS name when it points back to the same IP (mail servers trust a forward-confirmed
 * name; Gmail and Proofpoint refuse a bare or mismatched one). MAIL FROM = an address on the dashboard's domain.
 * VERIFY_HELO / VERIFY_FROM override both.
 */
function smtpIdentity() {
  identity ??= (async () => {
    const host = (() => {
      try { return new URL(config.appUrl).hostname; } catch { return ""; }
    })();
    const real = host && host !== "localhost" && host.includes(".");
    let helo = process.env.VERIFY_HELO || "";
    if (!helo && real) {
      const none: string[] = [];
      const ip = (await resolver.resolve4(host).catch(() => none))[0];
      const ptr = ip ? (await resolver.reverse(ip).catch(() => none))[0] : undefined;
      if (ip && ptr && (await resolver.resolve4(ptr).catch(() => none)).includes(ip)) helo = ptr;
    }
    helo ||= real ? host : "mail-check.local";
    const from = process.env.VERIFY_FROM ?? (real ? `verify@${host.split(".").slice(-2).join(".")}` : "");
    return { helo, from };
  })();
  return identity;
}

/** Checks all addresses of one domain (one or two SMTP sessions, retry once on "try later"). */
async function checkDomain(domain: string, emails: string[], deadline: number): Promise<EmailCheck[]> {
  const out = (email: string, verdict: Verdict, reason: string, provider = ""): EmailCheck => ({
    email, verdict, reason, provider, role: ROLE.has(email.split("@")[0]), source: "smtp",
  });
  if (DISPOSABLE.has(domain)) return emails.map((e) => out(e, "disposable", "throwaway inbox provider"));
  const hosts = await mxHosts(domain);
  if (hosts === null) return emails.map((e) => out(e, "unknown", "DNS did not answer"));
  if (!hosts.length) return emails.map((e) => out(e, "invalid", "the domain receives no email (no mail server)"));
  const provider = providerOf(hosts[0]);
  const { helo, from } = await smtpIdentity();
  const probes = [rand(domain), fakePerson(domain)];
  if (blockedProviders.has(provider)) return emails.map((e) => out(e, "blocked", `${provider} refused our checks earlier in this run`, provider));

  let last: { replies: Map<string, Reply>; error?: string } = { replies: new Map() };
  let answered = hosts[0];
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const host of hosts.slice(0, 3)) {
      // persons first, then the random probes (a server that blocks after N recipients still answers for the people)
      last = await withLock(BIG.has(provider) ? provider : host, async () => {
        await pace();
        return smtpSession(host, [...emails, ...probes], helo, from);
      }, deadline);
      answered = host;
      if (last.replies.size) break; // this server answered; others would say the same
    }
    const refused = [...last.replies.values()].some((r) => classify(r) === "blocked") || /stalled/.test(last.error ?? "");
    if (refused && BIG.has(provider)) blockedProviders.add(provider);
    const temp = [...last.replies.values()].some((r) => classify(r) === "temp");
    if (!temp || attempt === 1) break;
    // greylisting (Postgrey waits 300 s): retry once, same IP and sender, only if the run's time budget allows it
    const wait = Math.min(Number(process.env.VERIFY_GREYLIST_WAIT_MS ?? 360_000), deadline - Date.now() - 60_000);
    if (wait < 30_000) break;
    await sleep(wait);
  }

  // only clear answers count for the catch-all test ("try later" on a random address proves nothing)
  const decisive = (m: Map<string, Reply>) => (probes.map((p) => m.get(p)).filter(Boolean) as Reply[]).filter((r) => ["accepted", "invalid"].includes(classify(r)));
  let probeReplies = decisive(last.replies);
  const someoneAccepted = emails.some((e) => { const r = last.replies.get(e); return !!r && classify(r) === "accepted"; });
  let probeNote = probes.map((p) => last.replies.get(p)).filter(Boolean).map((r) => (r as Reply).text.slice(0, 60)).join(" / ") || last.error || "no reply";
  if (!probeReplies.length && someoneAccepted && !blockedProviders.has(provider)) {
    // Some servers (Microsoft) stop answering after the first recipient of a session: ask the catch-all question alone
    const again = await withLock(BIG.has(provider) ? provider : answered, async () => {
      await pace();
      return smtpSession(answered, probes, helo, from);
    }, deadline).catch(() => ({ replies: new Map<string, Reply>(), error: "no slot in time" }));
    probeReplies = decisive(again.replies);
    probeNote = [...again.replies.values()].map((r) => r.text.slice(0, 60)).join(" / ") || again.error || probeNote;
    for (const p of probes) if (again.replies.has(p)) last.replies.set(p, again.replies.get(p)!);
  }
  const catchAll = probeReplies.length > 0 && probeReplies.every((r) => classify(r) === "accepted");
  return emails.map((email) => {
    const r = last.replies.get(email);
    if (!r) return out(email, last.error && /refused|block|policy/i.test(last.error) ? "blocked" : "unknown", last.error ?? "no answer", provider);
    const c = classify(r);
    if (c === "invalid") return out(email, "invalid", r.text.slice(0, 160), provider);
    if (c === "blocked") return out(email, "blocked", r.text.slice(0, 160), provider);
    if (c === "temp" || c === "other") return out(email, "unknown", r.text.slice(0, 160), provider);
    if (catchAll) return out(email, "catch_all", "the domain accepts any address, so this person cannot be confirmed", provider);
    if (!probeReplies.length) return out(email, "unknown", `accepted, but the catch-all test got no clear answer (${probeNote.slice(0, 120)})`, provider);
    return out(email, "ok", "the mail server confirmed this mailbox", provider);
  });
}

/** Paid second opinion for the uncertain ones (only when a MillionVerifier key is set in Settings > Integrations). */
async function millionVerifier(list: EmailCheck[]): Promise<EmailCheck[]> {
  const key = await integrationValue("MILLIONVERIFIER_API_KEY").catch(() => "");
  if (!key) return list;
  const out: EmailCheck[] = [];
  // 10 at a time: it is an HTTPS API (no port 25), so it covers a whole launch in a minute or two
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(10, list.length) }, async () => { while (next < list.length) await one(list[next++]); }));
  return out;
  async function one(c: EmailCheck) {
    try {
      const r = await fetch(`https://api.millionverifier.com/api/v3/?api=${encodeURIComponent(key)}&email=${encodeURIComponent(c.email)}&timeout=20`, {
        signal: AbortSignal.timeout(30_000),
      });
      const j = (await r.json()) as { result?: string; subresult?: string; error?: string };
      const res = String(j.result ?? "").toLowerCase();
      if (res === "ok") out.push({ ...c, verdict: "ok", reason: "MillionVerifier: ok", source: "millionverifier" });
      else if (res === "invalid") out.push({ ...c, verdict: "invalid", reason: `MillionVerifier: invalid (${j.subresult ?? ""})`, source: "millionverifier" });
      else if (res === "disposable") out.push({ ...c, verdict: "disposable", reason: "MillionVerifier: disposable", source: "millionverifier" });
      else if (res === "catch_all") out.push({ ...c, verdict: "catch_all", reason: "MillionVerifier: catch-all", source: "millionverifier" });
      else out.push(c); // unknown / error: keep our own answer
    } catch {
      out.push(c);
    }
  }
}

/** n quick port-25 connections in a row (gap ms apart): shows whether the host throttles outbound mail connections. */
export async function connectionBurst(n: number, gapMs: number) {
  const host = (await mxHosts("gmail.com").catch(() => null))?.[0] ?? "gmail-smtp-in.l.google.com";
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = Date.now();
    const r = await new Promise<string>((resolve) => {
      const s = net.connect({ host, port: 25, family: 4 });
      s.setTimeout(12_000);
      s.once("data", (b) => { resolve(String(b).slice(0, 3)); s.end("QUIT\r\n"); s.destroy(); });
      s.once("timeout", () => { resolve("hang"); s.destroy(); });
      s.once("error", (e) => resolve("err " + ((e as { code?: string }).code ?? "")));
    });
    out.push(`${i + 1}:${r}(${Date.now() - t}ms)`);
    if (gapMs) await sleep(gapMs);
  }
  return out;
}

/** Can this server check mailboxes? DNS (MX of gmail.com) and an outbound port-25 connection to Google's mail server. */
export async function checkerHealth() {
  const t0 = Date.now();
  const mx = await mxHosts("gmail.com").catch(() => null);
  const dnsMs = Date.now() - t0;
  const host = mx?.[0] ?? "gmail-smtp-in.l.google.com";
  const t1 = Date.now();
  const banner = await new Promise<string>((resolve) => {
    const s = net.connect({ host, port: 25, family: 4 });
    s.setTimeout(10_000);
    s.once("data", (b) => { resolve(String(b).slice(0, 80).trim()); s.destroy(); });
    s.once("timeout", () => { resolve("TIMEOUT (outbound port 25 looks blocked)"); s.destroy(); });
    s.once("error", (e) => resolve("ERROR " + ((e as { code?: string }).code ?? String(e))));
  });
  const { helo, from } = await smtpIdentity();
  return { dns: mx ? `ok (${mx.length} MX, ${dnsMs} ms)` : "FAILED (DNS servers 1.1.1.1 / 8.8.8.8 not reachable)", port25: banner, port25Ms: Date.now() - t1, helo, from };
}

// only definite answers are reused; "unknown" / "blocked" are usually our side (throttling) and are asked again
const FRESH_DAYS: Record<Verdict, number> = { ok: 21, invalid: 60, disposable: 365, catch_all: 21, unknown: 0, blocked: 0 };

const NOT_IN_TIME = "not checked in time (the check has a time limit); it is checked again next time";

function saveChecks(list: EmailCheck[]) {
  return Promise.all(
    list
      .filter((c) => c.reason !== NOT_IN_TIME)
      .map((c) =>
        db.emailCheck
          .upsert({
            where: { email: c.email },
            create: { email: c.email, domain: c.email.split("@")[1], verdict: c.verdict, reason: c.reason, role: c.role, provider: c.provider, source: c.source },
            update: { verdict: c.verdict, reason: c.reason, role: c.role, provider: c.provider, source: c.source, checkedAt: new Date() },
          })
          .catch(() => null),
      ),
  );
}

/**
 * Verdict for every address (cached in email_checks: a confirmed result is reused for weeks, an uncertain one for a day).
 * Domains are checked in parallel (default 8), all addresses of one domain in one SMTP session. budgetMs bounds the whole
 * run (a launch must answer n8n in time): addresses not reached by then come back "unknown" and are not saved.
 */
export async function verifyEmails(
  input: string[],
  opts: { concurrency?: number; useCache?: boolean; budgetMs?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<EmailCheck[]> {
  const deadline = Date.now() + (opts.budgetMs ?? 8 * 60_000);
  const emails = [...new Set(input.map((e) => String(e).trim().toLowerCase()).filter(Boolean))].slice(0, 1000);
  const results = new Map<string, EmailCheck>();
  for (const e of emails) if (!SYNTAX.test(e)) results.set(e, { email: e, verdict: "invalid", reason: "not a valid email address", role: false, provider: "", source: "smtp" });

  if (opts.useCache !== false) {
    const rows = await db.emailCheck.findMany({ where: { email: { in: emails.filter((e) => !results.has(e)) } } }).catch(() => []);
    for (const r of rows) {
      const v = r.verdict as Verdict;
      if (Date.now() - r.checkedAt.getTime() < (FRESH_DAYS[v] ?? 1) * 86_400_000) {
        results.set(r.email, { email: r.email, verdict: v, reason: r.reason, role: r.role, provider: r.provider, source: "cache" });
      }
    }
  }

  const byDomain = new Map<string, string[]>();
  for (const e of emails) if (!results.has(e)) byDomain.set(e.split("@")[1], [...(byDomain.get(e.split("@")[1]) ?? []), e]);
  const domains = [...byDomain.entries()];
  let next = 0;
  const fresh: EmailCheck[] = [];
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency ?? 8, domains.length) }, async () => {
      while (next < domains.length) {
        const [domain, list] = domains[next++];
        if (Date.now() > deadline - 45_000) {
          fresh.push(...list.map((email): EmailCheck => ({ email, verdict: "unknown", reason: NOT_IN_TIME, role: ROLE.has(email.split("@")[0]), provider: "", source: "smtp" })));
        } else {
          // at most 15 people per session (servers cut long sessions); the probes ride along in each one
          for (let k = 0; k < list.length; k += 15) {
            const part = list.slice(k, k + 15);
            const got = await checkDomain(domain, part, deadline).catch((e) => {
              if (!(e instanceof LateError)) throw e;
              return part.map((email): EmailCheck => ({ email, verdict: "unknown", reason: NOT_IN_TIME, role: ROLE.has(email.split("@")[0]), provider: "", source: "smtp" }));
            });
            fresh.push(...got);
            await saveChecks(got); // saved as it goes, so a long run that is cut off keeps what it learned
          }
        }
        opts.onProgress?.(results.size + fresh.length, emails.length);
      }
    }),
  );

  // with a MillionVerifier key, everything our own check could not settle (including the ones it had no time for) goes there
  const unsure = fresh.filter((c) => c.verdict === "unknown" || c.verdict === "blocked" || c.verdict === "catch_all");
  const second = await millionVerifier(unsure);
  const changed = second.filter((c) => c.source === "millionverifier");
  const merged = new Map(fresh.map((c) => [c.email, c]));
  for (const c of second) merged.set(c.email, c);
  for (const c of merged.values()) results.set(c.email, c);
  await saveChecks(changed);
  return emails.map((e) => results.get(e)!).filter(Boolean);
}
