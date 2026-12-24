import { Children, createElement, type ReactNode, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { GroupMeetingReturn, MeetingTask } from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import { MeetingFindings } from "./MeetingFindings.js";
import { DeleteMeeting, ModelSelect, modelName } from "./MeetingParts.js";
import type { MeetingProps } from "./Meetings.js";

const modes = ["save", "read", "write", "plan", "execute"] as const;
type Mode = MeetingTask["mode"];
type Props = MeetingProps & {
  onSession: (id: string) => void;
  project: string;
  review: (id: number) => void;
  reopen: () => void;
  onGroupReturn?: ((result: GroupMeetingReturn) => void) | undefined;
  previewGroupMinutes: (revision: number, edited?: string) => Promise<string>;
  returnGroupMinutes: (revision: number, edited: string) => Promise<GroupMeetingReturn>;
};

function Minutes({ meeting, review }: Pick<Props, "meeting" | "review">) {
  const ids = new Set(meeting.speeches.map((s) => s.id));
  const cite = (child: ReactNode) =>
    typeof child !== "string"
      ? child
      : Array.from(
          child.matchAll(/[#＃](\d+)\b|[^#＃]+|[#＃]/g),
          ({ 0: part, 1: reference, index }) => {
            const id = Number(reference);
            return ids.has(id) ? (
              <button type="button" key={index} className="mt-text" onClick={() => review(id)}>
                {part}
              </button>
            ) : (
              part
            );
          },
        );
  const inline = ["p", "li", "strong", "em", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "del"];
  const components = Object.fromEntries(
    inline.map((tag) => [
      tag,
      ({ children }: { children?: ReactNode }) =>
        createElement(tag, null, Children.map(children, cite)),
    ]),
  );
  return (
    <div className="mt-summary" data-meet="minutes">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={components}
        skipHtml
        unwrapDisallowed
        allowedElements={[
          ...inline,
          "ul",
          "ol",
          "blockquote",
          "code",
          "pre",
          "hr",
          "br",
          "table",
          "thead",
          "tbody",
          "tr",
        ]}
      >
        {meeting.summary}
      </Markdown>
    </div>
  );
}

function newTask(): MeetingTask {
  return {
    id: crypto.randomUUID(),
    title: "",
    text: "",
    refs: [],
    mode: "save",
    dependsOn: "",
    branch: false,
    status: "draft",
  };
}

export function MeetingOutcome(props: Props) {
  const { meeting: m, busy, view, act, back, review, onSession } = props;
  const t = useT();
  const [groupExcerpt, setGroupExcerpt] = useState<{ text: string; revision: number }>();
  const [groupError, setGroupError] = useState("");
  const [groupBusy, setGroupBusy] = useState(false);
  const [editor, setEditor] = useState<MeetingTask>();
  const retryCopy = (source: MeetingTask) =>
    setEditor({
      ...newTask(),
      mode: source.mode,
      title: `${t("meet.retry")} · ${source.title}`.slice(0, 160),
      text: source.text,
      refs: source.refs,
      dependsOn: source.dependsOn,
      branch: source.branch,
      ...(source.modelId === undefined ? {} : { modelId: source.modelId }),
    });
  const active = editor && m.tasks.find((task) => task.id === editor.id);
  const current = active && active.status !== "draft" ? active : editor;
  const status = (task: MeetingTask) =>
    task.accepted
      ? t("meet.accepted")
      : task.status === "draft" &&
          task.dependsOn &&
          !m.tasks.find((other) => other.id === task.dependsOn)?.accepted
        ? t("meet.blocked")
        : t(`meet.task.${task.status}`);
  const remove = () => void act({ type: "delete" });
  if (current)
    return (
      <TaskEditor
        {...props}
        key={current.id}
        task={current}
        retry={() => retryCopy(current)}
        close={() => setEditor(undefined)}
      />
    );
  return (
    <>
      <header className="mt-head">
        <button type="button" data-meet="back" className="mt-text" onClick={back}>
          <Icon name="chat" />
          {t("meet.title")}
        </button>
        <Icon name="right" />
        <h3 className="mt-grow">{t("meet.minutes")}</h3>
        {!m.groupLink?.returned &&
          !m.tasks.some((task) => ["running", "review", "unknown"].includes(task.status)) && (
            <DeleteMeeting remove={remove} />
          )}
      </header>
      <div className="mt-scroll">
        <div className="mt-content">
          <div className="mt-line">
            <span className="mt-pill ok">{t("meet.stored")}</span>
            <span className="mt-grow" />
            <button type="button" onClick={() => review(0)}>
              <Icon name="clock" />
              {t("meet.history")}
            </button>
            <button
              type="button"
              data-meet="reopen"
              title={t("meet.reopenHint")}
              onClick={props.reopen}
            >
              <Icon name="chat" />
              {t("meet.reopen")}
            </button>
          </div>
          <h1>{m.title}</h1>
          <small>
            {t("meet.host")} · {modelName(view, m.host)} / {t("meet.calls", { count: m.calls })} /{" "}
            {t("meet.used", { tokens: m.tokens.toLocaleString() })}
          </small>
          {m.skipped.length > 0 && (
            <small>
              <Icon name="warn" />
              {t("meet.skipped")}{" "}
              {m.skipped
                .map((id) => m.seats.find((s) => s.id === id)?.name)
                .join(t("common.listSep"))}
            </small>
          )}
          <MeetingFindings meeting={m} review={review} />
          <Minutes meeting={m} review={review} />
          {m.groupLink && props.onGroupReturn && (
            <div className="mt-card mt-stack" data-meet="group-link">
              <strong>{t("group.ui.fromGroup")}</strong>
              <p>{t("group.ui.minutesHint")}</p>
              {m.groupLink.returned ? (
                <button
                  type="button"
                  data-meet="group-returned"
                  onClick={() => {
                    const link = m.groupLink;
                    if (link?.returned)
                      props.onGroupReturn?.({
                        group: link.group,
                        topic: link.topic,
                        message: link.returned,
                        already: true,
                      });
                  }}
                >
                  {t("group.ui.minutesReturned")}
                </button>
              ) : (
                <button
                  type="button"
                  data-meet="group-handoff"
                  disabled={busy || groupBusy}
                  onClick={async () => {
                    setGroupError("");
                    setGroupBusy(true);
                    try {
                      const text = await props.previewGroupMinutes(m.revision);
                      setGroupExcerpt({ text, revision: m.revision });
                    } catch (reason) {
                      setGroupError(String(reason));
                    } finally {
                      setGroupBusy(false);
                    }
                  }}
                >
                  {t("group.ui.handoff")}
                </button>
              )}
              {groupError && <p role="alert">{groupError}</p>}
              {groupExcerpt && (
                <>
                  <textarea
                    data-meet="group-minutes-text"
                    aria-label={t("group.ui.meetingMinutes")}
                    rows={8}
                    value={groupExcerpt.text}
                    maxLength={8000}
                    disabled={groupBusy}
                    onChange={(e) => setGroupExcerpt({ ...groupExcerpt, text: e.target.value })}
                  />
                  <div className="mt-line">
                    <button
                      type="button"
                      data-meet="group-minutes-confirm"
                      disabled={
                        groupBusy ||
                        !groupExcerpt.text.trim() ||
                        groupExcerpt.revision !== m.revision
                      }
                      className="mt-primary"
                      onClick={async () => {
                        setGroupError("");
                        setGroupBusy(true);
                        try {
                          const checked = await props.previewGroupMinutes(
                            groupExcerpt.revision,
                            groupExcerpt.text,
                          );
                          if (checked !== groupExcerpt.text) {
                            setGroupExcerpt({ ...groupExcerpt, text: checked });
                            setGroupError(t("group.ui.minutesMasked"));
                            return;
                          }
                          const result = await props.returnGroupMinutes(
                            groupExcerpt.revision,
                            checked,
                          );
                          setGroupExcerpt(undefined);
                          props.onGroupReturn?.(result);
                        } catch (reason) {
                          setGroupError(String(reason));
                        } finally {
                          setGroupBusy(false);
                        }
                      }}
                    >
                      {t("group.ui.confirm")}
                    </button>
                    <button
                      type="button"
                      disabled={groupBusy}
                      onClick={() => setGroupExcerpt(undefined)}
                    >
                      {t("group.ui.cancel")}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          <div className="mt-line">
            <h3>{t("meet.nextTasks")}</h3>
            <small className="mt-grow">{m.tasks.length}</small>
            <button
              type="button"
              data-meet="task-add"
              disabled={m.tasks.length >= 12 || busy}
              onClick={() => setEditor(newTask())}
            >
              <Icon name="plus" />
              {t("meet.taskAdd")}
            </button>
          </div>
          <small>{t("meet.tasksHint")}</small>
          <div className="mt-card mt-table">
            {m.tasks.map((task, index) => (
              <div key={task.id} className="mt-line mt-row">
                <button
                  type="button"
                  className="mt-task mt-grow"
                  data-meet="task-row"
                  onClick={() => setEditor(task)}
                >
                  <span className="mt-pill">{String.fromCharCode(65 + index)}</span>
                  <span className="mt-grow">
                    <strong>{task.title}</strong>
                    <small>{t(`meet.mode.${task.mode}`)}</small>
                  </span>
                  {(task.status !== "draft" || task.mode !== "save") && (
                    <span className="mt-pill" data-status={task.status}>
                      {status(task)}
                    </span>
                  )}
                  <Icon name="right" />
                </button>
                {task.sessionId && (
                  <button
                    type="button"
                    data-meet="task-session"
                    onClick={() => onSession(task.sessionId ?? "")}
                  >
                    <Icon name="open" />
                    {t("meet.session")}
                  </button>
                )}
                {task.status === "draft" &&
                  !m.tasks.some((other) => other.status === "unknown") &&
                  !m.tasks.some((other) => other.dependsOn === task.id) && (
                    <button
                      type="button"
                      className="mt-icon"
                      aria-label={t("linked.remove")}
                      disabled={busy}
                      onClick={() =>
                        void act({
                          type: "tasks",
                          tasks: m.tasks.filter((other) => other.id !== task.id),
                        })
                      }
                    >
                      <Icon name="x" />
                    </button>
                  )}
              </div>
            ))}
            {m.tasks.length === 0 && <p className="mt-empty">{t("meet.none")}</p>}
          </div>
          <small>
            <Icon name="lock" />
            {t("meet.safeTasks")}
          </small>
        </div>
      </div>
    </>
  );
}

function TaskEditor({
  meeting: m,
  task,
  retry,
  close,
  act,
  busy,
  view,
  onSession,
  project,
}: Props & { task: MeetingTask; close: () => void; retry: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState(task);
  const change = (patch: Partial<MeetingTask>) => setDraft({ ...draft, ...patch });
  const editing = task.status === "draft";
  const current = editing ? draft : task;
  const { mode, branch, title, text, refs, dependsOn } = current;
  const session = mode === "execute" || mode === "plan";
  const selectedModel = current.modelId ?? view.main;
  const validModel = session
    ? view.models.some((model) => model.id === selectedModel)
    : !!view.main;
  const dependency = m.tasks.find((other) => other.id === dependsOn);
  const blocked = dependsOn !== "" && !dependency?.accepted;
  const save = () => {
    const { modelId: _, ...rest } = draft;
    const payload = session ? { ...draft, modelId: selectedModel } : rest;
    return act({
      type: "tasks",
      tasks: m.tasks.some((other) => other.id === task.id)
        ? m.tasks.map((other) => (other.id === task.id ? payload : other))
        : [...m.tasks, payload],
    });
  };
  const valid = !busy && title.trim() && text.trim();
  const launch = async () => {
    const persisted = await save();
    if (!persisted) return;
    const result = await act({ type: "dispatch", task: task.id, target: view.target }, persisted);
    const started = result?.tasks.find((item) => item.id === task.id);
    if (session && started?.sessionId) onSession(started.sessionId);
  };
  return (
    <>
      <header className="mt-head">
        <button data-meet="back" type="button" className="mt-text" onClick={close} disabled={busy}>
          <Icon name="left" />
          {t("meet.minutes")}
        </button>
        <span className="mt-grow clip">{m.title}</span>
      </header>
      <div className="mt-scroll">
        <div className="mt-content">
          <div className="mt-line">
            <h1 className="mt-grow">{editing ? t("meet.preview") : task.title}</h1>
            {!editing && (
              <span className="mt-pill">
                {task.accepted ? t("meet.accepted") : t(`meet.task.${task.status}`)}
              </span>
            )}
          </div>
          <small>
            <Icon name="folder" />
            {project}
            {editing && mode !== "save" && (
              <>
                {view.target.branch && (
                  <>
                    {" "}
                    · <Icon name="branch" /> {view.target.branch}
                  </>
                )}
                {" · "}
                {t(`approval.${view.target.approval}`)}
              </>
            )}
          </small>
          <div className="mt-columns">
            <div className="mt-card mt-stack">
              {editing ? (
                <>
                  <label>
                    {t("meet.what")}
                    <input
                      data-meet="task-title"
                      value={title}
                      maxLength={160}
                      onChange={(e) => change({ title: e.target.value })}
                    />
                  </label>
                  <label>
                    {t("meet.details")}
                    <textarea
                      data-meet="task-text"
                      rows={6}
                      value={text}
                      maxLength={12000}
                      onChange={(e) => change({ text: e.target.value })}
                    />
                  </label>
                  <label>
                    {t("meet.dependency")}
                    <select
                      data-meet="task-dependency"
                      value={dependsOn}
                      onChange={(e) => change({ dependsOn: e.target.value })}
                    >
                      <option value="">{t("common.none")}</option>
                      {m.tasks
                        .filter((other) => other.id !== task.id)
                        .map((other) => (
                          <option value={other.id} key={other.id}>
                            {other.title}
                          </option>
                        ))}
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <strong>
                    {t("meet.result")} · {t(`meet.mode.${mode}`)}
                  </strong>
                  <p>{task.result || t(`meet.task.${task.status}`)}</p>
                  <details>
                    <summary>{t("meet.details")}</summary>
                    <p>{task.text}</p>
                  </details>
                </>
              )}
              {dependency && (
                <div className="mt-host">
                  <strong>
                    {t(blocked ? "meet.blocked" : "meet.accepted")} · {dependency.title}
                  </strong>
                  {dependency.accepted && <p>{dependency.result}</p>}
                </div>
              )}
              <details>
                <summary>
                  {t("meet.refs")} · {refs.length}
                </summary>
                {m.speeches
                  .filter((s) => editing || refs.includes(s.id))
                  .map((s) => (
                    <label className="mt-check mt-row" key={s.id}>
                      <input
                        type="checkbox"
                        disabled={!editing}
                        checked={refs.includes(s.id)}
                        onChange={(e) =>
                          change({
                            refs: e.target.checked
                              ? [...refs, s.id]
                              : refs.filter((id) => id !== s.id),
                          })
                        }
                      />
                      <span>
                        #{s.id} · {s.text}
                      </span>
                    </label>
                  ))}
              </details>
            </div>
            <div className="mt-card mt-stack">
              <label>
                {t("meet.to")}
                <select
                  data-meet="task-mode"
                  value={mode}
                  disabled={!editing}
                  onChange={(e) => change({ mode: e.target.value as Mode })}
                >
                  {modes.map((item) => (
                    <option value={item} key={item} disabled={item === "write" && !view.writable}>
                      {t(`meet.mode.${item}`)}
                    </option>
                  ))}
                </select>
              </label>
              {session ? (
                <label htmlFor="mt-task-model">
                  {t("meet.firstModel")}
                  <ModelSelect
                    control="mt-task-model"
                    id={selectedModel}
                    view={view}
                    onChange={(modelId) => change({ modelId })}
                    disabled={!editing}
                  />
                </label>
              ) : (
                mode !== "save" && (
                  <small>
                    {t("meet.model")} · {view.childModel || modelName(view, view.main)}
                  </small>
                )
              )}
              {session && (
                <label className="mt-check">
                  <input
                    type="checkbox"
                    checked={branch}
                    disabled={!editing}
                    onChange={(e) => change({ branch: e.target.checked })}
                  />
                  {t("side.act.worktree")}
                </label>
              )}
              {session && branch && <small>{t("meet.branch")}</small>}
              <p>{mode === "save" ? t("meet.keep") : t(`meet.tip.${mode}`)}</p>
              {!view.writable && editing && <small>{t("meet.writeOff")}</small>}
              {editing && mode !== "save" && (
                <small>
                  <Icon name="lock" />
                  {t("meet.dispatchHint")}
                </small>
              )}
            </div>
          </div>
        </div>
      </div>
      <footer className="mt-footer">
        {editing ? (
          <>
            <button
              type="button"
              data-meet="task-save"
              disabled={!valid}
              onClick={async () => {
                if (await save()) close();
              }}
            >
              {t("common.save")}
            </button>
            <span className="mt-grow" />
            {mode !== "save" && (
              <button
                type="button"
                data-meet="task-dispatch"
                className="mt-primary"
                disabled={!valid || blocked || !validModel || (mode === "write" && !view.writable)}
                onClick={() => void launch()}
              >
                {t(
                  mode === "plan"
                    ? "meet.sendPlan"
                    : mode === "execute"
                      ? "meet.sendExec"
                      : "meet.dispatch",
                )}
              </button>
            )}
          </>
        ) : (
          <>
            {task.sessionId && (
              <button
                type="button"
                data-meet="task-session"
                onClick={() => onSession(task.sessionId ?? "")}
              >
                <Icon name="open" />
                {t("meet.session")}
              </button>
            )}
            <span className="mt-grow" />
            {task.status === "failed" && m.tasks.length < 12 && (
              <button type="button" data-meet="task-retry" disabled={busy} onClick={retry}>
                <Icon name="refresh" />
                {t("meet.retry")} · {t("meet.draft")}
              </button>
            )}
            {task.status === "done" && task.result && !task.accepted && (
              <button
                type="button"
                data-meet="task-accept"
                className="mt-primary"
                disabled={busy}
                onClick={async () => {
                  if (await act({ type: "accept", task: task.id })) close();
                }}
              >
                {t("meet.accept")}
              </button>
            )}
          </>
        )}
      </footer>
    </>
  );
}
