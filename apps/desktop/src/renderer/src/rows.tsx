/** The rows a conversation is drawn with: diffs, turns, tool rows, cards. */
import type { MessageKey } from "@kaelvik/i18n";
import type { ReactNode } from "react";
import { memo, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type AppInfo, type ApprovalDetail, CLIPPED_PATTERN } from "../../shared.js";
import { type ActivityItem, activityOf } from "./activity.js";
import { clock, compact, costOf, duration, money } from "./format.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import {
  CHECK_KEYS,
  FILE_TOOLS,
  networkText,
  reasonText,
  rowIcon,
  rowTitle,
  TOOL_STATE,
  toolTitle,
  VERIFY_ROW_KEYS,
  VERIFY_STATE,
} from "./labels.js";
import { CodeBlock, useReplyComponents } from "./markdown.js";
import type { PickedLine } from "./Review.js";
import type { Item, Turn } from "./transcript.js";

/**
 * A change as numbered lines: the line's number before and after, and the
 * text. Stretches the change did not touch are marked rather than shown.
 */
export function Diff({
  text,
  onLine,
  marked,
}: {
  text: string;
  /** Makes each line pickable, for a review comment. */
  onLine?: (line: PickedLine) => void;
  /** `side:line` keys already commented. */
  marked?: ReadonlySet<string>;
}) {
  const t = useT();
  let before = 0;
  let after = 0;
  const rows = text.split("\n").flatMap((line, index) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk !== null) {
      const skipped = Number(hunk[2]) - 1 - after;
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      return skipped > 0
        ? [
            {
              key: index,
              kind: "gap",
              old: "",
              now: "",
              body: t("diff.unchanged", { count: skipped }),
            },
          ]
        : [];
    }
    if (line === "" && index === text.split("\n").length - 1) return [];
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    const row = {
      key: index,
      kind,
      old: kind === "add" ? "" : String(before),
      now: kind === "del" ? "" : String(after),
      body: line.slice(1),
    };
    if (kind !== "add") before += 1;
    if (kind !== "del") after += 1;
    return [row];
  });
  // The core gives one stretch from the first change to the last; long runs of untouched
  // lines inside it are folded here, keeping a few on each side of every change.
  const KEEP = 3;
  const shown: typeof rows = [];
  for (let at = 0; at < rows.length; ) {
    let end = at;
    while (end < rows.length && rows[end]?.kind === "ctx") end += 1;
    const run = end - at;
    const head = at === 0 ? 0 : KEEP;
    const tail = end === rows.length ? 0 : KEEP;
    if (run > head + tail + 1) {
      shown.push(...rows.slice(at, at + head));
      shown.push({
        key: -at - 1,
        kind: "gap",
        old: "",
        now: "",
        body: t("diff.unchanged", { count: run - head - tail }),
      });
      shown.push(...rows.slice(end - tail, end));
    } else {
      shown.push(...rows.slice(at, end));
    }
    if (end < rows.length) shown.push(rows[end] as (typeof rows)[number]);
    at = end + 1;
  }
  return (
    <div className="diff numbered">
      {shown.map((row) => {
        const side = row.kind === "del" ? "old" : "new";
        const line = Number(side === "old" ? row.old : row.now);
        const pickable = onLine !== undefined && row.kind !== "gap" && line > 0;
        const isMarked = pickable && marked?.has(`${side}:${line}`) === true;
        return (
          <div key={row.key} className={`${row.kind}${isMarked ? " commented" : ""}`}>
            {[row.old, row.now].map((number, column) =>
              pickable && (column === 0) === (side === "old") ? (
                <button
                  // biome-ignore lint/suspicious/noArrayIndexKey: the two number columns never move
                  key={column}
                  type="button"
                  className="no pick"
                  title={t("diff.comment.title")}
                  aria-label={t("diff.comment.aria", { line })}
                  onClick={() => onLine?.({ side, line, code: row.body })}
                >
                  {number}
                </button>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: the two number columns never move
                <span key={column} className="no">
                  {number}
                </span>
              ),
            )}
            <span className="body">{row.body === "" ? " " : row.body}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * A folded tool result. Its text is put on the page only once it is opened (a long conversation
 * holds hundreds of them), and one the window was given cut down is fetched whole at that point.
 */
function ToolOutput({
  className,
  item,
  children,
}: {
  className: string;
  item: Extract<Item, { kind: "tool" }>;
  children: ReactNode;
}) {
  const { id, source, output } = item;
  const [opened, setOpened] = useState(false);
  const [whole, setWhole] = useState<string>();
  const clipped = CLIPPED_PATTERN.test(output);
  return (
    <details
      className={className}
      onToggle={(event) => {
        if (!event.currentTarget.open || opened) return;
        setOpened(true);
        if (clipped && source !== undefined) {
          void window.kaelvik.sessionOutput(id, source.sessionId, source.index).then((text) => {
            if (text !== null) setWhole(text);
          });
        }
      }}
    >
      <summary>{children}</summary>
      {opened && <div className="tool-out-text">{whole ?? output}</div>}
    </details>
  );
}

export const TurnView = memo(TurnViewInner, sameTurnProps);

/**
 * A turn re-renders only when something it shows changed. `turnsOf` builds
 * new Turn objects on every render, so the turn is compared by its items,
 * which the reducer replaces only when they change; everything else must be
 * equal as given (the callbacks are stable).
 */
function sameTurnProps(
  before: Parameters<typeof TurnViewInner>[0],
  after: Parameters<typeof TurnViewInner>[0],
): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof typeof before>;
  for (const key of keys) {
    if (key === "turn") continue;
    if (before[key] !== after[key]) return false;
  }
  const [a, b] = [before.turn, after.turn];
  return (
    a.at === b.at &&
    a.user === b.user &&
    a.rest.length === b.rest.length &&
    a.rest.every((item, index) => item === b.rest[index])
  );
}

/**
 * A finished exchange: the work folded into one line, the answer, and what
 * the exchange changed. While the agent is still working the work is shown
 * as it happens instead.
 */
function TurnViewInner({
  turn,
  live,
  busy,
  showThinking,
  models,
  modelId,
  onAnswer,
  onContinue,
  onRollback,
  onShowChanges,
  at,
  onRewind,
}: {
  turn: Turn;
  live: boolean;
  busy: boolean;
  showThinking: boolean;
  models: AppInfo["models"];
  modelId: string;
  onAnswer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) => void;
  onContinue: () => void;
  onRollback: (snapshot: string) => Promise<void>;
  onShowChanges: () => void;
  at?: number | undefined;
  onRewind?: ((at: number) => void) | undefined;
}) {
  const t = useT();
  const rows = (items: Item[], from: number, live = false) =>
    items
      .filter((item) => showThinking || item.kind !== "thinking")
      .map((item, index, shown) => (
        <Row
          // biome-ignore lint/suspicious/noArrayIndexKey: the transcript is append-only
          key={from + index}
          item={item}
          onAnswer={onAnswer}
          onContinue={onContinue}
          live={live && index === shown.length - 1}
        />
      ));
  if (live) {
    return (
      <>
        {turn.user !== undefined && (
          <Row item={turn.user} onAnswer={onAnswer} onContinue={onContinue} turnAt={at} />
        )}
        {turn.user?.routed !== undefined && (
          <div className="notice quiet">
            {t("turn.routed", { model: turn.user.routed.model, reason: turn.user.routed.reason })}
          </div>
        )}
        <div className="activity-live">
          {rows(turn.rest, 0, true)}
          <Working
            since={turn.user?.startedAt ?? turn.user?.pending?.enqueuedAt}
            items={turn.rest}
          />
        </div>
      </>
    );
  }
  // The answer is the last thing the agent said; what came before it is how it got there.
  const answerAt = turn.rest.findLastIndex((item) => item.kind === "assistant");
  const latestCheck = turn.rest.findLastIndex((item) => item.kind === "verify");
  const verification = turn.rest[latestCheck];
  const work = turn.rest.filter(
    (item, index) =>
      item.kind === "masked" || (index !== latestCheck && (answerAt < 0 || index < answerAt)),
  );
  const after =
    answerAt < 0
      ? []
      : turn.rest
          .slice(answerAt)
          .filter((item, index) => item.kind !== "masked" && index + answerAt !== latestCheck);
  // Notices answer the person (/help, /cost, refusals); they are not part of the
  // foldable work that produced a reply, or a turn that is only notices would
  // collapse into nothing.
  const folded = work.filter((item) => item.kind !== "notice");
  const surfaced = work.filter((item) => item.kind === "notice");
  const steps = folded.filter((item) => item.kind === "tool").length;
  const masked = folded.reduce(
    (sum, item) => (item.kind === "masked" ? sum + item.spans.length + item.more : sum),
    0,
  );
  const failedRounds = folded.filter(
    (item) => item.kind === "verify" && (item.state === "failed" || item.state === "retrying"),
  ).length;
  const refusal = folded.find((item) => item.kind === "approval" && item.state === "refused");
  const reviews = turn.rest.flatMap((item) =>
    // An edit that left the file as it was is not a change worth listing.
    item.kind === "tool"
      ? [...(item.review === undefined ? [] : [item.review]), ...(item.reviews ?? [])].filter(
          (review) => review.added + review.removed > 0,
        )
      : [],
  );
  const fileCount = new Set(reviews.map((review) => review.path)).size;
  const undoable = reviews.filter((review) => review.settled === undefined);
  const undoAll = async () => {
    // Newest first: each change can only be undone while the file is as that change left it.
    for (const review of [...undoable].reverse()) await onRollback(review.snapshot);
  };
  const added = reviews.reduce((sum, review) => sum + review.added, 0);
  const removed = reviews.reduce((sum, review) => sum + review.removed, 0);
  const refusedDetail =
    refusal?.kind === "approval"
      ? (refusal.refuseReason ?? refusal.detail)?.replace(/\s+/g, " ").slice(0, 60)
      : undefined;
  return (
    <>
      {turn.user !== undefined && (
        <Row
          item={turn.user}
          onAnswer={onAnswer}
          onContinue={onContinue}
          turnAt={at}
          {...(onRewind !== undefined && at !== undefined ? { rewind: () => onRewind(at) } : {})}
        />
      )}
      {folded.length > 0 && (
        <details className="work" title={turn.user?.routed?.reason}>
          <summary>
            {turn.user?.tookMs !== undefined
              ? t("run.summary.took", { time: duration(turn.user.tookMs, t) })
              : t("run.summary.process")}
            {steps > 0 && ` · ${t("run.summary.steps", { count: steps })}`}
            {added + removed > 0 && (
              <>
                {" · "}
                <span className="lines-added">+{added}</span>{" "}
                <span className="lines-removed">−{removed}</span>
              </>
            )}
            {failedRounds > 0 && ` · ${t("run.summary.verifyFailed", { count: failedRounds })}`}
            {masked > 0 && ` · ${t("run.summary.masked", { count: masked })}`}
            {refusal?.kind === "approval" &&
              ` · ${
                refusedDetail === undefined
                  ? t("run.summary.refused")
                  : t("run.summary.refused.detail", { detail: refusedDetail })
              }`}
            {turn.user?.routed !== undefined && ` · ${turn.user.routed.model}`}
            {turn.user?.usage !== undefined &&
              ` · ${compact(turn.user.usage.input + turn.user.usage.output)} tokens`}
            {turn.user?.usage !== undefined &&
              costOf(turn.user.usage, models, turn.user.routed?.model ?? modelId) !== undefined &&
              ` · ≈${money(costOf(turn.user.usage, models, turn.user.routed?.model ?? modelId) ?? 0)}`}
            {turn.user?.usage !== undefined &&
              (turn.user.usage.cached ?? 0) > 0 &&
              turn.user.usage.input > 0 &&
              ` · ${t("run.summary.cached", { pct: Math.round(((turn.user.usage.cached ?? 0) / turn.user.usage.input) * 100) })}`}
          </summary>
          <div className="work-rows">{rows(folded, 0)}</div>
        </details>
      )}
      {folded.length === 0 && turn.user?.routed !== undefined && (
        <div className="notice quiet">
          {t("turn.routed.short", { model: turn.user.routed.model })}
        </div>
      )}
      {rows(surfaced, folded.length)}
      {rows(after, folded.length + surfaced.length)}
      {(fileCount > 0 || verification?.kind === "verify") && (
        <section className="changes task-result" aria-label={t("turn.result.title")}>
          <div className="head">
            <b>{t("turn.result.title")}</b>
            {fileCount > 0 && (
              <>
                <span>{t("turn.changes.files", { count: fileCount })}</span>
                <span className="tag ok">+{added}</span>
                <span className="tag deny">-{removed}</span>
                <span className="grow" />
                {undoable.length > 0 ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void undoAll()}
                  >
                    {t("turn.changes.undo")}
                  </button>
                ) : (
                  <span className="sub">
                    {reviews.every((review) => review.settled === "rolled_back")
                      ? t("turn.changes.allUndone")
                      : t("turn.changes.settled")}
                  </span>
                )}
                <button type="button" className="btn" onClick={onShowChanges}>
                  {t("turn.changes.view")}
                </button>
              </>
            )}
          </div>
          {verification?.kind === "verify" ? (
            <VerifyCard item={verification} ended />
          ) : (
            <span className="sub result-unverified" data-verification="unrecorded">
              {t("turn.result.unverified")}
            </span>
          )}
        </section>
      )}
    </>
  );
}

/** "Thinking… / Working… Ns" under the live turn, so a send never looks dead. */
function Working({ since, items }: { since: number | undefined; items: readonly ActivityItem[] }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  // When nothing says when the wait began — a steered message still queued
  // behind the run — count from when this line appeared. Falling back to
  // `now` instead would re-zero the elapsed time on every render: the wait
  // would read one second forever.
  const [mounted] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const startedAt = since ?? mounted;
  const doing = activityOf(items);
  return (
    <div className="working" role="status">
      <span>{t(doing.key, doing.count === undefined ? {} : { count: doing.count })}</span>
      {doing.target !== undefined && <code className="clip">{doing.target}</code>}
      <span>· {duration(now - startedAt, t)}</span>
    </div>
  );
}

/** A tool's target line: folded to one line, a click opens it to all its lines. */
function Clip({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      className={`clip${open ? " open" : ""}`}
      title={text}
      onClick={() => setOpen(!open)}
    >
      {text}
    </button>
  );
}

/** The rewind of one user message: a quiet corner icon that asks once more before it acts. */
function RewindButton({ run }: { run: () => void }) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const calm = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(calm);
  }, [armed]);
  return (
    <button
      type="button"
      className={armed ? "rewind-mini armed" : "rewind-mini"}
      title={armed ? t("rewind.armed") : t("rewind")}
      aria-label={armed ? t("rewind.armed.aria") : t("rewind")}
      onClick={(event) => {
        event.stopPropagation();
        if (armed) {
          setArmed(false);
          run();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? t("rewind.confirm") : <Icon name="undo" size={13} />}
    </button>
  );
}

const Row = memo(RowInner);

function RowInner({
  item,
  onAnswer,
  onContinue,
  live,
  rewind,
  turnAt,
}: {
  item: Item;
  onAnswer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) => void;
  onContinue?: () => void;
  live?: boolean;
  /** Rolls the conversation back to before this message; asked for twice. */
  rewind?: () => void;
  turnAt?: number | undefined;
}) {
  const t = useT();
  switch (item.kind) {
    case "user":
      return (
        <div
          className={item.pending === undefined ? "msg user" : "msg user pending"}
          data-turn-at={turnAt}
        >
          {rewind !== undefined && <RewindButton run={rewind} />}
          {item.text}
          {item.pending !== undefined && (
            <div className="note" role="status">
              {t("steer.received")} {item.pending.behind}
            </div>
          )}
          {item.note !== undefined && <div className="note">{item.note}</div>}
          {(item.images !== undefined || item.files !== undefined) && (
            <div className="attached">
              {item.images?.map((source, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: attachments never reorder
                <img key={index} src={source} alt={t("row.img.attached")} />
              ))}
              {item.files?.map((name, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: attachments never reorder
                <span className="pill" key={index}>
                  {name}
                </span>
              ))}
            </div>
          )}
        </div>
      );
    case "assistant":
      return (
        <div className="msg assistant md">
          <Reply text={item.text} />
        </div>
      );
    case "notice":
      return (
        <div className={item.quiet ? "notice quiet" : "notice"}>
          {item.text}
          {item.continueRun === true && onContinue !== undefined && (
            <button type="button" className="btn" onClick={onContinue}>
              {t("notice.continue")}
            </button>
          )}
        </div>
      );
    case "masked":
      return (
        <details className="notice quiet notice-detail">
          <summary>{t("notice.dlp.masked", { count: item.spans.length + item.more })}</summary>
          <ul>
            {item.spans.map((span) => (
              <li key={`${span.rule}-${span.text}`}>
                <span className="dlp-kind">
                  {t(`notice.dlp.${span.kind}` as MessageKey)} · {span.rule}
                </span>
                <code>{span.text}</code>
              </li>
            ))}
            {item.more > 0 && <li>{t("notice.dlp.more", { count: item.more })}</li>}
          </ul>
        </details>
      );
    case "verify":
      return <VerifyCard item={item} />;
    case "thinking":
      // Open while it is still streaming (the live turn passes live); folded afterwards.
      return (
        <details className="thinking" open={live === true}>
          <summary>{t("row.thinking")}</summary>
          <div className="thinking-text">{item.text}</div>
        </details>
      );
    case "tool": {
      const [tone, stateKey] = TOOL_STATE[item.state] ?? ["", "row.state.error" as const];
      // Reads are routine; show output only where it tells the user something.
      const showOutput =
        item.output !== "" &&
        (item.state === "error" ||
          item.name === "shell_run" ||
          item.name === "shell_exec" ||
          // A subagent at work: its latest step stands where its answer will.
          (item.name === "explore" && item.state === "running"));
      const updatedAt =
        item.startedAt === undefined
          ? undefined
          : item.startedAt + (item.tookMs ?? Math.max(0, Date.now() - item.startedAt));
      // Commands live in their own scrollable block under the row — the header
      // stays short instead of clipping (or overflowing) a long command line.
      const command =
        item.name === "shell_run" || item.name === "shell_exec" || item.name === "shell_type";
      return (
        <div className="tool-row">
          <div className={`tool ${item.state}`}>
            <span className="tool-kind">
              <Icon name={rowIcon(item.name)} size={13} />
            </span>
            <b title={item.name}>{rowTitle(t, item.name)}</b>
            {!command && item.target !== undefined && <Clip text={item.target} />}
            {item.subagent !== undefined && (
              <span className="sub" title={t("row.subagent.title")}>
                {item.subagent.model} · {t("run.summary.steps", { count: item.subagent.steps })}
              </span>
            )}
            <span className={`tag ${tone}`}>{t(stateKey)}</span>
            {item.tookMs !== undefined && (
              <span className="sub">
                {item.tookMs < 1000 ? t("duration.under") : duration(item.tookMs, t)}
              </span>
            )}
            {updatedAt !== undefined && (
              <span
                className="when"
                title={t(item.state === "running" ? "row.at.start" : "row.at.update", {
                  time: new Date(updatedAt).toLocaleString(),
                })}
              >
                {clock(updatedAt)}
              </span>
            )}
          </div>
          {command && item.target !== "" && <CodeBlock code={item.target} language="shell" />}
          {!showOutput && item.output !== "" && item.state !== "running" && (
            <ToolOutput className="tool-out long quiet" item={item}>
              {t("row.output.view")}
            </ToolOutput>
          )}
          {showOutput &&
            (item.output.length > 1200 ? (
              <ToolOutput className="tool-out long" item={item}>
                {t("row.output.long", { size: Math.round(item.output.length / 100) / 10 })}
              </ToolOutput>
            ) : (
              <div className="tool-out">{item.output}</div>
            ))}
          {item.images !== undefined && (
            <div className="tool-images">
              {item.images.map((source, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: screenshots never reorder
                <img key={index} src={source} alt={t("row.img.tool")} />
              ))}
            </div>
          )}
        </div>
      );
    }
    case "approval":
      if (item.state !== "pending") {
        return (
          <div className="notice quiet">
            {item.state === "approved" ? t("approval.done.allowed") : t("approval.done.refused")}
            {item.detail !== undefined && ` ${item.detail}`}
          </div>
        );
      }
      return (
        <GateCard item={item} onAnswer={onAnswer}>
          <h4>
            <Icon name="warn" />
            {t("gate.confirm", { tool: toolTitle(t, item.tool) })}
            {item.verification === true && <span className="pill">{t("verify.title")}</span>}
            {item.tool === "ask_question" && (
              <span className="gate-wait">
                <i />
                {t("gate.ask.waiting")}
              </span>
            )}
          </h4>
          {item.agent !== undefined && (
            <p className="sub gate-agent">
              {t("gate.agent", { id: item.agent.id, title: item.agent.title })}
            </p>
          )}
          {item.shell !== undefined && item.shell !== "cmd" && (
            <p className="sub">{t("gate.shell", { shell: item.shell })}</p>
          )}
          {/* A card asking several questions names each where it is answered. */}
          {(item.questions?.length ?? 0) <= 1 && <code>{item.target}</code>}
          <dl>
            {item.tool === "git_submit" ? (
              <>
                <dt>{t("gate.submit.op")}</dt>
                <dd>{t("gate.submit.opText")}</dd>
                <dt>{t("gate.submit.cred")}</dt>
                <dd>{t("gate.submit.credText")}</dd>
                <dt>{t("gate.submit.passed")}</dt>
                <dd>
                  {(item.checks ?? [])
                    .map((check) => {
                      const key = CHECK_KEYS[check];
                      return key === undefined ? check : t(key);
                    })
                    .join(t("list.sep")) || t("gate.submit.none")}
                </dd>
              </>
            ) : item.tool.startsWith("mcp__") ? (
              <>
                <dt>{t("gate.mcp.what")}</dt>
                <dd>{t("gate.mcp.whatText")}</dd>
                <dt>{t("gate.where.exec")}</dt>
                <dd>{item.confined ? t("gate.mcp.confined") : t("gate.mcp.free")}</dd>
              </>
            ) : (
              <>
                <dt>{t("gate.reason.label")}</dt>
                <dd title={item.reason}>{reasonText(t, item.tool, item.reason)}</dd>
                <dt>
                  {FILE_TOOLS.has(item.tool) ? t("gate.where.file.label") : t("gate.where.exec")}
                </dt>
                <dd>
                  {item.agent !== undefined
                    ? t("gate.where.agent")
                    : item.tool === "subagent_merge"
                      ? t("gate.where.merge")
                      : item.tool === "visual_baseline"
                        ? t("gate.where.visual")
                        : FILE_TOOLS.has(item.tool)
                          ? t("gate.where.file")
                          : item.confined
                            ? t("gate.where.confined")
                            : t("gate.where.free")}
                </dd>
              </>
            )}
            {(item.tool === "shell_run" || item.tool === "shell_exec") && (
              <>
                <dt>{t("gate.network")}</dt>
                <dd>{networkText(t, item.network)}</dd>
              </>
            )}
          </dl>
          {item.preview !== undefined &&
            ("error" in item.preview ? (
              <p className="sub warn">{t("gate.preview.fail", { error: item.preview.error })}</p>
            ) : item.preview.files !== undefined && item.preview.files.length > 0 ? (
              <div className="gate-files">
                <p className="sub">
                  {t("gate.preview.files", {
                    count: item.preview.files.length,
                    added: item.preview.added,
                    removed: item.preview.removed,
                  })}
                </p>
                {item.preview.files.map((file) => (
                  <div key={file.path} className="gate-file">
                    <p className="sub">
                      <code>{file.path}</code> +{file.added} −{file.removed}
                    </p>
                    <Diff text={file.diff} />
                  </div>
                ))}
              </div>
            ) : (
              <Diff text={item.preview.diff} />
            ))}
        </GateCard>
      );
  }
}

/** An answer from the agent, drawn as Markdown. */
function Reply({ text }: { text: string }) {
  const components = useReplyComponents();
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </Markdown>
  );
}

type PendingApproval = Extract<Item, { kind: "approval" }>;

/** One round of automatic verification: its checks, how each went, and their output on demand. */
function VerifyCard({
  item,
  ended = false,
}: {
  item: Extract<Item, { kind: "verify" }>;
  ended?: boolean;
}) {
  const t = useT();
  const incomplete = ended && item.state === "running";
  const [tone, stateKey] = incomplete
    ? ["ask", "turn.result.incomplete" as const]
    : (VERIFY_STATE[item.state] ?? ["", "turn.result.unverified" as const]);
  return (
    <div
      className={`verify-card ${item.state}`}
      data-state={incomplete ? "incomplete" : item.state}
    >
      <div className="tool">
        <b>{t("verify.title")}</b>
        <span className="sub">
          {t("verify.round", { round: item.round })}
          {item.maxRounds > 0 && ` · ${t("verify.roundMax", { max: item.maxRounds })}`}
        </span>
        <span className={`tag ${tone}`}>{t(stateKey)}</span>
      </div>
      {item.note !== undefined && <div className="notice quiet">{item.note}</div>}
      {item.commands.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the checks of a round never reorder
        <details className="verify-row" key={index} data-status={row.status}>
          <summary>
            <code>{row.command}</code>
            <span className="sub">
              {t(
                incomplete && row.status === "running"
                  ? "turn.result.incomplete"
                  : (VERIFY_ROW_KEYS[row.status] ?? "verify.row.blocked"),
              )}
              {row.ms !== undefined && ` · ${duration(row.ms, t)}`}
            </span>
          </summary>
          {row.output !== undefined && row.output !== "" && (
            <div className="tool-out">{row.output}</div>
          )}
        </details>
      ))}
    </div>
  );
}

/**
 * An ask_question's answers: one button per offered choice, or free text the
 * person writes themselves; Enter in the field answers with what is written.
 * Several questions come back as one answer per question, all at once.
 */
function AskActions({
  item,
  onAnswer,
}: {
  item: PendingApproval;
  onAnswer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) => void;
}) {
  const t = useT();
  const asked = item.questions ?? [{ question: item.target, options: item.options ?? [] }];
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<string[]>(() =>
    asked.map((q) => ((q.options ?? []).includes(q.default ?? "") ? (q.default ?? "") : "")),
  );
  const [typed, setTyped] = useState<string[]>(() =>
    asked.map((q) =>
      q.default !== undefined && !(q.options ?? []).includes(q.default) ? q.default : "",
    ),
  );
  const reply = (words: string) => {
    const answer = words.trim();
    if (answer !== "") onAnswer(item.id, true, { answer });
  };
  if (asked.length === 1) {
    return (
      <>
        {(item.options ?? []).map((option, index) => (
          <button
            type="button"
            className="btn ask-opt"
            key={option}
            onClick={() => onAnswer(item.id, true, { answer: option })}
          >
            <span className="ask-key">{String.fromCharCode(65 + index)}</span>
            <span>{option}</span>
          </button>
        ))}
        {/* The person's own words get a row of their own, with a button beside
            them: not everyone thinks to press Enter in a card. */}
        <div className="ask-own">
          <input
            className="ask-input"
            value={text}
            placeholder={t("gate.ask.placeholder")}
            aria-label={t("gate.ask.placeholder")}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                reply(text);
              }
            }}
          />
          <button
            type="button"
            className="btn primary"
            disabled={text.trim() === ""}
            onClick={() => reply(text)}
          >
            {t("gate.ask.submit")}
          </button>
        </div>
      </>
    );
  }
  const answers = asked.map((_, i) => {
    const own = (typed[i] ?? "").trim();
    return own !== "" ? own : (picked[i] ?? "");
  });
  const submit = () => {
    if (answers.every((answer) => answer !== "")) onAnswer(item.id, true, { answers });
  };
  return (
    <div className="ask-many">
      {asked.map((q, i) => {
        const own = (typed[i] ?? "").trim();
        const status = own !== "" ? "typed" : answers[i] !== "" ? "picked" : "empty";
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: a question's slot is its order; they never reorder
          <div className="ask-q" key={i}>
            <p className="ask-q-text">
              <span className="ask-n">{i + 1}</span>
              <span>{q.question}</span>
              <span className={`ask-status ${status === "empty" ? "todo" : "done"}`}>
                {t(
                  status === "typed"
                    ? "gate.ask.status.typed"
                    : status === "picked"
                      ? "gate.ask.status.picked"
                      : "gate.ask.status.empty",
                )}
              </span>
            </p>
            <div className="ask-q-opts">
              {(q.options ?? []).map((option, index) => (
                <button
                  type="button"
                  className={`btn ask-opt${answers[i] === option ? " picked" : ""}`}
                  key={option}
                  onClick={() => {
                    setPicked((now) => now.map((one, j) => (j === i ? option : one)));
                    setTyped((now) => now.map((one, j) => (j === i ? "" : one)));
                  }}
                >
                  <span className="ask-key">{String.fromCharCode(65 + index)}</span>
                  <span>{option}</span>
                </button>
              ))}
              <input
                className="ask-input"
                value={typed[i]}
                placeholder={t("gate.ask.placeholder")}
                aria-label={q.question}
                onChange={(event) =>
                  setTyped((now) => now.map((one, j) => (j === i ? event.target.value : one)))
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    submit();
                  }
                }}
              />
            </div>
          </div>
        );
      })}
      <button
        type="button"
        className="btn primary"
        disabled={answers.some((answer) => answer === "")}
        onClick={submit}
      >
        {t("gate.ask.submit")}
      </button>
    </div>
  );
}

/**
 * A confirmation card: allow once, for the session, or always (with the rule
 * that would be remembered shown first); refuse with a reason the agent is
 * told; a command can be edited before it runs. Enter allows once and Esc
 * refuses while the card has focus, and it takes focus when it appears.
 */
function GateCard({
  item,
  onAnswer,
  children,
}: {
  item: PendingApproval;
  onAnswer: (id: number, approved: boolean | "session" | "always", detail?: ApprovalDetail) => void;
  children: ReactNode;
}) {
  const t = useT();
  const card = useRef<HTMLDivElement>(null);
  const [command, setCommand] = useState<string>();
  const [reason, setReason] = useState<string>();
  useEffect(() => {
    card.current?.focus({ preventScroll: false });
  }, []);
  const edited =
    command !== undefined && command.trim() !== "" && command.trim() !== item.target.trim();
  const allow = (how: true | "session" | "always") =>
    onAnswer(item.id, how, edited ? { command: command.trim() } : undefined);
  const refuse = () =>
    onAnswer(
      item.id,
      false,
      reason !== undefined && reason.trim() !== "" ? { reason: reason.trim() } : undefined,
    );
  const rule = item.suggestedRule;
  return (
    <div
      className="gate"
      ref={card}
      tabIndex={-1}
      role="alertdialog"
      aria-label={t("gate.confirm", { tool: toolTitle(t, item.tool) })}
      onKeyDown={(event) => {
        // Typing in the card's own fields keeps Enter and Esc for the field.
        const typing = (event.target as HTMLElement).tagName === "TEXTAREA";
        if (event.key === "Enter" && !typing && !event.shiftKey) {
          event.preventDefault();
          if (item.tool === "ask_question") return;
          if (reason !== undefined) refuse();
          else allow(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          refuse();
        }
      }}
    >
      {children}
      {item.forced === true && <p className="sub warn">{t("gate.forced")}</p>}
      {item.untrusted !== undefined && (
        <p className="sub warn">{t("gate.untrusted", { source: item.untrusted })}</p>
      )}
      {command !== undefined && (
        <label className="gate-edit">
          {t("gate.edit.label")}
          <textarea
            rows={Math.min(6, command.split("\n").length + 1)}
            value={command}
            onChange={(event) => setCommand(event.target.value)}
          />
        </label>
      )}
      {reason !== undefined && (
        <label className="gate-edit">
          {t("gate.refuse.label")}
          <input
            // biome-ignore lint/a11y/noAutofocus: the person just asked to type a reason
            autoFocus
            value={reason}
            placeholder={t("gate.refuse.placeholder")}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      <div className="actions">
        <div className="actions-group">
          {item.tool === "ask_question" ? (
            <AskActions item={item} onAnswer={onAnswer} />
          ) : (
            <button type="button" className="btn primary" onClick={() => allow(true)}>
              {edited ? t("gate.allow.edited") : t("gate.allow.once")}
              <kbd>Enter</kbd>
            </button>
          )}
          {item.tool !== "ask_question" &&
            item.confined &&
            item.forced !== true &&
            item.untrusted === undefined && (
              <>
                <button type="button" className="btn" onClick={() => allow("session")}>
                  {t("gate.allow.session")}
                </button>
                {rule !== undefined && !edited && (
                  <button
                    type="button"
                    className="btn"
                    title={t(
                      rule.kind === "command" ? "gate.rule.title.command" : "gate.rule.title.tool",
                      { pattern: rule.pattern },
                    )}
                    onClick={() => allow("always")}
                  >
                    {t("gate.allow.always")} <code className="rule-pattern">{rule.pattern}</code>
                  </button>
                )}
              </>
            )}
          {item.tool === "shell_run" && command === undefined && (
            <button type="button" className="btn" onClick={() => setCommand(item.target)}>
              {t("gate.edit")}
            </button>
          )}
        </div>
        <div className="actions-group">
          {item.tool === "ask_question" ? (
            <button type="button" className="btn danger" onClick={() => onAnswer(item.id, false)}>
              {t("gate.refuse")}
              <kbd>Esc</kbd>
            </button>
          ) : reason === undefined ? (
            <>
              <button type="button" className="btn" onClick={() => setReason("")}>
                {t("gate.refuse.why")}
              </button>
              <button type="button" className="btn danger" onClick={() => onAnswer(item.id, false)}>
                {t("gate.refuse")}
                <kbd>Esc</kbd>
              </button>
            </>
          ) : (
            <button type="button" className="btn danger" onClick={refuse}>
              {t("gate.refuse.submit")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
