/**
 * The composer's whole strip: the queue of waiting messages, `/command`
 * suggestions, attachments about to go, the input with `@` file mentions,
 * and the bar of switches under it.
 */

import type { MessageKey } from "@kaelvik/i18n";
import type {
  ClipboardEvent,
  Dispatch,
  DragEvent,
  KeyboardEvent,
  RefObject,
  SetStateAction,
} from "react";
import { useEffect, useRef, useState } from "react";
import type { AppInfo, Attachment, FlowState, PolicyInfo } from "../../shared.js";
import { BUILTIN_DESC } from "./builtins.js";
import { Icon } from "./Icon.js";
import { tNow, useT } from "./i18n.js";
import { LinkedDirsMenu } from "./LinkedDirsMenu.js";
import { networkText, ROLE_KEYS } from "./labels.js";
import { PickMenu } from "./PickMenu.js";
import type { PanelTodo } from "./WorkPanel.js";

const MAX_DROP_TEXT_BYTES = 256 * 1024;

export function Composer({
  draft,
  onDraft,
  attached,
  setAttached,
  files,
  busy,
  todos = [],
  ended,
  queue,
  onUnqueue,
  suggested,
  onPickCommand,
  flow,
  onMode,
  policy,
  approval,
  onApproval,
  verifyOn,
  onVerify,
  info,
  modelMenu,
  onPickModel,
  effort,
  onEffort,
  onSend,
  onPause,
  onAbort,
  tryBuiltin,
  wrapRef,
}: {
  draft: string;
  onDraft: Dispatch<SetStateAction<string>>;
  attached: Attachment[];
  setAttached: Dispatch<SetStateAction<Attachment[]>>;
  /** Workspace files for `@` completion. */
  files: readonly string[];
  busy: boolean;
  todos?: readonly PanelTodo[] | undefined;
  ended?: string | undefined;
  queue: readonly { id: string; label: string }[];
  onUnqueue: typeof window.kaelvik.unqueue;
  suggested: readonly { name: string; description: string; builtin: boolean }[];
  onPickCommand: (name: string) => void;
  flow: FlowState;
  onMode: (mode: FlowState["mode"], procedure?: string) => void;
  policy: PolicyInfo | undefined;
  approval: "ask" | "auto";
  onApproval: (mode: "ask" | "auto") => void;
  verifyOn: boolean | undefined;
  onVerify: (on: boolean) => void;
  info: AppInfo;
  /** Bumped by /model to open the model menu when typing the name finds nothing. */
  modelMenu: number;
  onPickModel: (id: string) => void;
  /** This conversation's thinking-effort override; "" means the model's own setting. */
  effort: string;
  onEffort: (value: string) => void;
  onSend: (text: string, attachments: Attachment[]) => Promise<boolean>;
  onPause: () => void;
  onAbort: () => void;
  /** Carries out a built-in `/command`; true when the line was one. */
  tryBuiltin: (typed: string) => boolean;
  /** So the side panel can stop above the composer when it slides over a narrow window. */
  wrapRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useT();
  const [attachNote, setAttachNote] = useState("");
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [dropping, setDropping] = useState(false);
  /** The `@…` token being typed, if the caret sits on one. */
  const [mention, setMention] = useState<{ start: number; end: number; pick: number }>();
  const field = useRef<HTMLTextAreaElement>(null);
  const attachRow = useRef<HTMLDivElement>(null);
  /** Clipboard pictures carry no meaningful name of their own, so they are numbered as they arrive. */
  const pastedCount = useRef(0);
  /** The strip stays one line tall however many there are; a new chip scrolls into
      view, but scrolling back by hand is not fought. */
  const wasAttached = useRef(0);
  useEffect(() => {
    const row = attachRow.current;
    if (row !== null && attached.length > wasAttached.current) row.scrollLeft = row.scrollWidth;
    wasAttached.current = attached.length;
  });
  /** A chip's name must be unique among the chips, or a reference to it cannot name one picture. */
  const uniqueIn = (list: readonly Attachment[], name: string): string => {
    if (!list.some((item) => item.name === name)) return name;
    let n = 2;
    while (list.some((item) => item.name === `${name} (${n})`)) n += 1;
    return `${name} (${n})`;
  };
  /** Puts the chip's reference tag into the draft where the caret is, so the model can be pointed at one picture. */
  const insertReference = (name: string) => {
    const area = field.current;
    const tag = `[${name}]`;
    if (area === null) {
      onDraft(draft === "" ? tag : `${draft} ${tag}`);
      return;
    }
    const at = area.selectionStart ?? draft.length;
    const before = draft.slice(0, at);
    const after = draft.slice(at);
    const pad = before !== "" && !/\s$/.test(before) ? " " : "";
    onDraft(`${before}${pad}${tag} ${after}`);
    requestAnimationFrame(() => {
      area.focus();
      const caret = before.length + pad.length + tag.length + 1;
      area.setSelectionRange(caret, caret);
    });
  };

  const [submitting, setSubmitting] = useState(false);
  const submit = async () => {
    if (submitting) return;
    const typed = draft.trim();
    if (typed === "" && attached.length === 0) return;
    if (attached.length === 0 && tryBuiltin(typed)) return;
    const text = typed === "" ? tNow("composer.attachOnly") : typed;
    setSubmitting(true);
    try {
      if (!(await onSend(text, attached))) return;
      onDraft((current) => (current === draft ? "" : current));
      setAttached((held) => held.filter((item) => !attached.includes(item)));
      setAttachNote("");
    } finally {
      setSubmitting(false);
    }
  };

  const pickAttachments = async () => {
    const { attachments, problems } = await window.kaelvik.pickAttachments();
    setAttached((held) => {
      const merged: Attachment[] = [...held];
      for (const item of attachments) {
        merged.push({ ...item, name: uniqueIn(merged, item.name) });
      }
      return merged.slice(0, 12);
    });
    setAttachNote(problems.join(" "));
  };
  /** The formats the model may see; anything else the main process would drop silently. */
  const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const MAX_IMAGE = 5 * 1024 * 1024;
  /** Why one picture may not ride along, as the strip says it; undefined when it may. */
  const imageProblem = (file: File): string | undefined => {
    const name = file.name === "" ? tNow("composer.attach.pasted") : file.name;
    if (!IMAGE_MIME.has(file.type)) return tNow("composer.attach.badType", { name });
    if (file.size > MAX_IMAGE) return tNow("main.attach.tooBig", { name });
    return undefined;
  };
  /** A picture on the clipboard is attached instead of pasted as text. */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pictures = [...event.clipboardData.files].filter((file) =>
      file.type.startsWith("image/"),
    );
    if (pictures.length === 0) return;
    event.preventDefault();
    for (const file of pictures) {
      const problem = imageProblem(file);
      if (problem !== undefined) {
        setAttachNote(problem);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const data = String(reader.result).split(",")[1] ?? "";
        // A clipboard screenshot's own name is empty or the meaningless
        // "image.png" every platform hands out, so those are numbered instead;
        // the number is how the person refers to one and how the model is told
        // them apart. A file copied in a file manager keeps its real name.
        const generic = file.name === "" || /^image\.[a-z0-9]+$/i.test(file.name);
        let base = file.name;
        if (generic) {
          pastedCount.current += 1;
          base = `${tNow("composer.attach.pasted")} ${pastedCount.current}`;
        }
        setAttached((held) =>
          [
            ...held,
            {
              kind: "image" as const,
              name: uniqueIn(held, base),
              mediaType: file.type,
              data,
            },
          ].slice(0, 12),
        );
      };
      reader.readAsDataURL(file);
    }
  };

  const trackMention = () => {
    const area = field.current;
    if (area === null) return;
    const caret = area.selectionStart;
    const match = /(?:^|\s)@([^\s@]*)$/.exec(area.value.slice(0, caret));
    if (match === null) {
      setMention(undefined);
      return;
    }
    const query = match[1] ?? "";
    setMention((held) => ({ start: caret - query.length - 1, end: caret, pick: held?.pick ?? 0 }));
  };
  /** The `@token` before the caret, as the text it stands for. */
  const mentionQuery = () =>
    mention === undefined || field.current === null
      ? ""
      : field.current.value.slice(mention.start + 1, mention.end);
  const choices = mentionQuery()
    ? files.filter((path) => path.toLowerCase().includes(mentionQuery().toLowerCase())).slice(0, 8)
    : files.slice(0, 8);
  const chooseMention = (path: string) => {
    const area = field.current;
    if (area === null || mention === undefined) return;
    const next = `${area.value.slice(0, mention.start)}@${path} ${area.value.slice(mention.end)}`;
    onDraft(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      area.focus();
      const at = mention.start + path.length + 2;
      area.setSelectionRange(at, at);
    });
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention !== undefined && files.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMention({ ...mention, pick: (mention.pick + 1) % choices.length });
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMention({ ...mention, pick: (mention.pick - 1 + choices.length) % choices.length });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMention(undefined);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && choices.length > 0) {
        event.preventDefault();
        chooseMention(choices[mention.pick] ?? (choices[0] as string));
        return;
      }
    }
    // Esc in an empty composer stops the run in progress.
    if (event.key === "Escape" && draft === "" && busy) {
      event.preventDefault();
      onAbort();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      // While a run is live the message joins the queue strip, where it can be
      // steered in at once, edited back into the field, or dropped.
      void submit();
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropping(false);
    const dropped = [...event.dataTransfer.files];
    if (dropped.length === 0) return;
    for (const file of dropped) {
      if (file.type.startsWith("image/")) {
        const problem = imageProblem(file);
        if (problem !== undefined) {
          setAttachNote(problem);
          continue;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const data = String(reader.result).split(",")[1] ?? "";
          let base = file.name;
          if (base === "") {
            pastedCount.current += 1;
            base = `${tNow("composer.attach.pasted")} ${pastedCount.current}`;
          }
          setAttached((held) =>
            [
              ...held,
              {
                kind: "image" as const,
                name: uniqueIn(held, base),
                mediaType: file.type,
                data,
              },
            ].slice(0, 12),
          );
        };
        reader.readAsDataURL(file);
      } else if (file.size > MAX_DROP_TEXT_BYTES) {
        setAttachNote(tNow("composer.attach.textTooBig", { name: file.name }));
      } else {
        const reader = new FileReader();
        reader.onload = () => {
          const text = typeof reader.result === "string" ? reader.result : "";
          if (text.includes("\0")) {
            setAttachNote(tNow("main.attach.notText", { name: file.name }));
            return;
          }
          setAttached((held) =>
            [...held, { kind: "file" as const, name: uniqueIn(held, file.name), text }].slice(
              0,
              12,
            ),
          );
        };
        reader.readAsText(file);
      }
    }
  };

  const doneCount = todos.filter((todo) => todo.status === "completed").length;
  const activeTodo = todos.find((todo) => todo.status === "in_progress");
  const allTodosDone = todos.length > 0 && doneCount === todos.length;
  const nothingToSend = draft.trim() === "" && attached.length === 0;
  return (
    <div className="composer-wrap" ref={wrapRef}>
      {todos.length > 0 && (
        <div className={`todo-dock${todoExpanded ? " open" : ""}`}>
          <button
            type="button"
            className="todo-dock-bar"
            aria-expanded={todoExpanded}
            aria-label={t(todoExpanded ? "todo.dock.collapse" : "todo.dock.expand")}
            onClick={() => setTodoExpanded((was) => !was)}
          >
            <span className={`todo-dock-sym${allTodosDone ? " done" : ""}`}>
              {allTodosDone ? "✓" : "◐"}
            </span>
            <b>{t("panel.tasks", { done: doneCount, total: todos.length })}</b>
            {activeTodo !== undefined && !todoExpanded && (
              <span className={`clip todo-dock-cur${busy ? " live" : ""}`}>
                {activeTodo.content}
              </span>
            )}
            <Icon name={todoExpanded ? "down" : "right"} size={12} />
          </button>
          {todoExpanded && (
            <div className="todo-dock-list">
              {todos.map((todo, index) => {
                const idle = !busy && todo.status === "in_progress";
                const stopped = idle && (ended === "aborted" || ended === "error");
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: list replaced whole each update
                  <div className={`todo ${idle ? "stopped" : todo.status}`} key={index}>
                    <span>
                      {todo.status === "completed"
                        ? "✓"
                        : stopped
                          ? "◼"
                          : todo.status === "in_progress"
                            ? "▸"
                            : "·"}
                    </span>
                    <span>{todo.content}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {queue.length > 0 && (
        <div className="queue">
          {queue.map(({ id, label }, index) => (
            <div className="item" key={id}>
              <span className="tag ask">{t("queue.tag", { n: index + 1 })}</span>
              <span className="clip">{label}</span>
              <button
                type="button"
                className="link-btn queue-act"
                title={t("queue.steer.title")}
                onClick={() => void onUnqueue(id, "steer")}
              >
                {t("queue.steer")}
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("queue.edit")}
                title={t("queue.edit")}
                onClick={async () => {
                  const item = await onUnqueue(id, "edit");
                  if (!item) return;
                  onDraft((current) =>
                    current.trim() === "" ? item.text : `${current}\n${item.text}`,
                  );
                  setAttached((held) => [...held, ...item.attachments]);
                  requestAnimationFrame(() => field.current?.focus());
                }}
              >
                <Icon name="pen" size={12} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("queue.remove")}
                onClick={() => void onUnqueue(id)}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {suggested.length > 0 && (
        <div className="suggest">
          {suggested.slice(0, 8).map((command) => (
            <button type="button" key={command.name} onClick={() => onPickCommand(command.name)}>
              <b>/{command.name}</b>
              <span className="sub clip">
                {command.builtin
                  ? t(BUILTIN_DESC[command.name] as MessageKey)
                  : command.description}
              </span>
              {command.builtin && <span className="tag">{t("builtin.tag")}</span>}
            </button>
          ))}
        </div>
      )}
      {(attached.length > 0 || attachNote !== "") && (
        <div className="attach-row" ref={attachRow}>
          {attached.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: removed by position
            <span className="pill" key={index}>
              <button
                type="button"
                className="attach-ref"
                title={t("composer.attach.reference")}
                onClick={() => insertReference(item.name)}
              >
                {item.kind === "image" && (
                  <img src={`data:${item.mediaType};base64,${item.data}`} alt="" />
                )}
                {item.name}
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("attach.remove", { name: item.name })}
                onClick={() => setAttached(attached.filter((_, at) => at !== index))}
              >
                <Icon name="x" size={11} />
              </button>
            </span>
          ))}
          {attachNote !== "" && <span className="sub warn">{attachNote}</span>}
        </div>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: file drag-and-drop zone around the composer */}
      <div
        className={`composer${dropping ? " drop-target" : ""}`}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            setDropping(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={onDrop}
      >
        {dropping && <div className="composer-drop-hint">{t("composer.drop")}</div>}
        {mention !== undefined && choices.length > 0 && (
          <div className="mentions">
            {choices.map((path, index) => (
              <button
                type="button"
                key={path}
                aria-pressed={index === mention.pick % choices.length}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => chooseMention(path)}
              >
                {path}
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={field}
          rows={1}
          value={draft}
          placeholder={t(busy ? "composer.placeholder.busy" : "composer.placeholder")}
          onChange={(event) => {
            onDraft(event.target.value);
            trackMention();
          }}
          onSelect={trackMention}
          onKeyDown={onKey}
          onPaste={onPaste}
        />
        <div className="composer-bar">
          <div className="seg mode">
            {(
              [
                ["agent", t("composer.mode.agent")],
                ["plan", t("composer.mode.plan")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={flow.mode === id}
                title={busy ? t("composer.mode.later") : undefined}
                onClick={() => onMode(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {(policy?.procedures.length ?? 0) > 0 && (
            <PickMenu
              className={flow.mode === "sop" ? "on" : undefined}
              ariaLabel={t("composer.sop.aria")}
              title={
                policy?.procedures
                  .find((procedure) => procedure.id === flow.procedure)
                  ?.steps.join(" → ") ?? t("composer.sop.title")
              }
              label={
                flow.mode === "sop"
                  ? (policy?.procedures.find((procedure) => procedure.id === flow.procedure)
                      ?.title ?? t("composer.sop"))
                  : t("composer.sop.pick")
              }
              value={flow.mode === "sop" ? (flow.procedure ?? "") : ""}
              options={[
                ...(flow.mode === "sop" ? [{ id: "", label: t("composer.sop.exit") }] : []),
                ...(policy?.procedures ?? []).map((procedure) => ({
                  id: procedure.id,
                  label: t("composer.sop.option", {
                    title: procedure.title,
                    count: procedure.steps.length,
                  }),
                  hint: procedure.steps.join(" → "),
                })),
              ]}
              onPick={(id) => (id === "" ? onMode("agent") : onMode("sop", id))}
            />
          )}
          {policy?.managed === true && (
            <span
              className={policy.error === undefined ? "pill" : "pill warn"}
              title={
                policy.error ??
                `${t(policy.signed ? "policy.signed.title" : "policy.unsigned.title")}${t("policy.network", { net: networkText(t, policy.network.state) })}`
              }
            >
              {policy.signed ? t("policy.org", { v: policy.version }) : t("policy.builtin")}
              {policy.project !== undefined &&
                ` · ${t("policy.project", { name: policy.project.name, role: t(ROLE_KEYS[policy.project.role] ?? "role.none") })}`}
              {policy.error !== undefined && ` · ${t("policy.stale")}`}
            </span>
          )}
          {flow.step !== undefined && (
            <span className="pill">
              {flow.step.index}/{flow.step.total} {flow.step.title}
            </span>
          )}
          {verifyOn !== undefined && (
            <button
              type="button"
              className={verifyOn ? "pill verify-toggle on" : "pill verify-toggle"}
              aria-pressed={verifyOn}
              title={verifyOn ? t("composer.verify.on.title") : t("composer.verify.off.title")}
              onClick={() => onVerify(!verifyOn)}
            >
              {t(verifyOn ? "composer.verify.on" : "composer.verify.off")}
            </button>
          )}
          <LinkedDirsMenu />
          <button
            type="button"
            className="icon-btn"
            aria-label={t("composer.attach.aria")}
            title={t("composer.attach.title")}
            onClick={() => void pickAttachments()}
          >
            <Icon name="plus" size={16} />
          </button>
          <span className="tail">
            <span className="seg approval" title={t("approval.modes")}>
              {(
                [
                  ["ask", t("approval.ask")],
                  ["auto", t("approval.auto")],
                ] as const
              ).map(([id, text]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={approval === id}
                  onClick={() => onApproval(id)}
                >
                  {text}
                </button>
              ))}
            </span>
            {info.restricted === true && (
              <span className="pill" title={t("model.restricted")}>
                {t("model.restricted.tag")}
              </span>
            )}
            {info.viaGateway && info.models.length <= 1
              ? info.model !== null && (
                  <span className="pill" title={t("model.gateway")}>
                    {info.model}
                  </span>
                )
              : info.models.length > 0 && (
                  <PickMenu
                    className="model-pick"
                    ariaLabel={t("model.pick.aria")}
                    title={info.viaGateway ? t("model.pick.gateway") : t("model.pick")}
                    label={
                      info.modelId === "auto"
                        ? t("model.auto")
                        : (info.models.find((model) => model.id === info.modelId)?.name ??
                          info.model ??
                          t("model.label"))
                    }
                    value={info.modelId}
                    openSignal={modelMenu}
                    options={[
                      ...(info.canAuto && !info.viaGateway
                        ? [{ id: "auto", label: t("model.auto.option") }]
                        : []),
                      ...info.models.map((model) => ({ id: model.id, label: model.name })),
                    ]}
                    onPick={onPickModel}
                  />
                )}
            <PickMenu
              className="model-pick"
              ariaLabel={t("effort.pick.aria")}
              title={t("effort.pick")}
              label={effort === "" ? t("effort.auto") : t(`effort.${effort}` as MessageKey)}
              value={effort}
              options={[
                { id: "", label: t("effort.auto.option") },
                { id: "low", label: t("effort.low") },
                { id: "medium", label: t("effort.medium") },
                { id: "high", label: t("effort.high") },
              ]}
              onPick={onEffort}
            />
            {/* The run controls stay one group: when the bar wraps they drop to
                their own line together instead of splitting mid-group. */}
            <span className="run-acts">
              {busy && (
                <button type="button" className="btn" onClick={onPause}>
                  {t("composer.pause")}
                </button>
              )}
              {/* One button, three faces: send when idle, queue behind the run
                  once text is typed, stop the run while the field is empty. */}
              <button
                type="button"
                className="send-btn"
                aria-busy={submitting}
                aria-label={
                  busy
                    ? nothingToSend
                      ? t("composer.stop")
                      : t("composer.send.queue")
                    : t("composer.send")
                }
                title={
                  busy
                    ? nothingToSend
                      ? t("composer.stop")
                      : t("composer.send.queue")
                    : t("composer.send")
                }
                disabled={submitting || (!busy && nothingToSend)}
                onClick={() => {
                  if (busy && nothingToSend) onAbort();
                  else void submit();
                }}
              >
                <Icon name={busy && nothingToSend ? "stop" : "up"} size={16} />
              </button>
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
