import type { ApprovalAnswer } from "@kaelvik/agent-runtime";
import type { Conversation } from "./context.js";
import { t } from "./i18n.js";
import type { Settings } from "./settings.js";
import type { UsageLedger } from "./usage-ledger.js";

const money = (amount: number) => Number(amount.toPrecision(6));

export function budgetGate(
  c: Pick<Conversation, "id" | "project" | "sessionLifted" | "dayLifted">,
  caps: Settings["budgets"],
  ledger: UsageLedger,
  signal: AbortSignal,
  ask: (question: string, options: string[]) => Promise<ApprovalAnswer>,
) {
  if (caps === undefined) return undefined;
  const { sessionTokens, sessionCost, dailyTokens, dailyCost } = caps;
  let lifted = false;
  return async (): Promise<string | undefined> => {
    for (;;) {
      const { conversation, daily, day } = ledger.budget(c.project, c.id);
      if (ledger.incomplete) return t("main.budget.incomplete");
      if (lifted) return undefined;
      const overSessionTokens = sessionTokens !== undefined && conversation.tokens >= sessionTokens;
      const overSessionCost = sessionCost !== undefined && conversation.cost >= sessionCost;
      const overDayTokens = dailyTokens !== undefined && daily.tokens >= dailyTokens;
      const overDayCost = dailyCost !== undefined && daily.cost >= dailyCost;
      const overSession = c.sessionLifted !== true && (overSessionTokens || overSessionCost);
      const overDay = c.dayLifted !== day && (overDayTokens || overDayCost);
      if (!overSession && !overDay) return undefined;
      if (signal.aborted) return t("main.budget.over");

      const once = t("gate.budget.once");
      const forSession = t("gate.budget.session");
      const forDay = t("gate.budget.day");
      const question = t("gate.budget.ask", {
        session: overSession
          ? (overSessionTokens
              ? t("gate.budget.sessionOver", { used: conversation.tokens, cap: sessionTokens })
              : "") +
            (overSessionCost
              ? t("gate.budget.sessionCostOver", {
                  used: money(conversation.cost),
                  cap: money(sessionCost),
                })
              : "")
          : "",
        daily: overDay
          ? (overDayTokens
              ? t("gate.budget.dailyOver", { used: daily.tokens, cap: dailyTokens })
              : "") +
            (overDayCost
              ? t("gate.budget.dailyCostOver", { used: money(daily.cost), cap: money(dailyCost) })
              : "")
          : "",
      });
      const answer = await ask(question, [
        once,
        ...(overSession ? [forSession] : []),
        ...(overDay ? [forDay] : []),
      ]);
      if (signal.aborted || typeof answer !== "object" || !answer.approved)
        return t("main.budget.over");
      // Lifting one limit does not authorize a second one on the same request.
      if (answer.answer === once) lifted = true;
      else if (overSession && answer.answer === forSession) c.sessionLifted = true;
      else if (overDay && answer.answer === forDay) c.dayLifted = day;
      else return t("main.budget.over");
    }
  };
}
