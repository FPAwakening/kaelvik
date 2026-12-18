import type { Translate } from "@kaelvik/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectOverview } from "../../shared.js";
import { useT } from "./i18n.js";
import { Backdrop } from "./ui.js";

/** Long project names stay recognizable: both their beginning and end survive. */
export function middleClip(text: string, max = 24): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const room = max - 1;
  const head = Math.ceil(room / 2);
  const tail = Math.floor(room / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/** "3 分钟前", "昨天"…: how long ago a project was last opened. */
export function ago(t: Translate, time: number | undefined, now = Date.now()): string {
  if (time === undefined) return "";
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return t("pjs.just");
  if (minutes < 60) return t("pjs.minAgo", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("pjs.hrAgo", { n: hours });
  const days = Math.floor(hours / 24);
  return days === 1 ? t("pjs.yesterday") : t("pjs.dayAgo", { n: days });
}

/** The projects a query finds, best first: name matches before path matches, then most recently opened. */
export function rankProjects(
  projects: readonly ProjectOverview[],
  query: string,
): ProjectOverview[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const score = (project: ProjectOverview) => {
    const name = project.name.toLowerCase();
    const path = project.path.toLowerCase();
    if (!terms.every((term) => name.includes(term) || path.includes(term))) return -1;
    // A name that is the query beats one that starts with it, which beats one that contains it.
    return terms.reduce(
      (sum, term) =>
        sum + (name === term ? 3 : name.startsWith(term) ? 2 : name.includes(term) ? 1 : 0),
      0,
    );
  };
  return projects
    .map((project) => ({ project, score: score(project) }))
    .filter((entry) => entry.score >= 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.project.seen ?? 0) - (a.project.seen ?? 0) ||
        a.project.name.localeCompare(b.project.name),
    )
    .map((entry) => entry.project);
}

/**
 * Ctrl/⌘+O: the one place to reach a project. Type part of its name or path; Enter opens it
 * here, Ctrl/⌘+Enter in a new window; the last row adds a directory to the list.
 */
export function ProjectSwitcher({
  projects,
  current,
  fresh = false,
  onOpen,
  onSpawn,
  onAdd,
  onClose,
}: {
  projects: readonly ProjectOverview[];
  current: string | null;
  /** Picking a project starts a fresh conversation in it rather than showing the last one. */
  fresh?: boolean;
  onOpen: (path: string) => void;
  onSpawn: (path: string) => void;
  onAdd: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => rankProjects(projects, query), [projects, query]);
  /** The rows: every match, then 添加项目目录…. */
  const count = matches.length + 1;
  useEffect(() => {
    list.current?.querySelector(`[data-index="${pick}"]`)?.scrollIntoView({ block: "nearest" });
  }, [pick]);
  const choose = (index: number, elsewhere: boolean) => {
    const project = matches[index];
    onClose();
    if (project === undefined) onAdd();
    else if (elsewhere) onSpawn(project.path);
    else onOpen(project.path);
  };
  return (
    <Backdrop
      back="palette-back"
      className="palette switcher"
      label={t(fresh ? "pjs.fresh" : "pjs.title")}
      onClose={onClose}
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the switcher exists to be typed into
        autoFocus
        value={query}
        placeholder={t(fresh ? "pjs.ph.fresh" : "pjs.ph")}
        aria-label={t("pjs.search")}
        onChange={(event) => {
          setQuery(event.target.value);
          setPick(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setPick((value) => Math.min(value + 1, count - 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setPick((value) => Math.max(value - 1, 0));
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            choose(pick, event.ctrlKey || event.metaKey);
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <div className="palette-list" ref={list} role="listbox">
        {matches.length === 0 && query.trim() !== "" && (
          <p className="sub">{t("pjs.none", { q: query.trim() })}</p>
        )}
        {matches.map((project, index) => {
          const running = project.sessions.filter((item) => item.state === "running").length;
          const waiting = project.sessions.filter((item) => item.state === "waiting").length;
          return (
            <button
              type="button"
              role="option"
              aria-selected={index === pick}
              key={project.path}
              data-index={index}
              disabled={!project.exists}
              className={index === pick ? "on project-option" : "project-option"}
              title={project.exists ? project.path : t("pjs.gone", { path: project.path })}
              onMouseEnter={() => setPick(index)}
              onClick={(event) => choose(index, event.ctrlKey || event.metaKey)}
            >
              <span className="project-option-main">
                <b className="clip">{middleClip(project.name)}</b>
                <small className="clip">{project.path}</small>
              </span>
              {project.path === current && <span className="tag">{t("pjs.current")}</span>}
              {project.elsewhere === true && <span className="tag">{t("pjs.elsewhere")}</span>}
              {running > 0 && (
                <span className="dot-count running">{t("pjs.running", { n: running })}</span>
              )}
              {waiting > 0 && (
                <span className="dot-count waiting">{t("pjs.waiting", { n: waiting })}</span>
              )}
              {project.seen !== undefined && <kbd>{ago(t, project.seen)}</kbd>}
            </button>
          );
        })}
        <button
          type="button"
          role="option"
          aria-selected={pick === matches.length}
          data-index={matches.length}
          className={pick === matches.length ? "on add-project" : "add-project"}
          onMouseEnter={() => setPick(matches.length)}
          onClick={() => choose(matches.length, false)}
        >
          <span className="tag">＋</span>
          <span className="clip">{t("pjs.add")}</span>
        </button>
      </div>
    </Backdrop>
  );
}
