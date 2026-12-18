import type { MessageKey } from "@kaelvik/i18n";
import { useEffect, useState } from "react";
import type { HookView } from "../../shared.js";
import { useT } from "./i18n.js";
import { PickSelect } from "./PickMenu.js";

const EVENT_LABEL: Record<HookView["event"], MessageKey> = {
  before_tool: "hook.event.before",
  after_tool: "hook.event.after",
  stop: "hook.event.stop",
  prompt: "hook.event.prompt",
  session_start: "hook.event.sessionStart",
  pre_compact: "hook.event.preCompact",
  subagent_stop: "hook.event.subagentStop",
};

/** Tool hooks pattern-match a tool name; event hooks have nothing to match. */
const TOOL_EVENTS = new Set(["before_tool", "after_tool"]);

/** The person's own hooks as a form instead of a hand-written `hooks.json`. */
export function Hooks() {
  const t = useT();
  const [own, setOwn] = useState<HookView[]>([]);
  const [org, setOrg] = useState<HookView[]>([]);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();

  useEffect(() => {
    void window.kaelvik.hooks().then((loaded) => {
      setOwn(loaded.own);
      setOrg(loaded.org);
    });
  }, []);

  const change = (index: number, patch: Partial<HookView>) => {
    setOwn(own.map((hook, at) => (at === index ? { ...hook, ...patch } : hook)));
    setDirty(true);
    setNotice(undefined);
  };

  const save = async () => {
    const problem = await window.kaelvik.saveHooks(own);
    setNotice(
      problem === undefined ? { ok: true, text: t("verify.saved") } : { ok: false, text: problem },
    );
    if (problem === undefined) setDirty(false);
  };

  return (
    <div className="hooks">
      {org.length > 0 && <p className="sub warn">{t("hook.orgWarn", { n: org.length })}</p>}
      {own.map((hook, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited and removed by position
        <div className="card model" key={`hook-${index}`}>
          <div className="grid">
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption rows in this grid pair text with a PickSelect button, not a form control */}
            <label>
              {t("hook.when")}
              <PickSelect
                ariaLabel={t("hook.when")}
                value={hook.event}
                options={(Object.keys(EVENT_LABEL) as HookView["event"][]).map((event) => ({
                  id: event,
                  label: t(EVENT_LABEL[event]),
                }))}
                onPick={(id) => change(index, { event: id as HookView["event"] })}
              />
            </label>
            <label>
              {t("hook.match")}
              <input
                value={hook.match ?? ""}
                placeholder={t("hook.match.ph")}
                disabled={!TOOL_EVENTS.has(hook.event)}
                onChange={(event) => change(index, { match: event.target.value })}
              />
            </label>
            <label className="wide">
              {t("hook.command")}
              <input
                value={hook.command}
                placeholder={t("hook.command.ph")}
                onChange={(event) => change(index, { command: event.target.value })}
              />
            </label>
          </div>
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                setOwn(own.filter((_, at) => at !== index));
                setDirty(true);
              }}
            >
              {t("common.delete")}
            </button>
          </div>
        </div>
      ))}
      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setOwn([...own, { event: "before_tool", command: "" }]);
            setDirty(true);
          }}
        >
          {t("hook.add")}
        </button>
        <button type="button" className="btn primary" disabled={!dirty} onClick={() => void save()}>
          {t("hook.save")}
        </button>
        {notice !== undefined && (
          <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
        )}
      </div>
    </div>
  );
}
