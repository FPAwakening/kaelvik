import type { Message } from "@kaelvik/engine";
import { t } from "./i18n.js";

export const EXCERPT_LIMIT = 8000;

function asked(content: string) {
  return content
    .replace(/\n*<attached-file name="([^"]*)">[\s\S]*?<\/attached-file>/g, (_, name: string) =>
      ["\n", t("main.export.attachment", { name })].join(""),
    )
    .replace(/\n*<(attached-images|hook-context)>[\s\S]*?<\/\1>/g, "")
    .trim();
}

/**
 * What was asked and the last answer to each question, newest turns first to
 * fit. Tool calls, their output, file contents and reasoning stay behind.
 */
export function conversationExcerpt(
  messages: readonly Message[],
  mask: (text: string) => { text: string; count: number },
  limit = EXCERPT_LIMIT,
) {
  const turns: { question: string; answer: string }[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (message.continuation === true) continue;
      turns.push({ question: asked(message.content), answer: "" });
    } else if (message.role === "assistant") {
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("")
        .trim();
      const turn = turns.at(-1);
      if (text && turn) turn.answer = text;
    }
  }
  const told = turns
    .filter((turn) => turn.question || turn.answer)
    .map(({ question, answer }) =>
      [
        question && `${t("main.export.user")}: ${question}`,
        answer && `${t("meeting.context.agent")}: ${answer}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  const kept: string[] = [];
  let left = limit;
  let masked = 0;
  for (const raw of told.toReversed()) {
    // Masked before it is cut: half a credential would no longer be recognised as one.
    const { text, count } = mask(raw);
    if (text.length > left) {
      if (!kept.length) {
        kept.unshift(`${text.slice(0, limit - 1)}…`);
        masked += count;
      }
      break;
    }
    kept.unshift(text);
    masked += count;
    left -= text.length + 2;
  }
  return {
    text: kept.join("\n\n"),
    turns: kept.length,
    omitted: told.length - kept.length,
    masked,
  };
}
