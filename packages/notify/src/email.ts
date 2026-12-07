import { parseMailbox } from "@dopusk/config";
import { translate } from "@dopusk/i18n";
import { z } from "zod";
import type { RenderedNotification } from "./render";

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

// A stored address with a display name is not a deliverable one: the name comes from the person row.
export function plainAddress(email: string | null | undefined): string | undefined {
  const mailbox = email ? parseMailbox(email) : undefined;
  return mailbox !== undefined && mailbox.name === undefined ? mailbox.address : undefined;
}

// An email row carries its mailbox next to the event fields: the address and everyone who
// shares it, so the one email still goes out while any of them may see its subject.
const mailboxPayloadSchema = z.object({
  mailbox: z.object({
    address: z.string().min(1),
    personIds: z.array(z.string().min(1)).min(1),
  }),
});

export type EmailMailbox = z.infer<typeof mailboxPayloadSchema>["mailbox"];

export function mailboxOf(payload: unknown): EmailMailbox {
  return mailboxPayloadSchema.parse(payload).mailbox;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export function renderEmail(notification: RenderedNotification): RenderedEmail {
  const { locale, title, body, linkLabel, link } = notification;
  const footer = translate(locale, "notify.email.footer");
  const subject = title.replace(/[\r\n]+/g, " ").trim();

  const text = `${title}\n\n${body}\n\n${linkLabel}: ${link}\n\n--\n${footer}\n`;

  const html =
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">` +
    `<title>${escapeHtml(title)}</title></head>` +
    `<body><p><strong>${escapeHtml(title)}</strong></p><p>${escapeHtml(body)}</p>` +
    `<p><a href="${escapeHtml(link)}">${escapeHtml(linkLabel)}</a></p>` +
    `<hr><p><small>${escapeHtml(footer)}</small></p></body></html>`;

  return { subject, text, html };
}
