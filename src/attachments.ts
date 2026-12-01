// Files sent with a message. Images go to Claude as images and PDFs as documents; a text file goes in inline;
// anything else is saved in a temporary folder and Claude is told where. Nothing is kept beyond that folder,
// which the system clears.
import type { Attachment } from "@harness/protocol";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ContentBlock = Record<string, unknown> & { type: string };

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Inline text files up to this many characters; longer ones are saved like other files. */
const INLINE_TEXT_LIMIT = 200_000;

/** The file as UTF-8 text, if it is text. */
function asText(a: Attachment): string | undefined {
  const bytes = Buffer.from(a.data, "base64");
  if (bytes.includes(0)) return undefined;
  const text = bytes.toString("utf8");
  if (text.includes("�") || text.length > INLINE_TEXT_LIMIT) return undefined;
  return text;
}

/**
 * The blocks to send Claude (`sent`), and the ones to record in the transcript (`shown`: images as sent, other
 * files by name, so the log doesn't carry their contents twice).
 */
export function attachmentBlocks(sessionId: string, attachments: Attachment[]): { sent: ContentBlock[]; shown: ContentBlock[] } {
  const sent: ContentBlock[] = [];
  const shown: ContentBlock[] = [];
  for (const a of attachments) {
    const name = a.name.replace(/[/\\]/g, "_");
    if (IMAGE_TYPES.has(a.mediaType)) {
      const block = { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } };
      sent.push(block);
      shown.push(block);
      continue;
    }
    shown.push({ type: "file", name, mediaType: a.mediaType, size: Math.floor((a.data.length * 3) / 4) });
    if (a.mediaType === "application/pdf") {
      sent.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data }, title: name });
      continue;
    }
    const text = asText(a);
    if (text !== undefined) {
      sent.push({ type: "text", text: `<attached_file name="${name}">\n${text}\n</attached_file>` });
      continue;
    }
    const dir = join(tmpdir(), "vovka-attachments", sessionId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, Buffer.from(a.data, "base64"));
    sent.push({ type: "text", text: `(Attached file "${name}" (${a.mediaType}) is saved at ${path}.)` });
  }
  return { sent, shown };
}
