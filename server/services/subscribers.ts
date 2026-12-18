import { and, eq } from "drizzle-orm";
import type { Database } from "../db";
import { subscribers } from "../db/schema";
import { emailConfigured, sendEmail, type EmailEnv } from "../notify/email";

export interface SubscriberEvent {
  pageName: string;
  title: string;
  status: string;
  impact: string;
  body: string;
  url: string;
  unsubscribeBase: string;
}

/** Fan out an incident notification to confirmed subscribers (email via Resend, webhooks via POST). */
export async function notifySubscribers(db: Database, env: Env, pageId: string, ev: SubscriberEvent): Promise<void> {
  const rows = await db.select().from(subscribers).where(and(eq(subscribers.pageId, pageId), eq(subscribers.confirmed, true))).all();
  if (!rows.length) return;
  const emails = rows.filter((r) => r.kind === "email");
  const hooks = rows.filter((r) => r.kind === "webhook" || r.kind === "discord");
  const tasks: Promise<unknown>[] = [];
  if (emails.length && emailConfigured(env as unknown as EmailEnv)) {
    // one email each so every subscriber gets their own unsubscribe link
    tasks.push(eachLimited(emails, 6, async (r) => {
      const unsubscribe = `${ev.unsubscribeBase}/${r.token}`;
      try {
        await sendEmail(env as unknown as EmailEnv, {
          to: r.target,
          fromName: ev.pageName,
          subject: `[${ev.pageName}] ${ev.title} — ${ev.status}`,
          text: `${ev.title}\nStatus: ${ev.status} · Impact: ${ev.impact}\n\n${ev.body}\n\n${ev.url}\n\nUnsubscribe: ${unsubscribe}`,
          headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        });
      } catch (e) {
        console.error(`[subscribers ${pageId}] email to subscriber ${r.id} failed`, e);
      }
    }));
  }
  for (const h of hooks) {
    const payload = h.kind === "discord"
      ? { username: ev.pageName, embeds: [{ title: ev.title, description: ev.body.slice(0, 2000), url: ev.url, color: ev.status === "resolved" ? 0x22c55e : 0xef4444, fields: [{ name: "Status", value: ev.status, inline: true }, { name: "Impact", value: ev.impact, inline: true }] }] }
      : { event: "incident", ...ev };
    tasks.push(fetch(h.target, { method: "POST", headers: { "content-type": "application/json", "user-agent": "Pylon-Subscribers/1.0" }, body: JSON.stringify(payload) })
      .then((res) => { if (!res.ok) console.error(`[subscribers ${pageId}] webhook ${h.id} responded HTTP ${res.status}`); })
      .catch((e) => console.error(`[subscribers ${pageId}] webhook ${h.id} failed`, e)));
  }
  await Promise.allSettled(tasks);
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}
