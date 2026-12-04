// Server-only: WhatsApp alerts through WhatsApp Web (Baileys, no browser). Someone scans a QR code once in
// Settings > WhatsApp alerts with the phone whose WhatsApp should send the alerts; the login (Baileys creds + signal keys)
// is kept in the whatsapp_auth table, so a restart or redeploy reconnects without a new scan. Unofficial client: use a
// spare number, and only for the team's own alerts (a few messages a day), never for prospects.
import makeWASocket, { BufferJSON, Browsers, DisconnectReason, fetchLatestBaileysVersion, initAuthCreds, proto, type WAVersion, type AuthenticationCreds, type SignalDataTypeMap, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { WA_NUMBER_RE } from "@/lib/settings-shared";

export type WaStatus = "off" | "connecting" | "qr" | "open";
export type WaInfo = { status: WaStatus; qr: string | null; phone: string | null; error: string | null; paired: boolean };

type State = { sock: WASocket | null; status: WaStatus; qr: string | null; phone: string | null; error: string | null; starting: Promise<void> | null; stopping: boolean };
// one connection per server process (survives hot reloads in dev)
const g = globalThis as unknown as { __wa?: State };
const st: State = (g.__wa ??= { sock: null, status: "off", qr: null, phone: null, error: null, starting: null, stopping: false });

const read = async (id: string) => {
  const row = await db.waAuth.findUnique({ where: { id } });
  return row ? JSON.parse(row.data, BufferJSON.reviver) : null;
};
const write = (id: string, value: unknown) => {
  const data = JSON.stringify(value, BufferJSON.replacer);
  return db.waAuth.upsert({ where: { id }, create: { id, data }, update: { data } });
};

/** Baileys auth state in Postgres (same shape as its useMultiFileAuthState, one row per file). */
async function dbAuthState() {
  const creds: AuthenticationCreds = (await read("creds")) ?? initAuthCreds();
  return {
    creds,
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const out: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              let v = await read(`${type}-${id}`);
              if (type === "app-state-sync-key" && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
              out[id] = v;
            }),
          );
          return out;
        },
        set: async (data: Record<string, Record<string, unknown>>) => {
          for (const cat of Object.keys(data)) {
            for (const id of Object.keys(data[cat])) {
              const v = data[cat][id];
              if (v) await write(`${cat}-${id}`, v);
              else await db.waAuth.deleteMany({ where: { id: `${cat}-${id}` } });
            }
          }
        },
      },
    },
  };
}

// WhatsApp refuses an outdated web-client version (connection closes with 405), so ask for the current one; the
// library's built-in version is the fallback when that lookup fails.
let version: WAVersion | undefined;
async function waVersion() {
  if (!version) version = await fetchLatestBaileysVersion().then((v) => v.version).catch(() => undefined);
  return version;
}

const paired = async () => !!(await db.waAuth.findUnique({ where: { id: "creds" }, select: { data: true } }).then((r) => r && JSON.parse(r.data).me).catch(() => false));

/** Opens the WhatsApp Web connection (shows a QR code when not paired yet). Safe to call repeatedly. */
export function startWhatsApp(): Promise<void> {
  if (st.sock && (st.status === "open" || st.status === "qr" || st.status === "connecting")) return Promise.resolve();
  if (st.starting) return st.starting;
  st.starting = (async () => {
    st.stopping = false;
    st.status = "connecting";
    st.error = null;
    const { creds, state } = await dbAuthState();
    const sock = makeWASocket({
      auth: state,
      version: await waVersion(),
      browser: Browsers.ubuntu("Outreach alerts"),
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    st.sock = sock;
    sock.ev.on("creds.update", () => void write("creds", creds).catch(() => {}));
    sock.ev.on("connection.update", async (u) => {
      if (st.sock !== sock) return;
      if (u.qr) {
        st.status = "qr";
        st.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 264 }).catch(() => null);
      }
      if (u.connection === "open") {
        st.status = "open";
        st.qr = null;
        st.error = null;
        st.phone = (sock.user?.id ?? "").split(/[:@]/)[0] || null;
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        st.sock = null;
        st.qr = null;
        st.status = "off";
        if (code === DisconnectReason.loggedOut) {
          // logged out on the phone (or here): forget the login, the next Connect shows a fresh QR code
          await db.waAuth.deleteMany({}).catch(() => {});
          st.phone = null;
          st.error = st.stopping ? null : "WhatsApp logged this dashboard out. Click Connect and scan the new QR code.";
          return;
        }
        if (st.stopping) return;
        // restart after pairing (515), network blips etc.: reconnect when we were paired; an expired QR waits for a click
        if (code === DisconnectReason.restartRequired || (await paired())) setTimeout(() => void startWhatsApp().catch(() => {}), 2000);
        else st.error = "The QR code expired. Click Connect to get a new one.";
      }
    });
  })().finally(() => {
    st.starting = null;
  });
  return st.starting;
}

/** Status for Settings; reconnects in the background after a restart when a login is stored. */
export async function whatsappInfo(): Promise<WaInfo> {
  const isPaired = await paired();
  if (isPaired && !st.sock && !st.starting && !st.stopping) void startWhatsApp().catch(() => {});
  return { status: st.status, qr: st.qr, phone: st.phone, error: st.error, paired: isPaired };
}

/** Logs out on WhatsApp's side and forgets the login. */
export async function logoutWhatsApp() {
  st.stopping = true;
  try {
    await st.sock?.logout();
  } catch {
    st.sock?.end(undefined);
  }
  st.sock = null;
  st.status = "off";
  st.qr = null;
  st.phone = null;
  await db.waAuth.deleteMany({});
}

async function openSocket(waitMs = 25_000): Promise<WASocket> {
  if (st.status !== "open" && !(await paired())) throw new Error("WhatsApp is not connected. Open Settings > WhatsApp alerts and scan the QR code.");
  await startWhatsApp();
  const until = Date.now() + waitMs;
  while (st.status !== "open" && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  if (st.status !== "open" || !st.sock) throw new Error("WhatsApp did not connect in time. Check the phone has internet, then try again.");
  return st.sock;
}

/** Sends one text to each number (digits with country code). Returns the numbers that failed, with the reason. */
export async function sendWhatsApp(numbers: string[], text: string): Promise<{ sent: number; failed: { number: string; error: string }[] }> {
  const list = [...new Set(numbers.filter((n) => WA_NUMBER_RE.test(n)))];
  if (!list.length) return { sent: 0, failed: [] };
  const sock = await openSocket();
  let sent = 0;
  const failed: { number: string; error: string }[] = [];
  for (const n of list) {
    try {
      const [hit] = (await sock.onWhatsApp(n)) ?? [];
      if (!hit?.exists) throw new Error("this number is not on WhatsApp");
      await sock.sendMessage(hit.jid, { text });
      sent += 1;
    } catch (e) {
      failed.push({ number: n, error: (e as Error).message.slice(0, 120) });
    }
  }
  return { sent, failed };
}

/** Tells the numbers in Settings > WhatsApp alerts that a Launch ended. Never throws (a missing alert must not break n8n). */
export async function notifyLaunchEnded(runId: string) {
  try {
    const { value } = await getSetting("whatsapp_alerts");
    if (!value.numbers?.length) return;
    const run = await db.launchRun.findUnique({ where: { id: runId } });
    if (!run) return;
    const brand = (await getSetting("brand")).value.name || "Outreach";
    const title = run.name ? `"${run.name}"` : "your launch";
    const text =
      run.status === "failed"
        ? `❌ ${brand}: ${title} failed.\n${run.message || "Open the dashboard to see why."}`
        : run.qualified > 0
          ? `✅ ${brand}: ${title} is finished.\n${run.qualified} new ${run.qualified === 1 ? "lead was" : "leads were"} added to Smartlead (found ${run.found}, passed the email check ${run.passed}).\nThe emails are ready in the dashboard; nothing is sent until the campaign runs.`
          : `⚠️ ${brand}: ${title} ended without new leads.\n${run.message || "Try wider filters."}`;
    await sendWhatsApp(value.numbers, text);
  } catch (e) {
    console.error("[whatsapp] launch alert not sent:", (e as Error).message);
  }
}
