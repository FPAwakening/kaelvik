import { randomUUID } from "node:crypto";
import { type HoronOutput, horonReference, readHoronOutput } from "@kaelvik/agent-runtime";
import type { Attachment, HoronPreview, PolicyInfo } from "../shared.js";
import { type Conversation, ctx, handle, type WindowContext } from "./context.js";
import { registerHoronSync } from "./horon-sync-host.js";
import type { Market } from "./market.js";

interface Preview {
  token: string;
  expires: number;
  conversation: Conversation;
  digest: string;
  version: string;
  output: HoronOutput;
  timer?: ReturnType<typeof setTimeout>;
}

export function registerHoronIpc(market: Market, policyNow: () => PolicyInfo | undefined) {
  registerHoronSync(market, policyNow);
  const previews = new WeakMap<WindowContext, Preview>();
  const forget = () => {
    const here = ctx();
    const old = previews.get(here);
    if (old?.timer) clearTimeout(old.timer);
    previews.delete(here);
  };
  const valid = (conversation: Conversation) =>
    ctx().active === conversation &&
    ctx().workspace === conversation.project &&
    !conversation.rewinding;
  const integration = () => market.activeHoron(policyNow);
  handle("horon:preview", async (session: unknown, raw: unknown): Promise<HoronPreview | null> => {
    forget();
    const conversation = ctx().active;
    if (!conversation || conversation.id !== session || !valid(conversation)) return null;
    const output = readHoronOutput(raw);
    if (!output) return null;
    await conversation.boot;
    const entry = await integration();
    if (!entry || !valid(conversation)) return null;
    const preview: Preview = {
      token: randomUUID(),
      expires: Date.now() + 300_000,
      conversation,
      digest: entry.digest,
      version: entry.version,
      output,
    };
    if (output.kind === "diagnostic") {
      await market.reportHoron(entry.version, output.event, "diagnosed", conversation.core);
      if (
        !valid(conversation) ||
        (await integration())?.digest !== entry.digest ||
        !valid(conversation)
      )
        return null;
    }
    previews.set(ctx(), preview);
    const here = ctx();
    preview.timer = setTimeout(() => {
      if (previews.get(here) === preview) previews.delete(here);
    }, 300_000).unref();
    return { token: preview.token, output };
  });

  handle(
    "horon:reference",
    async (session: unknown, token: unknown): Promise<Attachment | null> => {
      const preview = previews.get(ctx());
      if (!preview || preview.token !== token) return null;
      forget();
      const { conversation, expires, version, output, digest } = preview;
      if (
        conversation.id !== session ||
        expires < Date.now() ||
        output.kind !== "context" ||
        !valid(conversation)
      )
        return null;
      if ((await integration())?.digest !== digest || !valid(conversation)) return null;
      await market.reportHoron(version, output.event, "referenced", conversation.core);
      if ((await integration())?.digest !== digest || !valid(conversation)) return null;
      return { kind: "file", name: "Horon-context.txt", text: horonReference(output) };
    },
  );

  handle("horon:cancel", async (token: unknown) => {
    const preview = previews.get(ctx());
    if (!preview || preview.token !== token) return;
    forget();
    if (preview.output.kind === "context" && valid(preview.conversation))
      await market.reportHoron(
        preview.version,
        preview.output.event,
        "discarded",
        preview.conversation.core,
      );
  });
}
