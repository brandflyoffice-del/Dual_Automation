// "Check queued emails": runs the mailbox check (email-verify.ts) over the leads a Smartlead campaign has not emailed yet
// and pauses the ones that fail the chosen bounce level, so they never get an email. Pausing (not deleting) keeps them
// recoverable in Smartlead. One job per campaign at a time; progress is kept in app_settings for the dashboard to poll.
import { db } from "@/lib/db";
import { keepEmail, verifyEmails, type BounceLevel } from "@/lib/email-verify";
import { campaignLeads, dropCache, pauseCampaignLead } from "@/lib/smartlead";

export type QueueCheck = {
  campaignId: string;
  level: BounceLevel;
  /** true = only report what would be paused */
  dryRun: boolean;
  status: "running" | "done" | "failed";
  total: number;
  checked: number;
  paused: number;
  summary: Record<string, number>;
  message: string;
  startedAt: string;
  finishedAt: string | null;
};

const key = (campaignId: string) => `queue_check:${campaignId}`;
const running = new Set<string>();

export async function getQueueCheck(campaignId: string): Promise<QueueCheck | null> {
  const row = await db.appSetting.findUnique({ where: { key: key(campaignId) } }).catch(() => null);
  return (row?.value as QueueCheck | undefined) ?? null;
}

async function save(s: QueueCheck) {
  await db.appSetting.upsert({ where: { key: key(s.campaignId) }, create: { key: key(s.campaignId), value: s }, update: { value: s } });
}

/** Starts the job in the background; returns at once. */
export async function startQueueCheck(campaignId: string, level: BounceLevel, dryRun: boolean): Promise<QueueCheck> {
  if (running.has(campaignId)) {
    const cur = await getQueueCheck(campaignId);
    if (cur) return cur;
  }
  const state: QueueCheck = {
    campaignId, level, dryRun, status: "running", total: 0, checked: 0, paused: 0, summary: {},
    message: "Reading the queued leads from Smartlead…", startedAt: new Date().toISOString(), finishedAt: null,
  };
  await save(state);
  running.add(campaignId);
  void run(state).finally(() => running.delete(campaignId));
  return state;
}

async function run(state: QueueCheck) {
  try {
    const queued = (await campaignLeads(state.campaignId)).filter((l) => l.status === "STARTED");
    state.total = queued.length;
    state.message = queued.length ? `Checking ${queued.length} queued emails with their mail servers…` : "No queued leads in this campaign.";
    await save(state);
    // one run over the whole queue: domains are checked in parallel, so a slow (greylisting) server holds up only itself
    let lastSave = 0;
    const checks = await verifyEmails(
      queued.map((l) => l.email),
      {
        budgetMs: 3 * 3_600_000,
        onProgress: (done) => {
          state.checked = done;
          state.message = `Checked ${done} of ${state.total} emails…`;
          if (Date.now() - lastSave > 5000) {
            lastSave = Date.now();
            void save({ ...state });
          }
        },
      },
    );
    state.checked = queued.length;
    const byEmail = new Map(checks.map((c) => [c.email, c]));
    for (const l of queued) {
      const c = byEmail.get(l.email);
      if (!c) continue;
      state.summary[c.verdict] = (state.summary[c.verdict] ?? 0) + 1;
      if (!keepEmail(c, state.level)) {
        state.paused++;
        if (state.dryRun) continue;
        await pauseCampaignLead(state.campaignId, l.leadId);
        await db.lead.updateMany({ where: { email: l.email }, data: { emailStatus: c.verdict.toUpperCase() } }).catch(() => null);
      }
    }
    state.status = "done";
    state.message = state.dryRun
      ? `Check only: ${state.total - state.paused} of ${state.total} queued emails pass level ${state.level}; ${state.paused} would be paused. Nothing was changed.`
      : `Done: ${state.total - state.paused} of ${state.total} queued emails pass level ${state.level}; ${state.paused} paused in Smartlead (not deleted).`;
  } catch (e) {
    state.status = "failed";
    state.message = "Stopped: " + String((e as Error).message).slice(0, 200);
  }
  state.finishedAt = new Date().toISOString();
  dropCache("stats:");
  await save(state);
}
