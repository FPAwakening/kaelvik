/**
 * The skills / commands / specialists settings group: lists the person's
 * extensions, edits one in place and saves it through the main process.
 * Owns all of its state; the page only tells it whether it is visible.
 */

import type { MessageKey } from "@kaelvik/i18n";
import { useEffect, useState } from "react";
import type { ExtensionInput, ExtensionItem } from "../../shared.js";
import { useT } from "./i18n.js";
import { PickSelect } from "./PickMenu.js";
import { Tip } from "./Settings.js";
import { SkillAuthoring } from "./SkillAuthoring.js";

const KIND_NAME: Record<"skill" | "command" | "agent", MessageKey> = {
  skill: "set.kind.skill",
  command: "set.kind.command",
  agent: "set.kind.agent",
};

export function SkillSettings({ hidden }: { hidden: boolean }) {
  const t = useT();
  const [extensions, setExtensions] = useState<ExtensionItem[]>([]);
  const [editing, setEditing] = useState<ExtensionInput | undefined>();
  const [demo, setDemo] = useState(false);
  const [extProblem, setExtProblem] = useState<string>();
  useEffect(() => {
    void window.kaelvik.extensions().then(setExtensions);
  }, []);

  const saveExtension = async () => {
    if (editing === undefined) return;
    const result = await window.kaelvik.saveExtension(editing);
    if (typeof result === "string") {
      setExtProblem(result);
      return;
    }
    setExtensions(result);
    setEditing(undefined);
    setExtProblem(undefined);
  };

  const editExtension = (item: ExtensionItem) => {
    setDemo(false);
    setEditing({
      kind: item.kind,
      scope: item.scope,
      name: item.name,
      description: item.description,
      body: item.body,
      previous: { name: item.name, dir: item.dir },
      ...(item.tools === undefined ? {} : { tools: item.tools }),
    });
    setExtProblem(undefined);
  };

  const startExample = () => {
    const names = new Set(extensions.map((item) => item.name.toLowerCase()));
    let name = "meeting-notes";
    for (let i = 2; names.has(name); i++) name = `meeting-notes-${i}`;
    setEditing({
      kind: "skill",
      scope: "project",
      name,
      description: t("set.skillSource.demoDescription"),
      body: t("set.skillSource.demoBody"),
    });
    setDemo(true);
    setExtProblem(undefined);
  };

  return (
    <section className="set-group" data-group="skills" data-category="skills" hidden={hidden}>
      <h4>
        {t("set.skills.h4")}
        <Tip>
          {t("set.skills.tip.a")}
          <code>{`.kaelvik/skills/${t("set.ext.name")}/SKILL.md`}</code>
          {t("set.skills.tip.b")}
          <code>{`/${t("set.ext.name")}`}</code>
          {t("set.skills.tip.c")}
          <code>$ARGUMENTS</code>
          {t("set.skills.tip.d")}
        </Tip>
      </h4>
      {(["skill", "command", "agent"] as const).map((kind) => (
        <div className="ext-group" key={kind}>
          <h5>{t(KIND_NAME[kind])}</h5>
          {extensions
            .filter((item) => item.kind === kind)
            .map((item) => (
              <div className="ext-row" key={`${item.dir}-${item.name}`}>
                <code>{kind === "command" ? `/${item.name}` : item.name}</code>
                {kind === "agent" && (
                  <span className="sub">
                    {item.tools !== undefined && item.tools !== ""
                      ? t("set.ext.tools", { tools: item.tools })
                      : t("set.ext.tools.ro")}
                  </span>
                )}
                <span className="pill">
                  {item.scope === "project" ? t("set.scope.project") : t("set.scope.global")}
                </span>
                <span className="sub ext-desc">{item.description}</span>
                <button type="button" className="btn" onClick={() => editExtension(item)}>
                  {t("common.edit")}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void window.kaelvik
                      .deleteExtension({ kind: item.kind, name: item.name, dir: item.dir })
                      .then(setExtensions)
                  }
                >
                  {t("common.delete")}
                </button>
              </div>
            ))}
          {editing !== undefined && editing.kind === kind ? (
            <div className="card model">
              <div className="grid">
                <label>
                  {t("common.name")}
                  <input
                    value={editing.name}
                    placeholder={
                      kind === "skill"
                        ? t("set.ext.name.ph.skill")
                        : kind === "agent"
                          ? t("set.ext.name.ph.agent")
                          : t("set.ext.name.ph.command")
                    }
                    onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                  />
                </label>
                {/* biome-ignore lint/a11y/noLabelWithoutControl: the caption pairs with a PickSelect button, not a form control */}
                <label>
                  {t("set.ext.scope")}
                  <PickSelect
                    ariaLabel={t("set.ext.scope")}
                    value={editing.scope}
                    options={[
                      { id: "project", label: t("set.scope.project") },
                      { id: "personal", label: t("set.scope.global") },
                    ]}
                    onPick={(id) =>
                      setEditing({
                        ...editing,
                        scope: id as ExtensionInput["scope"],
                      })
                    }
                  />
                </label>
                <label className="wide">
                  {t("set.ext.desc")}
                  <input
                    value={editing.description}
                    placeholder={
                      kind === "skill"
                        ? t("set.ext.desc.ph.skill")
                        : kind === "agent"
                          ? t("set.ext.desc.ph.agent")
                          : t("set.ext.desc.ph.command")
                    }
                    onChange={(event) =>
                      setEditing({ ...editing, description: event.target.value })
                    }
                  />
                </label>
                <label className="wide">
                  {t("set.ext.body")}
                  <textarea
                    rows={8}
                    value={editing.body}
                    placeholder={
                      kind === "skill"
                        ? t("set.ext.body.ph.skill")
                        : kind === "agent"
                          ? t("set.ext.body.ph.agent")
                          : t("set.ext.body.ph.command")
                    }
                    onChange={(event) => setEditing({ ...editing, body: event.target.value })}
                  />
                </label>
                {kind === "agent" && (
                  <label className="wide">
                    {t("set.ext.tools.label")}
                    <input
                      value={editing.tools ?? ""}
                      placeholder={t("set.ext.tools.ph")}
                      onChange={(event) => setEditing({ ...editing, tools: event.target.value })}
                    />
                  </label>
                )}
              </div>
              <div className="actions">
                <button type="button" className="btn primary" onClick={() => void saveExtension()}>
                  {t("common.save")}
                </button>
                <button type="button" className="btn" onClick={() => setEditing(undefined)}>
                  {t("common.cancel")}
                </button>
                {extProblem !== undefined && <span className="sub warn">{extProblem}</span>}
              </div>
              {kind === "skill" && (
                <SkillAuthoring key={editing.previous?.name ?? "new"} skill={editing} demo={demo} />
              )}
            </div>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setDemo(false);
                setEditing({
                  kind,
                  scope: "project",
                  name: "",
                  description: "",
                  body: "",
                });
                setExtProblem(undefined);
              }}
            >
              {t("set.ext.new", { kind: t(KIND_NAME[kind]) })}
            </button>
          )}
          {kind === "skill" && editing === undefined && (
            <button className="btn skill-demo" type="button" onClick={startExample}>
              {t("set.skillSource.demo")}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
