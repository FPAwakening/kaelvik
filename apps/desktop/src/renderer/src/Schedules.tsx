import { useCallback, useEffect, useState } from "react";
import type { SchedulesView, ScheduleView } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { cadenceOf, clock } from "./scheduleText.js";

type Freq = "hourly" | "daily" | "weekly" | "custom";

/** The five-field cron a preset stands for, in this machine's local time. */
function cronOf(freq: Freq, minute: number, time: string, weekday: number, custom: string): string {
  const [hour = 9, min = 0] = time.split(":").map(Number);
  if (freq === "hourly") return `${minute} * * * *`;
  if (freq === "daily") return `${min} ${hour} * * *`;
  if (freq === "weekly") return `${min} ${hour} * * ${weekday}`;
  return custom;
}

/** One timed task: what it does, when, whether it can fire, and the switch and the button to pause or drop it. */
function Item({
  item,
  said,
  when,
  onToggle,
  onRemove,
}: {
  item: ScheduleView;
  said: (cron: string) => string;
  when: (ms: number) => string;
  onToggle: (item: ScheduleView) => void;
  onRemove: (item: ScheduleView) => void;
}) {
  const t = useT();
  // A personal task fires while the desktop runs, whether its project is open
  // or not — but one whose directory is gone never fires.
  const missing = item.local && item.exists === false;
  return (
    <div
      className={`card sched-item${item.enabled ? "" : " paused"}`}
      data-state={!item.enabled ? "paused" : missing ? "missing" : "on"}
    >
      <div className="sched-main">
        <p className="sched-prompt" title={item.prompt}>
          {item.prompt}
        </p>
        <p className="sched-meta">
          <span className="sched-cadence" title={item.cron}>
            <Icon name="clock" size={12} />
            {said(item.cron)}
          </span>
          {!item.enabled ? (
            <span className="tag">{t("sched.paused")}</span>
          ) : missing ? (
            <span className="tag ask">{t("sched.missing")}</span>
          ) : (
            <span>
              {item.nextAt === null
                ? t("sched.never")
                : t("sched.next", { time: when(item.nextAt) })}
            </span>
          )}
          {item.lastAt !== null && <span>{t("sched.last", { time: when(item.lastAt) })}</span>}
          {item.creatorLogin !== undefined && (
            <span>{t("sched.by", { login: item.creatorLogin })}</span>
          )}
        </p>
      </div>
      <div className="sched-actions">
        <button
          type="button"
          className="sched-switch"
          role="switch"
          aria-checked={item.enabled}
          aria-label={t(item.enabled ? "sched.pause" : "sched.resume")}
          title={t(item.enabled ? "sched.pause" : "sched.resume")}
          onClick={() => void onToggle(item)}
        >
          <i />
        </button>
        <button
          type="button"
          className="icon-btn sched-remove"
          aria-label={t("sched.remove")}
          title={t("sched.remove")}
          onClick={() => onRemove(item)}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    </div>
  );
}

/** The schedules page: every timed task of this machine, by project, and the organization's for an administrator. */
export function Schedules() {
  const t = useT();
  const locale = useLocale();
  const [view, setView] = useState<SchedulesView>();
  const [prompt, setPrompt] = useState("");
  const [project, setProject] = useState<string>();
  const [freq, setFreq] = useState<Freq>("daily");
  const [minute, setMinute] = useState(0);
  const [time, setTime] = useState("09:00");
  const [weekday, setWeekday] = useState(1);
  const [custom, setCustom] = useState("0 9 * * 1-5");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => void window.kaelvik.schedules().then(setView), []);
  // Next and last times move on their own, and projects open and close elsewhere.
  useEffect(() => {
    reload();
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [reload]);

  const when = (ms: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
      new Date(ms),
    );
  const weekdayName = (dow: number) =>
    new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(2024, 0, 7 + dow));
  /** A cron as a person would say it; the expression itself when it is not one of the simple shapes. */
  const said = (cron: string) => {
    const cadence = cadenceOf(cron);
    if (cadence.kind === "hourly") return t("sched.said.hourly", { minute: cadence.minute });
    if (cadence.kind === "custom") return cron;
    const at = clock(cadence.hour, cadence.minute);
    if (cadence.kind === "daily") return t("sched.said.daily", { time: at });
    if (cadence.kind === "weekdays") return t("sched.said.weekdays", { time: at });
    return t("sched.said.weekly", { day: weekdayName(cadence.weekday), time: at });
  };

  const org = view?.mode === "org";
  const projects = view?.projects ?? [];
  // The project a new task goes to: the one picked, else this window's, else the first there is.
  const target =
    projects.find((each) => each.path === project)?.path ?? view?.current ?? projects[0]?.path;
  const cron = cronOf(freq, minute, time, weekday, custom);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await window.kaelvik.createSchedule({
        prompt,
        cron,
        ...(org || target === undefined ? {} : { project: target }),
      });
      if (!result.ok) setError(result.message ?? "");
      else {
        setPrompt("");
        reload();
      }
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (item: ScheduleView) => {
    const result = await window.kaelvik.setScheduleEnabled(item.id, !item.enabled);
    if (result.ok) reload();
    else setError(result.message ?? "");
  };
  const remove = async (item: ScheduleView) => {
    if (!window.confirm(t("sched.remove.ask"))) return;
    const result = await window.kaelvik.removeSchedule(item.id);
    if (result.ok) reload();
    else setError(result.message ?? "");
  };

  // One group per place a task runs: the organization's runner first, then each project.
  const groups = new Map<string, { title: string; org: boolean; items: ScheduleView[] }>();
  for (const item of view?.schedules ?? []) {
    const key = item.local ? `local:${item.project ?? ""}` : "org";
    const group = groups.get(key) ?? { title: item.projectName ?? "", org: !item.local, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }

  return (
    <section className="view on schedules">
      <div className="wrap">
        <div className="row">
          <h1>{t("sched.title")}</h1>
        </div>
        <p className="sub">{t("sched.subtitle")}</p>

        <div className="card sched-new">
          <h5>{t("sched.new")}</h5>
          <textarea
            rows={3}
            value={prompt}
            placeholder={t("sched.prompt")}
            aria-label={t("sched.prompt")}
            onChange={(event) => setPrompt(event.target.value)}
          />
          <div className="sched-fields">
            <div className="sched-field">
              <span>{t("sched.project")}</span>
              {org ? (
                <span className="sched-fixed">{t("sched.project.org")}</span>
              ) : (
                <select
                  className="sched-project"
                  aria-label={t("sched.project")}
                  value={target ?? ""}
                  disabled={projects.length === 0}
                  onChange={(event) => setProject(event.target.value)}
                >
                  {projects.length === 0 && <option value="">{t("sched.project.none")}</option>}
                  {projects.map((each) => (
                    <option key={each.path} value={each.path} title={each.path}>
                      {each.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <label className="sched-field">
              <span>{t("sched.freq")}</span>
              <select
                className="sched-freq"
                value={freq}
                onChange={(event) => setFreq(event.target.value as Freq)}
              >
                <option value="hourly">{t("sched.freq.hourly")}</option>
                <option value="daily">{t("sched.freq.daily")}</option>
                <option value="weekly">{t("sched.freq.weekly")}</option>
                <option value="custom">{t("sched.freq.custom")}</option>
              </select>
            </label>
            {freq === "hourly" && (
              <label className="sched-field">
                <span>{t("sched.at.minute")}</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={minute}
                  onChange={(event) =>
                    setMinute(Math.max(0, Math.min(59, Number(event.target.value) || 0)))
                  }
                />
              </label>
            )}
            {freq === "weekly" && (
              <label className="sched-field">
                <span>{t("sched.at.weekday")}</span>
                <select
                  value={weekday}
                  onChange={(event) => setWeekday(Number(event.target.value))}
                >
                  {[1, 2, 3, 4, 5, 6, 0].map((dow) => (
                    <option key={dow} value={dow}>
                      {weekdayName(dow)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(freq === "daily" || freq === "weekly") && (
              <label className="sched-field">
                <span>{t("sched.at.time")}</span>
                <input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
              </label>
            )}
            {freq === "custom" && (
              <label className="sched-field grow">
                <span>{t("sched.cron")}</span>
                <input
                  type="text"
                  className="sched-cron"
                  value={custom}
                  placeholder="0 9 * * 1-5"
                  title={t("sched.cron.hint")}
                  onChange={(event) => setCustom(event.target.value)}
                />
              </label>
            )}
            <button
              type="button"
              className="btn primary sched-add"
              disabled={busy || prompt.trim() === "" || (!org && target === undefined)}
              onClick={() => void submit()}
            >
              {t("sched.add")}
            </button>
          </div>
          <p className="sub sched-note">
            {freq === "custom" ? t("sched.cron.hint") : said(cron)}
            {" · "}
            {t(org ? "sched.org.note" : "sched.local.note")}
          </p>
          {error !== undefined && error !== "" && <p className="sub sched-error">{error}</p>}
        </div>

        {view?.error !== undefined && <p className="sub sched-error">{view.error}</p>}
        {view !== undefined && view.schedules.length === 0 && (
          <div className="card sched-empty">
            <Icon name="clock" size={22} />
            <p>{t("sched.empty")}</p>
          </div>
        )}
        {[...groups.entries()].map(([key, group]) => (
          <div className="sched-group" key={key}>
            <h6>
              <Icon name={group.org ? "globe" : "folder"} size={13} />
              <span className="clip" title={group.items[0]?.project}>
                {group.title}
              </span>
              {group.org && <span className="tag">{t("sched.tag.org")}</span>}
              <span className="sched-count">{group.items.length}</span>
            </h6>
            {group.items.map((item) => (
              <Item
                key={item.id}
                item={item}
                said={said}
                when={when}
                onToggle={(one) => void toggle(one)}
                onRemove={(one) => void remove(one)}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
