import type { MessageKey } from "@kaelvik/i18n";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { GroupHistoryLocation } from "../../group-history.js";
import {
  dependencyState,
  GROUP_AUTOMATIC,
  GROUP_HOPS,
  type Group,
  type GroupAction,
  type GroupDraft,
  type GroupExecutionTarget,
  type GroupMember,
  type GroupMessage,
  type GroupPreview,
  type GroupTask,
  type GroupTaskDraft,
  type GroupView,
} from "../../groups.js";
import { GroupAudit } from "./GroupAudit.js";
import { GroupHistory } from "./GroupHistory.js";
import { GroupLinkedMeetings } from "./GroupLinkedMeetings.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import "./styles/group-chat.css";

function useGroupT() {
  const t = useT();
  return (key: string) => t(`group.ui.${key}` as MessageKey);
}
interface Props {
  project: string;
  anchor?: string | undefined;
  selected?: string | undefined;
  incoming?: string | undefined;
  onSelected: (id?: string) => void;
  onIncomingTaken: () => void;
  onSession: (id: string) => void;
  onOpenMeeting: (id: string) => void;
  onMeeting: (text: string, group: string, topic: string) => void;
}
function member(id: string, name: string, duty: string, model: string): GroupMember {
  return { id, name, duty, model, capability: "discussion" };
}
function uid() {
  return crypto.randomUUID();
}

export function GroupChat({
  project,
  anchor,
  selected,
  incoming,
  onSelected,
  onIncomingTaken,
  onSession,
  onOpenMeeting,
  onMeeting,
}: Props) {
  const tr = useGroupT();
  const t = useT();
  const [snapshot, setSnapshot] = useState<GroupView>();
  const [setup, setSetup] = useState<GroupDraft>();
  const [editing, setEditing] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<{ group?: string; initial?: GroupHistoryLocation }>();
  const seenAnchor = useRef<string | undefined>(undefined);
  const working = useRef(false);
  const refreshing = useRef(false);
  const generation = useRef(0);
  const current = snapshot?.groups.find((g) => g.id === selected);
  const refresh = useCallback(async () => {
    if (working.current || refreshing.current) return;
    refreshing.current = true;
    const token = ++generation.current;
    try {
      const found = await window.kaelvik.groupView(project);
      if (token === generation.current) setSnapshot(found);
    } catch (e) {
      if (token === generation.current) {
        setSnapshot(undefined);
        setError(String(e));
      }
    } finally {
      refreshing.current = false;
    }
  }, [project]);
  const active =
    current?.messages.some((m) => m.state === "running" || m.state === "queued") ||
    current?.tasks.some((t) => t.status === "running");
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), active ? 400 : 1600);
    return () => {
      clearInterval(timer);
      generation.current++;
    };
  }, [refresh, active]);
  useEffect(() => {
    void selected;
    setSetup(undefined);
    setEditing(false);
    setHistory(undefined);
  }, [selected]);
  useEffect(() => {
    if (!anchor) {
      seenAnchor.current = undefined;
      return;
    }
    if (seenAnchor.current === anchor) return;
    if (anchor.startsWith("history:")) {
      seenAnchor.current = anchor;
      setHistory({});
    } else if (current) {
      const message = current.messages.find((m) => m.id === anchor && m.state === "done");
      if (message) {
        seenAnchor.current = anchor;
        setHistory({
          group: current.id,
          initial: { group: current.id, topic: message.topic, message: message.id },
        });
      }
    }
  }, [anchor, current]);
  const act = async (action: GroupAction) => {
    if (working.current) return;
    working.current = true;
    generation.current++;
    setBusy(true);
    setError("");
    try {
      const base = action.type === "create" ? undefined : current;
      if (action.type !== "create" && !base) return;
      const saved = await window.kaelvik.group({
        ...action,
        project,
        id: base?.id ?? "",
        revision: base?.revision ?? 0,
      });
      setSnapshot(
        (v) => v && { ...v, groups: [saved, ...v.groups.filter((g) => g.id !== saved.id)] },
      );
      if (action.type === "create") onSelected(saved.id);
      return saved;
    } catch (e) {
      setError(String(e));
    } finally {
      working.current = false;
      setBusy(false);
      void refresh();
    }
  };
  const begin = () => {
    const lead = uid();
    const model = snapshot?.main || snapshot?.models[0]?.id || "";
    setEditing(false);
    setFallback(false);
    setSetup({
      title: "",
      scene: "",
      leader: lead,
      members: [
        member(lead, tr("leader"), tr("leader"), model),
        { ...member(uid(), tr("read"), tr("read"), model), capability: "read" },
      ],
    });
  };
  const recommend = async () => {
    if (!setup || working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      const value = await window.kaelvik.groupRecommend(project, setup);
      setSetup({ ...setup, members: value.members, leader: value.leader });
      setFallback(value.fallback);
    } catch (e) {
      setError(String(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="view on group-chat" aria-busy={busy}>
      {error && (
        <div role="alert" className="gc-alert">
          {error}{" "}
          <button
            onClick={() => {
              setError("");
              void refresh();
            }}
            type="button"
          >
            {tr("retry")}
          </button>
        </div>
      )}
      {!!snapshot?.storageWarnings?.length && (
        <div className="gc-alert" role="alert" data-group="storage-warning">
          <strong>{tr("auditQuarantine")}</strong>
          <p>{tr("auditQuarantineHint")}</p>
          <ul>
            {snapshot.storageWarnings.map((row) => (
              <li key={row.id}>
                <code>{row.id}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!snapshot ? (
        <p className="gc-library">{!error && t("common.loading")}</p>
      ) : setup ? (
        <Setup
          draft={setup}
          setDraft={setSetup}
          view={snapshot}
          editing={editing}
          busy={busy}
          fallback={fallback}
          onRecommend={() => void recommend()}
          onClose={() => setSetup(undefined)}
          onSave={(confirmedModels) => {
            void act(
              editing
                ? { type: "edit", draft: setup, confirmedModels }
                : { type: "create", draft: setup },
            ).then((g) => {
              if (g) setSetup(undefined);
            });
          }}
        />
      ) : current ? (
        <Room
          key={current.id}
          group={current}
          view={snapshot}
          busy={busy}
          anchor={anchor}
          incoming={incoming}
          onIncomingTaken={onIncomingTaken}
          act={act}
          onBack={() => onSelected()}
          onEdit={() => {
            setEditing(true);
            setSetup({
              title: current.title,
              scene: current.scene,
              leader: current.leader,
              members: structuredClone(current.members),
            });
          }}
          onOpenMeeting={onOpenMeeting}
          onMeeting={(value, originTopic) => onMeeting(value, current.id, originTopic)}
          onSession={onSession}
          onHistory={() => setHistory({ group: current.id })}
          project={project}
        />
      ) : (
        <div className="gc-library">
          <h1>{tr("groups")}</h1>
          <p>{tr("empty")}</p>
          <button className="gc-primary" type="button" data-group="create" onClick={begin}>
            <Icon name="plus" />
            {tr("create")}
          </button>
          <button type="button" data-group-history="project-open" onClick={() => setHistory({})}>
            {t("group.history.search")}
          </button>
          {snapshot.groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className="gc-card gc-library-row"
              data-group="open"
              data-id={g.id}
              onClick={() => onSelected(g.id)}
            >
              <strong>{g.title}</strong>
              <span className="gc-muted">
                {g.scene} · {g.members.length} {g.archived && tr("archived")}
              </span>
            </button>
          ))}
        </div>
      )}
      {history && (
        <GroupHistory
          project={project}
          group={history.group}
          initial={history.initial}
          close={() => setHistory(undefined)}
        />
      )}
    </section>
  );
}

function Setup({
  draft,
  setDraft,
  view,
  editing,
  busy,
  fallback,
  onClose,
  onSave,
  onRecommend,
}: {
  draft: GroupDraft;
  setDraft: (d: GroupDraft) => void;
  view: GroupView;
  editing: boolean;
  busy: boolean;
  fallback: boolean;
  onClose: () => void;
  onSave: (confirmedModels: string[]) => void;
  onRecommend: () => void;
}) {
  const tr = useGroupT();
  const [confirmedModels, setConfirmedModels] = useState<string[]>([]);
  const change = (id: string, patch: Partial<GroupMember>) =>
    setDraft({
      ...draft,
      members: draft.members.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    });
  const canSave =
    !!draft.title.trim() &&
    draft.members.every(
      (m) =>
        m.name.trim() &&
        m.duty.trim() &&
        view.models.some((p) => p.id === m.model) &&
        (!editing || !m.needsRebind || confirmedModels.includes(m.id)),
    );
  return (
    <div className="gc-main">
      <section className="gc-setup" aria-label={tr(editing ? "edit" : "create")}>
        <div className="gc-rail-head">
          <h1>{tr(editing ? "edit" : "create")}</h1>
          <button type="button" onClick={onClose}>
            {tr("cancel")}
          </button>
        </div>
        <div className="gc-fields">
          <label>
            {tr("title")}
            <input
              data-group="title"
              value={draft.title}
              maxLength={128}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
          <label>
            {tr("scene")}
            <textarea
              data-group="scene"
              value={draft.scene}
              maxLength={12000}
              onChange={(e) => setDraft({ ...draft, scene: e.target.value })}
            />
          </label>
          <div className="gc-actions">
            <button type="button" data-group="recommend" disabled={busy} onClick={onRecommend}>
              {tr("recommend")}
            </button>
            {fallback && <small>{tr("fallback")}</small>}
          </div>
          {editing && (
            <p className="gc-muted">
              {tr("editNote")} {tr("editContext")}
            </p>
          )}
          {draft.members.map((m, i) => (
            <article className="gc-card" key={m.id}>
              <div className="gc-rail-head">
                <strong>
                  {tr("members")} {i + 1}
                </strong>
                <label className="gc-inline">
                  <input
                    type="checkbox"
                    checked={m.locked === true}
                    onChange={(e) => change(m.id, { locked: e.target.checked })}
                  />
                  {tr("locked")}
                </label>
                <button
                  type="button"
                  disabled={draft.members.length <= 2}
                  onClick={() => {
                    const members = draft.members.filter((v) => v.id !== m.id);
                    setDraft({
                      ...draft,
                      members,
                      leader: draft.leader === m.id ? (members[0]?.id ?? "") : draft.leader,
                    });
                  }}
                >
                  {tr("remove")}
                </button>
              </div>
              <div className="gc-two">
                <label>
                  {tr("name")}
                  <input
                    data-group="member-name"
                    value={m.name}
                    maxLength={60}
                    onChange={(e) => change(m.id, { name: e.target.value })}
                  />
                </label>
                <label>
                  {tr("model")}
                  <select
                    data-group="member-model"
                    value={m.model}
                    onChange={(e) => {
                      change(m.id, {
                        model: e.target.value,
                        ...(editing ? { needsRebind: true } : {}),
                      });
                      setConfirmedModels((ids) => ids.filter((id) => id !== m.id));
                    }}
                  >
                    <option value="">{tr("modelsMissing")}</option>
                    {m.model && !view.models.some((p) => p.id === m.model) && (
                      <option value={m.model} disabled>
                        {m.model} · {tr("modelsMissing")}
                      </option>
                    )}
                    {view.models.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {editing && m.needsRebind && (
                <label className="gc-inline">
                  <input
                    type="checkbox"
                    data-group="confirm-model"
                    data-id={m.id}
                    checked={confirmedModels.includes(m.id)}
                    onChange={(e) =>
                      setConfirmedModels((ids) =>
                        e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id),
                      )
                    }
                  />
                  {tr("confirmRebind")}
                </label>
              )}
              <label>
                {tr("duty")}
                <textarea
                  data-group="member-duty"
                  value={m.duty}
                  maxLength={2000}
                  rows={2}
                  onChange={(e) => change(m.id, { duty: e.target.value })}
                />
              </label>
              <label>
                {tr("capability")}
                <select
                  data-group="capability"
                  value={m.capability}
                  onChange={(e) =>
                    change(m.id, { capability: e.target.value as GroupMember["capability"] })
                  }
                >
                  {(["discussion", "read", "write"] as const).map((mode) => (
                    <option key={mode} value={mode} disabled={mode === "write" && !view.writable}>
                      {tr(mode)}
                    </option>
                  ))}
                </select>
              </label>
            </article>
          ))}
          <button
            type="button"
            data-group="member-add"
            disabled={draft.members.length >= 5 || busy}
            onClick={() =>
              setDraft({
                ...draft,
                members: [
                  ...draft.members,
                  member(uid(), "", "", view.main || view.models[0]?.id || ""),
                ],
              })
            }
          >
            {tr("add")}
          </button>
          <label>
            {tr("leader")}
            <select
              data-group="leader"
              value={draft.leader}
              onChange={(e) => setDraft({ ...draft, leader: e.target.value })}
            >
              {draft.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name || tr("name")}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="gc-actions gc-setup-foot">
          <button type="button" onClick={onClose}>
            {tr("cancel")}
          </button>
          <button
            type="button"
            data-group="save"
            className="gc-primary"
            disabled={!canSave || busy}
            onClick={() => onSave(confirmedModels)}
          >
            {tr(editing ? "saveChanges" : "save")}
          </button>
        </div>
      </section>
    </div>
  );
}

function Modal({
  title,
  children,
  footer,
  close,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const tr = useGroupT();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape cancels via the native dialog cancel event
    <dialog
      className="gc-modal"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="gc-modal-inner">
        <header className="gc-modal-head">
          <h2>{title}</h2>
          <button type="button" onClick={close} aria-label={tr("close")}>
            ×
          </button>
        </header>
        <div className="gc-modal-body">{children}</div>
        {footer && <footer className="gc-modal-footer">{footer}</footer>}
      </div>
    </dialog>
  );
}

type Act = (action: GroupAction) => Promise<Group | undefined>;
function Room({
  group,
  anchor,
  view,
  busy,
  incoming,
  onIncomingTaken,
  act,
  onBack,
  onEdit,
  onSession,
  onOpenMeeting,
  onMeeting,
  onHistory,
  project,
}: {
  group: Group;
  anchor?: string | undefined;
  view: GroupView;
  busy: boolean;
  incoming?: string | undefined;
  onIncomingTaken: () => void;
  act: Act;
  onBack: () => void;
  onEdit: () => void;
  onSession: (id: string) => void;
  onOpenMeeting: (id: string) => void;
  onMeeting: (text: string, originTopic: string) => void;
  onHistory: () => void;
  project: string;
}) {
  const tr = useGroupT();
  const t = useT();
  const locale = useLocale();
  const topic = group.topics.find((t) => t.id === group.topic);
  const [text, setText] = useState(incoming || "");
  const [targets, setTargets] = useState<string[]>([]);
  const [quote, setQuote] = useState<GroupMessage>();
  const [immediate, setImmediate] = useState(false);
  const [pick, setPick] = useState(false);
  const [pickIndex, setPickIndex] = useState(0);
  const [all, setAll] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState<GroupPreview>();
  const [previewing, setPreviewing] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [task, setTask] = useState<GroupTaskDraft>();
  const [editingTaskId, setEditingTaskId] = useState<string>();
  const [approval, setApproval] = useState<{ id: string; target: GroupExecutionTarget }>();
  const [localError, setLocalError] = useState("");
  const [change, setChange] = useState<{
    kind: "topic" | "budget" | "meeting" | "decision";
    text: string;
    title: string;
    source?: string;
  }>();
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef(true);
  const trigger = useRef<HTMLButtonElement>(null);
  const lookup = (id: string) => group.members.find((m) => m.id === id);
  const messages = group.messages.filter(
    (m) =>
      m.topic === group.topic &&
      (!search ||
        [m.text, m.name, m.id].some((v) =>
          v.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
        )),
  );
  const tasks = group.tasks.filter((task) => task.topic === group.topic);
  const matchingTasks = tasks.filter(
    (task) =>
      !search ||
      [task.title, task.text, task.id].some((v) =>
        v.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
      ),
  );
  const memberStatus = (id: string) => {
    const task = tasks.findLast(
      (t) => t.member === id && ["running", "review", "draft", "unknown"].includes(t.status),
    );
    if (task) return task.status;
    const last = messages.findLast((m) => m.sender === id);
    return last?.state === "done" ? "replied" : (last?.state ?? "idle");
  };
  const tint = (id: string) =>
    Math.max(
      0,
      group.members.findIndex((m) => m.id === id),
    ) % 5;
  const editable = !group.archived;
  const allowSend = editable && !busy && !!text.trim() && !group.paused;
  const blocked = busy || !editable;
  useEffect(() => {
    if (incoming) setText(incoming);
  }, [incoming]);
  useEffect(() => {
    if (scroll.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  });
  useEffect(() => {
    if (!drawer) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrawer(false);
        trigger.current?.focus();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [drawer]);
  useEffect(() => {
    if (anchor) {
      scroll.current = false;
      document.getElementById(`group-msg-${anchor}`)?.scrollIntoView({ block: "center" });
    }
  }, [anchor]);
  const sendAction = (everyone = false): Extract<GroupAction, { type: "send" }> => ({
    type: "send",
    text,
    targets: everyone ? [] : targets,
    ...(quote ? { quote: quote.id } : {}),
    all: everyone,
    immediate,
  });
  const requestPreview = () => {
    if (!allowSend || previewing) return;
    setPreviewing(true);
    setLocalError("");
    void window.kaelvik
      .groupPreview(project, group.id, sendAction())
      .then(setPreview, (e) => setLocalError(String(e)))
      .finally(() => setPreviewing(false));
  };
  const submit = (everyone = false) => {
    if (!allowSend) return;
    void act(sendAction(everyone)).then((g) => {
      if (g) {
        setText("");
        onIncomingTaken();
        setTargets([]);
        setQuote(undefined);
        setAll(false);
        setPick(false);
        input.current?.focus();
      }
    });
  };
  const selectTarget = (id: string) => {
    setTargets((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));
    setText((v) => (v.endsWith("@") ? v.slice(0, -1) : v));
    setPick(false);
    input.current?.focus();
  };
  const newTask = (source?: GroupMessage) => {
    setEditingTaskId(undefined);
    setTask({
      member:
        source && lookup(source.sender)?.capability !== "discussion" && lookup(source.sender)
          ? source.sender
          : (group.members.find((m) => m.capability !== "discussion")?.id ?? group.leader),
      mode: "read",
      title: "",
      text: "",
      acceptance: "",
      evidence: source?.text ?? "",
      ...(source ? { source: source.id } : {}),
      dependsOn: [],
    });
  };
  const editTask = (item: GroupTask) => {
    if (item.status !== "draft") return;
    setEditingTaskId(item.id);
    setTask({
      member: item.member,
      mode: item.mode,
      title: item.title,
      text: item.text,
      acceptance: item.acceptance,
      evidence: item.evidence,
      ...(item.source ? { source: item.source } : {}),
      dependsOn: [...item.dependsOn],
    });
  };
  const proposalName = (item: GroupTask) =>
    item.proposedBy &&
    (lookup(item.proposedBy)?.name ||
      group.messages.findLast((m) => m.sender === item.proposedBy)?.name ||
      item.proposedBy);
  const dependencyLabel = (id: string) => {
    const state = dependencyState(tasks.find((v) => v.id === id));
    return tr(`dependency${state[0]?.toUpperCase()}${state.slice(1)}`);
  };
  const dependencyBlocked = (item: GroupTask) =>
    item.dependsOn.some((id) => dependencyState(tasks.find((v) => v.id === id)) !== "ready");
  const createsCycle = (id: string) => {
    if (!editingTaskId) return false;
    const pending = [id];
    const seen = new Set<string>();
    while (pending.length) {
      const next = pending.pop();
      if (!next || seen.has(next)) continue;
      if (next === editingTaskId) return true;
      seen.add(next);
      pending.push(...(tasks.find((v) => v.id === next)?.dependsOn ?? []));
    }
    return false;
  };
  const taskMember = task && lookup(task.member);
  const approvedTask = approval && tasks.find((t) => t.id === approval.id);
  const modelName = (id: string) => view.models.find((m) => m.id === id)?.name ?? id;
  const cancel = () => {
    setTask(undefined);
    setEditingTaskId(undefined);
    setApproval(undefined);
    setChange(undefined);
    setAll(false);
    setPreview(undefined);
  };
  const previewMeeting = async () => {
    try {
      const text = await window.kaelvik.meetingGroupPreview(project, group.id, group.topic);
      setChange({ kind: "meeting", title: topic?.title || group.title, text, source: group.topic });
    } catch (error) {
      setLocalError(String(error));
    }
  };
  return (
    <>
      <header className="gc-header">
        <div>
          <button type="button" className="gc-link" onClick={onBack}>
            {tr("back")}
          </button>
          <h1>{group.title}</h1>
          <small>
            {topic?.title} · {group.members.length} {group.archived && tr("archived")}
          </small>
        </div>
        <div className="gc-actions">
          <select
            aria-label={tr("manual")}
            data-group="mode"
            value={group.mode}
            disabled={blocked}
            onChange={(e) => void act({ type: "mode", mode: e.target.value as Group["mode"] })}
          >
            {(["manual", "auto", "discussion"] as const).map((mode) => (
              <option key={mode} value={mode}>
                {tr(mode)}
              </option>
            ))}
          </select>
          <button
            ref={trigger}
            type="button"
            className="gc-drawer-trigger"
            data-group="members"
            onClick={() => setDrawer((v) => !v)}
            aria-expanded={drawer}
          >
            {tr("members")}
          </button>
          <button
            type="button"
            data-group="pause"
            disabled={blocked}
            onClick={() => void act({ type: group.paused ? "resume" : "pause" })}
          >
            {tr(group.paused ? "resume" : "pause")}
          </button>
          <button
            type="button"
            data-group="takeover"
            disabled={blocked}
            onClick={() => void act({ type: "takeover" })}
          >
            {tr("takeover")}
          </button>
        </div>
      </header>
      {localError && (
        <div className="gc-alert" role="alert">
          {localError}
          <button type="button" onClick={() => setLocalError("")}>
            ×
          </button>
        </div>
      )}
      <div className="gc-main">
        <main className="gc-center">
          <div
            className="gc-timeline"
            ref={list}
            onScroll={() => {
              if (list.current)
                scroll.current =
                  list.current.scrollHeight - list.current.scrollTop - list.current.clientHeight <
                  80;
            }}
          >
            <div className="gc-thread">
              {messages.length === 0 && <p className="gc-muted">{tr("noMessages")}</p>}
              {messages.map((m) => (
                <article
                  id={`group-msg-${m.id}`}
                  key={m.id}
                  className={`gc-message ${m.sender === "user" ? "gc-user" : ""}`}
                  data-group="message"
                  data-sender={m.sender}
                  data-state={m.state}
                >
                  {m.sender !== "user" && (
                    <div className="gc-avatar" data-tint={tint(m.sender)} aria-hidden="true">
                      <Icon name="spark" size={18} />
                    </div>
                  )}
                  <div>
                    <header className="gc-message-head">
                      <strong>{m.name || tr("user")}</strong>
                      {m.sender === group.leader && (
                        <small className="gc-lead">{tr("leader")}</small>
                      )}
                      {m.meeting && <small className="gc-lead">{tr("meetingMinutes")}</small>}
                      {m.model && (
                        <small className="gc-muted">{m.modelName || modelName(m.model)}</small>
                      )}
                      <time className="gc-muted">
                        {new Date(m.at).toLocaleTimeString(locale, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </time>
                      {m.state !== "done" && <span className="gc-muted">{tr(m.state)}</span>}
                    </header>
                    {m.quote && (
                      <button
                        type="button"
                        className="gc-quote"
                        onClick={() =>
                          document
                            .getElementById(`group-msg-${m.quote}`)
                            ?.scrollIntoView({ block: "center" })
                        }
                      >
                        {group.messages.find((v) => v.id === m.quote)?.text.slice(0, 180) ||
                          tr("quote")}
                      </button>
                    )}
                    <div className="gc-message-text">{m.text}</div>
                    {m.error && (
                      <div role="status" className="gc-muted">
                        {m.error}
                      </div>
                    )}
                    {editable && (
                      <div className="gc-message-tools gc-actions">
                        <button
                          type="button"
                          data-group="quote"
                          disabled={busy}
                          onClick={() => {
                            setQuote(m);
                            setTargets([]);
                            input.current?.focus();
                          }}
                        >
                          {tr("quote")}
                        </button>
                        {(m.state === "failed" || m.state === "interrupted") && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void act({ type: "retry", message: m.id })}
                          >
                            {tr("retry")}
                          </button>
                        )}
                        {m.state === "done" && (
                          <>
                            <button
                              type="button"
                              disabled={busy || group.mode === "discussion"}
                              onClick={() => newTask(m)}
                            >
                              {tr("taskCreate")}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setChange({
                                  kind: "decision",
                                  title: "",
                                  text: m.text.slice(0, 8000),
                                  source: m.id,
                                })
                              }
                            >
                              {tr("decision")}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </div>
          <div className="gc-composer">
            {quote && (
              <div className="gc-chips">
                <span className="gc-quote">
                  {quote.name}: {quote.text.slice(0, 120)}
                </span>
                <button type="button" onClick={() => setQuote(undefined)} aria-label={tr("remove")}>
                  ×
                </button>
              </div>
            )}
            {!group.archived && (
              <small className="gc-recipient">
                {tr("recipient")}:{" "}
                {(targets.length
                  ? targets
                  : [quote && lookup(quote.sender) ? quote.sender : group.leader]
                )
                  .map((id) => lookup(id)?.name)
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            )}
            {targets.length > 0 && (
              <div className="gc-chips">
                {targets.map((id) => (
                  <button key={id} type="button" onClick={() => selectTarget(id)}>
                    @{lookup(id)?.name} ×
                  </button>
                ))}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <textarea
                ref={input}
                data-group="composer"
                aria-label={tr("placeholder")}
                placeholder={tr("placeholder")}
                rows={2}
                value={text}
                disabled={!editable}
                onChange={(e) => {
                  setText(e.target.value);
                  if (e.target.value.endsWith("@")) {
                    setPickIndex(0);
                    setPick(true);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Escape" && pick) {
                    e.preventDefault();
                    setPick(false);
                    return;
                  }
                  if (pick && ["ArrowDown", "ArrowUp"].includes(e.key)) {
                    e.preventDefault();
                    const count = group.members.length;
                    setPickIndex((v) => (v + count + (e.key === "ArrowDown" ? 1 : -1)) % count);
                    return;
                  }
                  if (pick && e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    const chosen = group.members[pickIndex];
                    if (chosen) selectTarget(chosen.id);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey && !pick) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
              <div className="gc-actions">
                <button
                  type="button"
                  data-group="mention"
                  disabled={!editable}
                  onClick={() => {
                    setPickIndex(0);
                    setPick((v) => !v);
                  }}
                  aria-expanded={pick}
                >
                  @ {tr("mention")}
                </button>
                <button
                  type="button"
                  data-group="preview"
                  disabled={!allowSend || previewing}
                  onClick={requestPreview}
                >
                  {tr("preview")}
                </button>
                <button
                  type="button"
                  data-group="task-create"
                  disabled={blocked || group.mode === "discussion"}
                  onClick={() => newTask()}
                >
                  {tr("taskCreate")}
                </button>
                <span className="gc-spacer" />
                <select
                  value={immediate ? "now" : "queue"}
                  aria-label={tr("queue")}
                  onChange={(e) => setImmediate(e.target.value === "now")}
                >
                  <option value="queue">{tr("queue")}</option>
                  <option value="now">{tr("interrupt")}</option>
                </select>
                <button
                  type="submit"
                  data-group="send"
                  disabled={!allowSend}
                  className="gc-primary"
                  aria-label={tr("send")}
                >
                  {tr("send")}
                </button>
              </div>
            </form>
            {pick && (
              <fieldset className="gc-menu" aria-label={tr("mention")}>
                {group.members.map((m, index) => (
                  <button
                    key={m.id}
                    type="button"
                    data-group="target"
                    data-member={m.id}
                    data-active={index === pickIndex}
                    aria-pressed={targets.includes(m.id)}
                    onClick={() => selectTarget(m.id)}
                  >
                    @{m.name} · {modelName(m.model)}
                  </button>
                ))}
                <button
                  type="button"
                  data-group="all"
                  disabled={!allowSend}
                  onClick={() => {
                    setPick(false);
                    setAll(true);
                  }}
                >
                  {tr("all")}
                </button>
              </fieldset>
            )}
          </div>
        </main>
        <button
          type="button"
          className="gc-mask"
          data-open={drawer}
          aria-label={tr("close")}
          onClick={() => {
            setDrawer(false);
            trigger.current?.focus();
          }}
        />
        <aside className="gc-rail" data-open={drawer} aria-label={tr("members")}>
          <button
            type="button"
            data-group="members-close"
            className="gc-rail-close"
            onClick={() => {
              setDrawer(false);
              trigger.current?.focus();
            }}
          >
            {tr("close")}
          </button>
          <section>
            <div className="gc-rail-head">
              <h3>{tr("members")}</h3>
              <button type="button" disabled={blocked} onClick={onEdit}>
                {tr("edit")}
              </button>
            </div>
            {group.members.map((m) => (
              <div className="gc-member" key={m.id}>
                <div className="gc-avatar" data-tint={tint(m.id)}>
                  <Icon name="spark" size={16} />
                </div>
                <div>
                  <strong>{m.name}</strong>
                  <small>
                    {modelName(m.model)} · {tr(m.capability)}
                    {m.needsRebind && <> · {tr("rebind")}</>}
                  </small>
                  <small>{m.duty}</small>
                </div>
                <small>{tr(memberStatus(m.id))}</small>
              </div>
            ))}
          </section>
          <section>
            <div className="gc-rail-head">
              <h3>
                {tr("tasks")} {tasks.filter((t) => t.status === "done").length}/{tasks.length}
              </h3>
              <button
                type="button"
                disabled={blocked || group.mode === "discussion"}
                onClick={() => newTask()}
              >
                {tr("taskCreate")}
              </button>
            </div>
            {matchingTasks.map((item) => (
              <div className="gc-card" key={item.id} data-group="task" data-status={item.status}>
                <strong>{item.title}</strong>
                {item.proposedBy && (
                  <small className="gc-muted" data-group="proposal-source">
                    {proposalName(item)} ·{" "}
                    {tr(item.status === "draft" ? "proposalPending" : "proposal")}
                  </small>
                )}
                <small>
                  {lookup(item.member)?.name} · {tr(item.mode)} · {tr(item.status)}
                </small>
                <div className="gc-message-text">{item.text}</div>
                {item.acceptance && (
                  <small>
                    {tr("acceptance")}: {item.acceptance}
                  </small>
                )}
                {item.dependsOn.length > 0 && (
                  <div className="gc-card" data-group="task-dependencies">
                    <small>{tr("depends")}</small>
                    {item.dependsOn.map((id) => (
                      <div data-group="dependency-edge" key={id}>
                        <strong>
                          {tasks.find((v) => v.id === id)?.title ?? tr("dependencyInvalid")}
                        </strong>
                        <small className="gc-muted">{dependencyLabel(id)}</small>
                      </div>
                    ))}
                  </div>
                )}
                {item.stopRequested && <small className="gc-muted">{tr("stopRequested")}</small>}
                {item.result && <div className="gc-message-text">{item.result}</div>}
                <div className="gc-actions">
                  {item.status === "draft" && (
                    <button
                      type="button"
                      data-group="task-edit"
                      disabled={blocked || group.mode === "discussion"}
                      onClick={() => editTask(item)}
                    >
                      {tr("editTask")}
                    </button>
                  )}
                  {item.status === "draft" && (
                    <button
                      type="button"
                      data-group="task-approve"
                      disabled={blocked || group.mode === "discussion" || dependencyBlocked(item)}
                      onClick={() => {
                        setLocalError("");
                        void window.kaelvik.groupTarget(project, group.id, item.id).then(
                          (target) => setApproval({ id: item.id, target }),
                          (e) => setLocalError(String(e)),
                        );
                      }}
                    >
                      {tr("approve")}
                    </button>
                  )}
                  {item.sessionId && (
                    <button
                      type="button"
                      data-group="task-session"
                      onClick={() => item.sessionId && onSession(item.sessionId)}
                    >
                      {tr("session")}
                    </button>
                  )}
                  {item.status === "running" && (
                    <button
                      type="button"
                      disabled={blocked}
                      onClick={() => void act({ type: "stopTask", task: item.id })}
                    >
                      {tr("stopTask")}
                    </button>
                  )}
                  {item.status === "done" && !item.accepted && !item.stopRequested && (
                    <button
                      type="button"
                      data-group="task-accept"
                      disabled={blocked}
                      onClick={() => void act({ type: "accept", task: item.id })}
                    >
                      {tr("accept")}
                    </button>
                  )}
                  {item.accepted && <small>{tr("accepted")}</small>}
                </div>
              </div>
            ))}
          </section>
          <section>
            <div className="gc-rail-head">
              <h3>{tr("budget")}</h3>
              <button
                type="button"
                disabled={blocked}
                onClick={() =>
                  setChange({ kind: "budget", title: "", text: String(topic?.budget ?? 60000) })
                }
              >
                {tr("budgetChange")}
              </button>
            </div>
            <progress
              className="gc-budget"
              value={Math.min(topic?.tokens ?? 0, topic?.budget ?? 60000)}
              max={topic?.budget ?? 60000}
            />
            <small>
              {(topic?.tokens ?? 0).toLocaleString(locale)} /{" "}
              {(topic?.budget ?? 60000).toLocaleString(locale)} tokens · {topic?.automatic ?? 0}/
              {GROUP_AUTOMATIC} · {GROUP_HOPS}
            </small>
          </section>
          <section>
            <h3>{tr("history")}</h3>
            <button
              type="button"
              disabled={blocked}
              onClick={() => setChange({ kind: "topic", title: "", text: "" })}
            >
              {tr("topic")}
            </button>
            <select
              aria-label={tr("history")}
              value={group.topic}
              onChange={(e) => void act({ type: "selectTopic", topic: e.target.value })}
            >
              {group.topics.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title}
                </option>
              ))}
            </select>
            <input
              aria-label={t("group.history.currentFilter")}
              placeholder={t("group.history.currentFilter")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button type="button" data-group-history="group-open" onClick={onHistory}>
              {t("group.history.search")}
            </button>
          </section>
          <section>
            <button type="button" data-group="linked-meetings" onClick={() => setLinksOpen(true)}>
              {tr("linkedMeetings")}
            </button>
            <button type="button" data-group="audit-open" onClick={() => setAuditOpen(true)}>
              {tr("audit")}
            </button>
          </section>
          <section>
            <h3>{tr("decisions")}</h3>
            {group.decisions.map((d) => (
              <div className="gc-card" key={d.id}>
                <strong>{d.title}</strong>
                <div className="gc-message-text">{d.text}</div>
                {!d.retired && editable && (
                  <button
                    type="button"
                    onClick={() => void act({ type: "retire", decision: d.id })}
                  >
                    {tr("retire")}
                  </button>
                )}
                {d.retired && <small>{tr("retire")}</small>}
              </div>
            ))}
          </section>
          <section>
            <button type="button" data-group="meeting" onClick={previewMeeting}>
              {tr("meeting")}
            </button>
            <button type="button" disabled={blocked} onClick={() => void act({ type: "archive" })}>
              {tr("archive")}
            </button>
          </section>
        </aside>
      </div>
      {preview && (
        <Modal
          title={tr("preview")}
          close={cancel}
          footer={
            <button type="button" onClick={cancel}>
              {tr("close")}
            </button>
          }
        >
          {preview.recipients.map((v) => (
            <article className="gc-card" key={v.id}>
              <strong>
                {v.name} · {modelName(v.model)}
              </strong>
              <pre className="gc-preview">{v.material}</pre>
            </article>
          ))}
        </Modal>
      )}
      {all && (
        <Modal
          title={tr("all")}
          close={cancel}
          footer={
            <>
              <button type="button" onClick={cancel}>
                {tr("cancel")}
              </button>
              <button
                type="button"
                data-group="confirm-all"
                className="gc-primary"
                disabled={!allowSend}
                onClick={() => submit(true)}
              >
                {tr("confirm")}
              </button>
            </>
          }
        >
          <p>{tr("confirmAll")}</p>
          <p>{group.members.map((m) => m.name).join(" · ")}</p>
        </Modal>
      )}
      {task && (
        <Modal
          title={tr(editingTaskId ? "editTask" : "taskCreate")}
          close={cancel}
          footer={
            <>
              <button type="button" onClick={cancel}>
                {tr("cancel")}
              </button>
              <button
                type="button"
                data-group="task-save"
                className="gc-primary"
                disabled={busy || !task.title.trim() || !task.text.trim()}
                onClick={() =>
                  void act(
                    editingTaskId
                      ? { type: "editTask", task: editingTaskId, draft: task }
                      : { type: "task", draft: task },
                  ).then((g) => {
                    if (g) cancel();
                  })
                }
              >
                {tr(editingTaskId ? "saveChanges" : "saveTask")}
              </button>
            </>
          }
        >
          <div className="gc-fields">
            <label>
              {tr("members")}
              <select
                data-group="task-member"
                value={task.member}
                onChange={(e) => setTask({ ...task, member: e.target.value })}
              >
                {group.members.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} · {tr(v.capability)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {tr("capability")}
              <select
                data-group="task-mode"
                value={task.mode}
                onChange={(e) =>
                  setTask({ ...task, mode: e.target.value as GroupTaskDraft["mode"] })
                }
              >
                {(["read", "write", "plan", "execute"] as const).map((v) => (
                  <option
                    key={v}
                    value={v}
                    disabled={
                      taskMember?.capability === "discussion" ||
                      ((v === "write" || v === "execute") && taskMember?.capability !== "write")
                    }
                  >
                    {tr(v)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {tr("taskTitle")}
              <input
                data-group="task-title"
                value={task.title}
                onChange={(e) => setTask({ ...task, title: e.target.value })}
              />
            </label>
            <label>
              {tr("taskText")}
              <textarea
                data-group="task-text"
                value={task.text}
                onChange={(e) => setTask({ ...task, text: e.target.value })}
              />
            </label>
            <label>
              {tr("acceptance")}
              <textarea
                data-group="task-acceptance"
                value={task.acceptance}
                onChange={(e) => setTask({ ...task, acceptance: e.target.value })}
              />
            </label>
            <label>
              {tr("evidence")}
              <textarea
                data-group="task-evidence"
                value={task.evidence}
                onChange={(e) => setTask({ ...task, evidence: e.target.value })}
              />
            </label>
            <fieldset>
              <legend>{tr("depends")}</legend>
              {tasks
                .filter((v) => v.id !== editingTaskId)
                .map((v) => (
                  <label key={v.id} className="gc-inline">
                    <input
                      type="checkbox"
                      data-group="dependency-option"
                      data-task={v.id}
                      disabled={createsCycle(v.id) && !task.dependsOn.includes(v.id)}
                      checked={task.dependsOn.includes(v.id)}
                      onChange={(e) =>
                        setTask({
                          ...task,
                          dependsOn: e.target.checked
                            ? [...task.dependsOn, v.id]
                            : task.dependsOn.filter((x) => x !== v.id),
                        })
                      }
                    />
                    {v.title} - {createsCycle(v.id) ? tr("dependencyCycle") : dependencyLabel(v.id)}
                  </label>
                ))}
              {tasks.filter((v) => v.id !== editingTaskId).length === 0 && (
                <small>{tr("noDependencies")}</small>
              )}
            </fieldset>
          </div>
        </Modal>
      )}
      {approval && (
        <Modal
          title={tr("approve")}
          close={cancel}
          footer={
            <>
              <button type="button" onClick={cancel}>
                {tr("cancel")}
              </button>
              <button
                type="button"
                data-group="approve"
                className="gc-primary"
                disabled={busy || !approval.target.available}
                onClick={() =>
                  void act({ type: "approve", task: approval.id, target: approval.target }).then(
                    (g) => {
                      if (g) cancel();
                    },
                  )
                }
              >
                {tr("authorize")}
              </button>
            </>
          }
        >
          <div className="gc-card">
            <strong>{approvedTask?.title}</strong>
            {approvedTask?.proposedBy && (
              <p data-group="approval-proposal">
                {proposalName(approvedTask)} · {tr("proposalPending")}
              </p>
            )}
            <p>{tasks.find((t) => t.id === approval.id)?.text}</p>
            <p>
              {tr("acceptance")}: {tasks.find((t) => t.id === approval.id)?.acceptance}
            </p>
            <p>
              {tr("evidence")}: {tasks.find((t) => t.id === approval.id)?.evidence}
            </p>
            <p>
              {tr("model")}: {approval.target.modelName}
            </p>
            <p>
              {tr("branch")}: {approval.target.branch} · {tr("baseline")}:{" "}
              {approval.target.baseline}
            </p>
            <p>
              {tr("policy")}: {approval.target.policy} / {approval.target.approval}
            </p>
            {approvedTask && approvedTask.dependsOn.length > 0 && (
              <div data-group="approval-dependencies">
                <strong>{tr("depends")}</strong>
                {approvedTask.dependsOn.map((id) => (
                  <p key={id}>
                    {tasks.find((v) => v.id === id)?.title}: {dependencyLabel(id)}
                  </p>
                ))}
              </div>
            )}
            <p className="gc-muted">{tr("targetWarning")}</p>
          </div>
        </Modal>
      )}
      {linksOpen && (
        <Modal title={tr("linkedMeetings")} close={() => setLinksOpen(false)}>
          <GroupLinkedMeetings project={project} group={group.id} open={onOpenMeeting} />
        </Modal>
      )}
      {auditOpen && (
        <Modal title={tr("audit")} close={() => setAuditOpen(false)}>
          <GroupAudit project={project} group={group.id} />
        </Modal>
      )}
      {change && (
        <Modal
          title={tr(
            change.kind === "budget"
              ? "budgetChange"
              : change.kind === "topic"
                ? "topic"
                : change.kind === "meeting"
                  ? "meeting"
                  : "decision",
          )}
          close={cancel}
          footer={
            <>
              <button type="button" onClick={cancel}>
                {tr("cancel")}
              </button>
              <button
                type="button"
                className="gc-primary"
                disabled={busy}
                onClick={() => {
                  if (change.kind === "meeting") {
                    if (!change.source) return;
                    onMeeting(change.text.slice(0, 8000), change.source);
                    cancel();
                    return;
                  }
                  const action: GroupAction =
                    change.kind === "topic"
                      ? { type: "topic", title: change.title }
                      : change.kind === "budget"
                        ? { type: "budget", budget: Number(change.text) }
                        : {
                            type: "decision",
                            title: change.title,
                            text: change.text,
                            source: change.source || "",
                          };
                  void act(action).then((g) => {
                    if (g) cancel();
                  });
                }}
              >
                {tr("confirm")}
              </button>
            </>
          }
        >
          <div className="gc-fields">
            {(change.kind === "topic" || change.kind === "decision") && (
              <label>
                {tr(change.kind === "topic" ? "topicTitle" : "title")}
                <input
                  value={change.title}
                  onChange={(e) => setChange({ ...change, title: e.target.value })}
                />
              </label>
            )}
            {change.kind === "meeting" && <p>{tr("meetingPreview")}</p>}
            {change.kind === "budget" ? (
              <input
                type="number"
                aria-label={tr("budget")}
                min={1000}
                value={change.text}
                onChange={(e) => setChange({ ...change, text: e.target.value })}
              />
            ) : (
              change.kind !== "topic" && (
                <textarea
                  aria-label={tr("evidence")}
                  rows={10}
                  value={change.text}
                  maxLength={8000}
                  onChange={(e) => setChange({ ...change, text: e.target.value })}
                />
              )
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
