/**
 * Email through Cloudflare Email Sending (the `send_email` binding named EMAIL). EMAIL_FROM is the
 * sender, either "alerts@example.com" or "Pylon <alerts@example.com>", on a domain onboarded to
 * Email Sending in the same Cloudflare account.
 */

export interface EmailEnv {
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
}

export interface OutgoingEmail {
  to: string | string[];
  subject: string;
  text: string;
  /** shown as the sender's name instead of the one in EMAIL_FROM */
  fromName?: string;
  headers?: Record<string, string>;
}

export function emailConfigured(env: EmailEnv): boolean {
  return !!env.EMAIL && !!parseSender(env.EMAIL_FROM);
}

function parseSender(raw: string | undefined): { email: string; name: string } | null {
  const v = raw?.trim();
  if (!v) return null;
  const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(v);
  if (m) return { email: m[2]!, name: m[1]!.replace(/^"|"$/g, "").trim() || "Pylon" };
  return /^[^<>\s]+@[^<>\s]+$/.test(v) ? { email: v, name: "Pylon" } : null;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Plain text as minimal HTML: escaped, line breaks kept, bare links clickable. */
function textToHtml(text: string): string {
  const body = escapeHtml(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}">${u}</a>`).replace(/\n/g, "<br>");
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:14px;line-height:1.5;color:#111">${body}</body></html>`;
}

/** Send one email. Throws (with the Email Service error code in the message) when it is not sent. */
export async function sendEmail(env: EmailEnv, msg: OutgoingEmail): Promise<string> {
  const sender = parseSender(env.EMAIL_FROM);
  if (!env.EMAIL || !sender) throw new Error("Email is not set up on this instance (send_email binding EMAIL and EMAIL_FROM)");
  try {
    const res = await env.EMAIL.send({
      from: { email: sender.email, name: msg.fromName ?? sender.name },
      to: msg.to,
      subject: msg.subject.slice(0, 250),
      text: msg.text,
      html: textToHtml(msg.text),
      headers: msg.headers,
    });
    return res.messageId;
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : null;
    throw new Error(`Email not sent${code ? ` (${code})` : ""}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
