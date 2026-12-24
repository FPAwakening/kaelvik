import { useCallback, useEffect, useRef, useState } from "react";
import {
  budgetFor,
  type GroupMeetingReturn,
  type Meeting,
  type MeetingAction,
  type MeetingContext,
  type MeetingView,
} from "../../meetings.js";
import type { AppInfo } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { MeetingOutcome } from "./MeetingOutcome.js";
import { RoundsSelect } from "./MeetingParts.js";
import { MeetingRoom } from "./MeetingRoom.js";
import { MeetingSetup } from "./MeetingSetup.js";
import "./styles/meetings.css";

interface Props {
  info: AppInfo;
  /** The conversation to land on the meeting of, or to discuss. */
  fromSession?: string | undefined;
  discuss?: boolean | undefined;
  groupSource?: { group: string; topic: string; text: string } | undefined;
  meetingId?: string | undefined;
  onGroupReturn?: ((result: GroupMeetingReturn) => void) | undefined;
  onProject: () => void;
  onSession: (id: string) => void;
  onSettings: () => void;
}

export interface MeetingProps {
  meeting: Meeting;
  view: MeetingView;
  busy: boolean;
  act: (action: MeetingAction, base?: Meeting) => Promise<Meeting | undefined>;
  back: () => void;
}

const empty = (view: MeetingView, scene: string, material = ""): Meeting => ({
  id: "",
  revision: 0,
  updated: 0,
  status: "draft",
  phase: "idle",
  round: 0,
  speeches: [],
  pending: [],
  skipped: [],
  notes: [],
  summary: "",
  tasks: [],
  tokens: 0,
  calls: 0,
  error: "",
  title: "",
  scene,
  host: view.main || view.models[0]?.id || "",
  seats: [],
  rounds: 3,
  automatic: true,
  budget: budgetFor(material),
  blind: true,
  material,
});

export function Meetings(props: Props) {
  const t = useT();
  if (!props.info.workspace)
    return (
      <section className="view on meetings">
        <div className="mt-content">
          <h1>{t("meet.title")}</h1>
          <button className="mt-primary" type="button" onClick={props.onProject}>
            <Icon name="folder" />
            {t("home.quick.open")}
          </button>
        </div>
      </section>
    );
  return <Workspace {...props} project={props.info.workspace} key={props.info.workspace} />;
}

function Workspace({
  project,
  onSession,
  onSettings,
  onProject,
  fromSession,
  groupSource,
  meetingId,
  onGroupReturn,
  discuss,
}: Props & { project: string }) {
  const t = useT();
  const [view, setView] = useState<MeetingView>();
  const [meeting, setMeeting] = useState<Meeting>();
  const [manual, setManual] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const saving = useRef<Promise<Meeting> | undefined>(undefined);
  const generation = useRef(0);
  const origin = useRef(discuss ? undefined : fromSession);
  const linkedMeeting = useRef(meetingId);
  const pendingGroup = useRef(groupSource);
  const [context, setContext] = useState<MeetingContext | undefined>(
    groupSource ? { text: groupSource.text, turns: 0, omitted: 0, masked: 0 } : undefined,
  );
  const [gathering, setGathering] = useState(discuss === true && !!fromSession);
  useEffect(() => {
    if (!discuss || !fromSession) return;
    let current = true;
    void window.kaelvik
      .meetingContext(project, fromSession)
      .then(
        (found) => {
          if (current) setContext(found);
        },
        (reason) => {
          if (current) setError(String(reason));
        },
      )
      .finally(() => {
        if (current) setGathering(false);
      });
    return () => {
      current = false;
    };
  }, [discuss, fromSession, project]);
  const [review, setReview] = useState<number>();
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    const token = ++generation.current;
    try {
      const snapshot = await window.kaelvik.meetingView(project);
      if (token !== generation.current) return;
      setView(snapshot);
      const source = origin.current;
      const direct = linkedMeeting.current;
      origin.current = undefined;
      linkedMeeting.current = undefined;
      setMeeting((current) => {
        if (direct) return snapshot.meetings.find((m) => m.id === direct);
        if (source)
          return snapshot.meetings.find((m) => m.tasks.some((task) => task.sessionId === source));
        const latest = snapshot.meetings.find((m) => m.id === current?.id);
        return current &&
          latest &&
          (latest.revision > current.revision ||
            (latest.revision === current.revision && latest.status === "running"))
          ? latest
          : current;
      });
    } catch (reason) {
      if (token === generation.current) setError(String(reason));
    }
  }, [project]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const ready = !!view;
  useEffect(() => {
    if (!ready) return;
    const timer = setInterval(() => void refresh(), meeting?.status === "running" ? 280 : 3000);
    return () => clearInterval(timer);
  }, [ready, refresh, meeting?.status]);

  const open = (m?: Meeting, isManual = false) => {
    setError("");
    setReview(undefined);
    setManual(isManual);
    setMeeting(m);
    if (!m || m.id) pendingGroup.current = undefined;
    if (m) setContext(undefined);
  };
  const act = async (action: MeetingAction, base = meeting): Promise<Meeting | undefined> => {
    if (!base) return;
    if (action.type === "compose") {
      const write = window.kaelvik.meeting({
        ...action,
        id: base.id,
        revision: base.revision,
        project,
      });
      saving.current = write;
      try {
        const saved = await write;
        setMeeting((current) =>
          current?.id === saved.id && current.revision < saved.revision ? saved : current,
        );
        return saved;
      } catch (reason) {
        setError(String(reason));
        return;
      } finally {
        if (saving.current === write) saving.current = undefined;
      }
    }
    if (inFlight.current) return;
    inFlight.current = true;
    generation.current++;
    setBusy(true);
    setError("");
    try {
      const draft = await saving.current;
      const group = !base.id ? pendingGroup.current : undefined;
      const result = await window.kaelvik.meeting({
        ...action,
        id: base.id,
        revision: draft?.id === base.id ? Math.max(base.revision, draft.revision) : base.revision,
        project,
        ...(group ? { groupSource: { group: group.group, topic: group.topic } } : {}),
      });
      if (group) pendingGroup.current = undefined;
      const deleted = action.type === "delete";
      setView(
        (old) =>
          old && {
            ...old,
            meetings: [
              ...(deleted ? [] : [result]),
              ...old.meetings.filter((m) => m.id !== result.id),
            ],
          },
      );
      setMeeting(deleted ? undefined : result);
      return result;
    } catch (reason) {
      setError(String(reason));
      return;
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  };
  const name = project.split(/[\\/]/).filter(Boolean).pop() ?? project;
  const back = () => {
    open();
    void refresh();
  };
  const props = meeting && view ? { meeting, view, busy, act, back } : null;
  return (
    <section className="view on meetings" aria-busy={busy}>
      {(error || meeting?.error) && (
        <div className="mt-alert" role="alert">
          <Icon name="warn" />
          <span>{error || meeting?.error}</span>
          {error && (
            <button
              type="button"
              onClick={() => {
                setError("");
                void refresh();
              }}
            >
              <Icon name="refresh" />
              {t("meet.retry")}
            </button>
          )}
        </div>
      )}
      {!view ? (
        <div className="mt-content">{!error && t("common.loading")}</div>
      ) : !props ? (
        <Library
          name={name}
          view={view}
          onSettings={onSettings}
          onProject={onProject}
          open={open}
          busy={busy || gathering}
          context={context}
          linkedFromGroup={!!pendingGroup.current}
          onContext={setContext}
          start={(scene, material, rounds, budget) => {
            const base = { ...empty(view, scene, material), rounds, budget };
            void act({ type: "recommend", draft: base, fill: false, start: true }, base).then(
              (started) => {
                if (started) setContext(undefined);
              },
            );
          }}
        />
      ) : props.meeting.status === "draft" || props.meeting.phase === "recommend" ? (
        <MeetingSetup {...props} manual={manual} project={name} onSettings={onSettings} />
      ) : props.meeting.status === "finished" && review === undefined ? (
        <MeetingOutcome
          {...props}
          onSession={onSession}
          project={name}
          review={setReview}
          onGroupReturn={onGroupReturn}
          previewGroupMinutes={(revision, edited) =>
            window.kaelvik.meetingGroupMinutesPreview(project, props.meeting.id, revision, edited)
          }
          returnGroupMinutes={async (revision, edited) =>
            window.kaelvik.meetingGroupReturn(project, props.meeting.id, revision, edited)
          }
          reopen={() => {
            const source = props.meeting;
            open(
              {
                ...empty(view, ""),
                title: `${t("meet.follow")} · ${source.title}`.slice(0, 128),
                seats: source.seats,
                host: source.host,
                blind: source.blind,
                budget: source.budget,
                rounds: source.rounds,
                material: source.summary,
              },
              true,
            );
          }}
        />
      ) : (
        <MeetingRoom
          key={props.meeting.id}
          {...props}
          project={name}
          anchor={review ?? 0}
          closeReview={() => setReview(undefined)}
        />
      )}
    </section>
  );
}

function Library({
  view,
  name,
  onSettings,
  onProject,
  open,
  busy,
  context,
  linkedFromGroup,
  onContext,
  start,
}: {
  view: MeetingView;
  name: string;
  onSettings: () => void;
  onProject: () => void;
  open: (m: Meeting) => void;
  busy: boolean;
  context: MeetingContext | undefined;
  linkedFromGroup: boolean;
  onContext: (context: MeetingContext | undefined) => void;
  start: (scene: string, material: string, rounds: number, budget: number) => void;
}) {
  const material = context?.text.trim() ?? "";
  const [rounds, setRounds] = useState(3);
  /** Unset until the person types a limit: until then it follows the rounds and the excerpt. */
  const [limit, setLimit] = useState<number>();
  const budget = limit ?? budgetFor(material, rounds);
  const fits = Number.isInteger(budget) && budget >= 1000 && budget <= 2_000_000;
  const t = useT();
  const locale = useLocale();
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [scene, setScene] = useState("");
  const list = view.meetings.filter((m) =>
    [m.title, m.scene, m.summary].some((value) =>
      value.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
    ),
  );
  const pendingTask = (m: Meeting) =>
    m.tasks.find((task) => ["review", "unknown", "failed", "running"].includes(task.status)) ??
    m.tasks.find(
      (task) =>
        task.status === "done" &&
        !task.accepted &&
        m.tasks.some((other) => other.dependsOn === task.id),
    ) ??
    m.tasks.find((task) => task.status === "draft" && task.mode !== "save");
  const state = (m: Meeting) =>
    m.status === "draft"
      ? "draft"
      : m.status === "finished" && !pendingTask(m)
        ? "finished"
        : "pending";
  const statusText = (m: Meeting) => {
    const task = pendingTask(m);
    if (task) return t(`meet.task.${task.status}`);
    switch (m.status) {
      case "waiting":
        return m.closing
          ? t("meet.drafting")
          : t(m.round >= m.rounds ? "meet.final" : "meet.waiting");
      case "running":
        return m.phase === "summary"
          ? t("meet.organizing")
          : m.phase === "answer"
            ? t("meet.responding")
            : m.round
              ? `${t("app.state.running")} · ${m.round}/${Math.max(m.round, m.rounds)}`
              : t("app.state.running");
      case "paused":
        return t("sched.paused");
      case "finished":
        return t("job.ended");
      case "draft":
        return t("meet.draft");
    }
  };
  const visible = filter === "all" ? list : list.filter((m) => state(m) === filter);
  return (
    <div className="mt-scroll">
      <div className="mt-content mt-library">
        <div className="mt-line">
          <h1>{t("meet.title")}</h1>
          <button className="mt-project" type="button" onClick={onProject}>
            <Icon name="folder" />
            <span className="clip">{name}</span>
            <Icon name="down" />
          </button>
        </div>
        <div className="mt-card mt-prompt">
          <h3>
            <Icon name="spark" size={18} />
            {t("meet.ask")}
          </h3>
          <textarea
            rows={2}
            maxLength={12000}
            aria-label={t("meet.scene")}
            value={scene}
            onChange={(e) => setScene(e.target.value)}
            placeholder={t("meet.hint")}
          />
          {linkedFromGroup && (
            <small className="mt-pill" data-meet="group-origin">
              {t("group.ui.fromGroup")}
            </small>
          )}
          {context && (
            <div className="mt-context" data-meet="context">
              <div className="mt-line">
                <strong className="mt-grow clip">{t("meet.context")}</strong>
                <button
                  type="button"
                  className="mt-text"
                  data-meet="context-remove"
                  onClick={() => onContext(undefined)}
                >
                  <Icon name="x" />
                  {t("meet.contextRemove")}
                </button>
              </div>
              <textarea
                rows={6}
                maxLength={50000}
                data-meet="context-text"
                aria-label={t("meet.context")}
                value={context.text}
                onChange={(e) => onContext({ ...context, text: e.target.value })}
              />
              <small>
                {t(context.turns ? "meet.contextHint" : "meet.contextEmpty", {
                  count: context.turns,
                })}
                {context.omitted > 0 && ` ${t("meet.contextOmitted", { count: context.omitted })}`}
                {context.masked > 0 && ` ${t("meet.contextMasked", { count: context.masked })}`}
              </small>
            </div>
          )}
          {view.models.length === 1 && (
            <small data-meet="one-model">
              <Icon name="warn" />
              {t("meet.onlyModel")}
            </small>
          )}
          <div className="mt-line mt-start-options">
            <label htmlFor="mt-start-rounds">
              {t("meet.rounds")}
              <RoundsSelect
                id="mt-start-rounds"
                value={rounds}
                onChange={setRounds}
                disabled={busy}
              />
            </label>
            <label>
              {t("meet.budget")}
              <input
                type="number"
                data-meet="start-budget"
                min="1000"
                max="2000000"
                step="1000"
                value={budget || ""}
                disabled={busy}
                aria-invalid={!fits}
                onChange={(e) => setLimit(Number(e.target.value))}
              />
            </label>
          </div>
          <div className="mt-line">
            <small className="mt-grow">
              <Icon name="lock" />
              {t("meet.startHint", { rounds, tokens: budget.toLocaleString() })}
            </small>
            {view.models.length === 0 ? (
              <button type="button" onClick={onSettings}>
                {t("set.model.add")}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-meet="new"
                  disabled={busy}
                  onClick={() =>
                    open({
                      ...empty(view, scene, material),
                      rounds,
                      budget: fits ? budget : budgetFor(material, rounds),
                    })
                  }
                >
                  <Icon name="sliders" />
                  {t("meet.custom")}
                </button>
                <button
                  className="mt-primary"
                  type="button"
                  data-meet="direct"
                  disabled={!scene.trim() || busy || !view.main || !fits}
                  onClick={() => start(scene, material, rounds, budget)}
                >
                  <Icon name="right" />
                  {t("meet.start")}
                </button>
              </>
            )}
          </div>
        </div>
        <div className="mt-line">
          <h2>{t("meet.project")}</h2>
          <small className="mt-grow">{view.meetings.length}</small>
          <input
            type="search"
            aria-label={t("meet.find")}
            placeholder={t("meet.find")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="mt-tabs">
          {(
            [
              ["all", "insights.range.all"],
              ["pending", "meet.pending"],
              ["draft", "meet.draft"],
              ["finished", "job.ended"],
            ] as const
          ).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {t(label)} {key !== "all" && list.filter((m) => state(m) === key).length}
            </button>
          ))}
        </div>
        {visible.length === 0 ? (
          <p className="mt-empty">{t("meet.empty")}</p>
        ) : (
          <>
            <div className="mt-entry mt-muted">
              <span>{t("meet.topic")}</span>
              <span>{t("meet.status")}</span>
              <span>{t("meet.participants")}</span>
              <span>{t("meet.updated")}</span>
            </div>
            {visible.map((m) => (
              <button
                key={m.id}
                type="button"
                data-meet="row"
                className="mt-entry"
                onClick={() => open(m)}
              >
                <span className="mt-title">
                  <Icon
                    name={
                      state(m) === "draft" ? "pen" : m.status === "finished" ? "archive" : "chat"
                    }
                  />
                  <strong className="clip">{m.title || m.scene || t("meet.new")}</strong>
                </span>
                <span
                  className={`mt-pill ${state(m) === "finished" ? "ok" : state(m) === "pending" ? "pending" : ""}`}
                >
                  {statusText(m)}
                </span>
                <small>
                  {t("meet.counts", {
                    seats: m.seats.length,
                    models: new Set(m.seats.map((s) => s.model).filter(Boolean)).size,
                  })}
                </small>
                <small>
                  {new Date(m.updated).toLocaleString(locale, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </small>
                <Icon name="right" />
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
