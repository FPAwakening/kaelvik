import type { MessageKey } from "@kaelvik/i18n";
import { useCallback, useEffect, useState } from "react";
import type { PermissionLayerView, PermissionsView } from "../../shared.js";
import { useT } from "./i18n.js";
import { PickSelect } from "./PickMenu.js";

type Rule = PermissionLayerView["rules"][number];
type Guarded = PermissionLayerView["protected"][number];
type Scope = "user" | "project";

const EFFECT_LABEL: Record<Rule["effect"], MessageKey> = {
  allow: "perm.eff.allow",
  ask: "perm.eff.ask",
  deny: "perm.eff.deny",
};
const KIND_LABEL: Record<Rule["kind"], MessageKey> = {
  tool: "perm.kind.tool",
  command: "perm.kind.command",
  path: "perm.kind.path",
  mcp: "perm.kind.mcp",
};
const LAYER_LABEL: Record<string, MessageKey> = {
  org: "set.scope.org",
  project: "set.scope.project",
  user: "perm.layer.user",
};
const MODE_LABEL: Record<Guarded["mode"], MessageKey> = {
  readonly: "perm.mode.readonly",
  hidden: "perm.mode.hidden",
};
const PLACEHOLDER: Record<Rule["kind"], MessageKey> = {
  tool: "perm.ph.tool",
  command: "perm.ph.command",
  path: "perm.ph.path",
  mcp: "perm.ph.mcp",
};
/** The note on rules made with "always allow" on a confirmation card; kept in step with the main process. */
const REMEMBERED = "在确认卡片上选择了「总是允许」";

interface Verdict {
  decision: "allow" | "ask" | "deny";
  reason?: string;
  preapproved?: Rule;
  chain: (Partial<Rule> & Partial<Guarded> & { layer: string; ignored?: string })[];
}

const DECISION_LABEL: Record<Verdict["decision"], MessageKey> = {
  allow: "perm.v.allow",
  ask: "perm.v.ask",
  deny: "perm.v.deny",
};

/** The settings page's permissions: the rule editor, the simulator, remembered allows and protected paths. */
export function Permissions() {
  const t = useT();
  const [view, setView] = useState<PermissionsView>();
  const [scope, setScope] = useState<Scope>("user");
  const [layer, setLayer] = useState<PermissionLayerView>({ rules: [], protected: [] });
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [draft, setDraft] = useState<Rule>({ effect: "deny", kind: "command", pattern: "" });
  const [guard, setGuard] = useState<Guarded>({ pattern: "", mode: "readonly" });
  const [preview, setPreview] = useState<{ files: string[]; total: number; error?: string }>();
  const [probe, setProbe] = useState<{ kind: "command" | "path" | "tool" | "mcp"; value: string }>({
    kind: "command",
    value: "",
  });
  const [verdicts, setVerdicts] = useState<[string, Verdict][]>();
  const [probeError, setProbeError] = useState<string>();

  const load = useCallback(async (next: Scope) => {
    const fresh = await window.kaelvik.permissions();
    setView(fresh);
    setLayer(next === "user" ? fresh.user : fresh.project);
    setDirty(false);
  }, []);
  useEffect(() => {
    void load("user");
  }, [load]);

  // Which files a protected path would cover, shown while it is typed.
  useEffect(() => {
    const pattern = guard.pattern.trim();
    if (pattern === "") {
      setPreview(undefined);
      return;
    }
    const timer = setTimeout(() => {
      void window.kaelvik.previewProtected(pattern).then(setPreview);
    }, 250);
    return () => clearTimeout(timer);
  }, [guard.pattern]);

  const pick = (next: Scope) => {
    if (view === undefined) return;
    setScope(next);
    setLayer(next === "user" ? view.user : view.project);
    setDirty(false);
    setNotice(undefined);
  };

  const save = async (next: PermissionLayerView, change: string) => {
    const problem = await window.kaelvik.savePermissions(scope, next, change);
    if (problem !== undefined) {
      setNotice({ ok: false, text: problem });
      return;
    }
    setNotice({ ok: true, text: t("perm.saved") });
    const fresh = await window.kaelvik.permissions();
    setView(fresh);
    setLayer(scope === "user" ? fresh.user : fresh.project);
    setDirty(false);
  };

  const edit = (next: PermissionLayerView) => {
    setLayer(next);
    setDirty(true);
    setNotice(undefined);
  };

  const check = async () => {
    setProbeError(undefined);
    const result = (await window.kaelvik.explainPermission(probe.kind, probe.value)) as
      | Record<string, Verdict>
      | { error: string };
    if ("error" in result && typeof result.error === "string") {
      setProbeError(result.error);
      setVerdicts(undefined);
      return;
    }
    setVerdicts(Object.entries(result as Record<string, Verdict>));
  };

  if (view === undefined) return <p className="sub">{t("common.loading")}</p>;
  const noProject = scope === "project" && view.workspace === "";
  const remembered = view.project.rules.filter((rule) => rule.note === REMEMBERED);
  const columns: Rule["effect"][] = ["allow", "ask", "deny"];
  const orgRules = view.org.rules;

  return (
    <div className="perm">
      <p className="sub">
        {t("perm.intro")}
        {!view.org.localAllow && t("perm.intro.noAllow")}
      </p>
      <div className="perm-tabs" role="tablist">
        {(["user", "project"] as const).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={scope === key}
            onClick={() => pick(key)}
          >
            {key === "user" ? t("perm.tab.user") : t("perm.tab.project")}
          </button>
        ))}
        <span className="sub end">{t("perm.org.count", { n: orgRules.length })}</span>
      </div>
      {noProject ? (
        <p className="sub">{t("perm.noProject")}</p>
      ) : (
        <>
          <div className="perm-cols">
            {columns.map((effect) => (
              <div key={effect} className={`perm-col ${effect}`}>
                <h5>{t(EFFECT_LABEL[effect])}</h5>
                {orgRules
                  .filter((rule) => rule.effect === effect)
                  .map((rule) => (
                    <div key={`org-${rule.kind}-${rule.pattern}`} className="perm-rule locked">
                      <span className="kind">{t(KIND_LABEL[rule.kind])}</span>
                      <code>{rule.pattern}</code>
                      <span className="lock" title={t("perm.org.lock")}>
                        {t("set.scope.org")}
                      </span>
                    </div>
                  ))}
                {layer.rules.map((rule, index) =>
                  rule.effect !== effect ? null : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited and removed by position
                    <div key={`${rule.kind}-${rule.pattern}-${index}`} className="perm-rule">
                      <span className="kind">{t(KIND_LABEL[rule.kind])}</span>
                      <code>{rule.pattern}</code>
                      {rule.note !== undefined && (
                        <span className="sub note">
                          {rule.note === REMEMBERED ? t("perm.note.remembered") : rule.note}
                        </span>
                      )}
                      <button
                        type="button"
                        className="link-btn"
                        aria-label={t("perm.delRule", { pattern: rule.pattern })}
                        onClick={() =>
                          edit({ ...layer, rules: layer.rules.filter((_, at) => at !== index) })
                        }
                      >
                        {t("common.delete")}
                      </button>
                    </div>
                  ),
                )}
              </div>
            ))}
          </div>
          <div className="perm-add">
            <PickSelect
              ariaLabel={t("perm.effect")}
              value={draft.effect}
              options={columns.map((effect) => ({ id: effect, label: t(EFFECT_LABEL[effect]) }))}
              onPick={(id) => setDraft({ ...draft, effect: id as Rule["effect"] })}
            />
            <PickSelect
              ariaLabel={t("perm.object")}
              value={draft.kind}
              options={(Object.keys(KIND_LABEL) as Rule["kind"][]).map((kind) => ({
                id: kind,
                label: t(KIND_LABEL[kind]),
              }))}
              onPick={(id) => setDraft({ ...draft, kind: id as Rule["kind"] })}
            />
            <input
              aria-label={t("perm.match")}
              value={draft.pattern}
              placeholder={t(PLACEHOLDER[draft.kind])}
              onChange={(event) => setDraft({ ...draft, pattern: event.target.value })}
            />
            <input
              aria-label={t("perm.note")}
              className="note"
              value={draft.note ?? ""}
              placeholder={t("perm.note.ph")}
              onChange={(event) => setDraft({ ...draft, note: event.target.value })}
            />
            <button
              type="button"
              className="btn"
              disabled={draft.pattern.trim() === ""}
              onClick={() => {
                const { note, ...rest } = draft;
                edit({
                  ...layer,
                  rules: [
                    ...layer.rules,
                    { ...rest, pattern: rest.pattern.trim(), ...(note ? { note } : {}) },
                  ],
                });
                setDraft({ ...draft, pattern: "", note: "" });
              }}
            >
              {t("perm.addRule")}
            </button>
          </div>

          <h5>{t("perm.protected.h4")}</h5>
          <p className="sub">{t("perm.protected.tip")}</p>
          <div className="perm-list">
            {view.org.protected.map((entry) => (
              <div key={`org-${entry.pattern}`} className="perm-rule locked">
                <span className="kind">{t(MODE_LABEL[entry.mode])}</span>
                <code>{entry.pattern}</code>
                <span className="lock" title={t("perm.org.lock")}>
                  {t("set.scope.org")}
                </span>
              </div>
            ))}
            {layer.protected.map((entry, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited and removed by position
              <div key={`${entry.pattern}-${index}`} className="perm-rule">
                <PickSelect
                  ariaLabel={t("perm.mode")}
                  value={entry.mode}
                  options={[
                    { id: "readonly", label: t("perm.mode.readonly") },
                    { id: "hidden", label: t("perm.mode.hidden") },
                  ]}
                  onPick={(id) =>
                    edit({
                      ...layer,
                      protected: layer.protected.map((item, at) =>
                        at === index ? { ...item, mode: id as Guarded["mode"] } : item,
                      ),
                    })
                  }
                />
                <code>{entry.pattern}</code>
                <button
                  type="button"
                  className="link-btn"
                  aria-label={t("perm.delPath", { pattern: entry.pattern })}
                  onClick={() =>
                    edit({ ...layer, protected: layer.protected.filter((_, at) => at !== index) })
                  }
                >
                  {t("common.delete")}
                </button>
              </div>
            ))}
          </div>
          <div className="perm-add">
            <PickSelect
              ariaLabel={t("perm.mode.new")}
              value={guard.mode}
              options={[
                { id: "readonly", label: t("perm.mode.readonly") },
                { id: "hidden", label: t("perm.mode.hidden") },
              ]}
              onPick={(id) => setGuard({ ...guard, mode: id as Guarded["mode"] })}
            />
            <input
              aria-label={t("perm.protected.path")}
              value={guard.pattern}
              placeholder={t("perm.protected.ph")}
              onChange={(event) => setGuard({ ...guard, pattern: event.target.value })}
            />
            <button
              type="button"
              className="btn"
              disabled={guard.pattern.trim() === ""}
              onClick={() => {
                edit({
                  ...layer,
                  protected: [...layer.protected, { ...guard, pattern: guard.pattern.trim() }],
                });
                setGuard({ ...guard, pattern: "" });
              }}
            >
              {t("perm.addPath")}
            </button>
          </div>
          {preview !== undefined && (
            <div className="perm-preview sub">
              {preview.error !== undefined
                ? preview.error
                : preview.total === 0
                  ? t("perm.preview.none")
                  : preview.total > preview.files.length
                    ? t("perm.preview.some", {
                        total: preview.total,
                        shown: preview.files.length,
                      })
                    : t("perm.preview.all", { total: preview.total })}
              {preview.files.length > 0 && (
                <ul>
                  {preview.files.slice(0, 20).map((file) => (
                    <li key={file}>
                      <code>{file}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="actions">
            <button
              type="button"
              className="btn primary"
              disabled={!dirty}
              onClick={() =>
                void save(
                  layer,
                  `${layer.rules.length} rules, ${layer.protected.length} protected paths`,
                )
              }
            >
              {scope === "user" ? t("perm.save.user") : t("perm.save.project")}
            </button>
            {dirty && <span className="sub">{t("perm.dirty")}</span>}
            {notice !== undefined && (
              <span className={notice.ok ? "sub" : "sub warn"}>{notice.text}</span>
            )}
          </div>
        </>
      )}

      <h5>{t("perm.remembered.h4")}</h5>
      {remembered.length === 0 ? (
        <p className="sub">{t("perm.remembered.empty")}</p>
      ) : (
        <div className="perm-list">
          {remembered.map((rule) => (
            <div key={`${rule.kind}-${rule.pattern}`} className="perm-rule">
              <span className="kind">{t(KIND_LABEL[rule.kind])}</span>
              <code>{rule.pattern}</code>
              <button
                type="button"
                className="link-btn"
                onClick={async () => {
                  const next = {
                    ...view.project,
                    rules: view.project.rules.filter((known) => known !== rule),
                  };
                  const problem = await window.kaelvik.savePermissions(
                    "project",
                    next,
                    `revoked remembered allow ${rule.kind} "${rule.pattern}"`,
                  );
                  if (problem !== undefined) setNotice({ ok: false, text: problem });
                  await load(scope);
                }}
              >
                {t("perm.revoke")}
              </button>
            </div>
          ))}
        </div>
      )}

      <h5>{t("perm.sim.h4")}</h5>
      <p className="sub">{t("perm.sim.tip")}</p>
      <div className="perm-add">
        <PickSelect
          ariaLabel={t("perm.sim.object")}
          value={probe.kind}
          options={[
            { id: "command", label: t("perm.sim.command") },
            { id: "path", label: t("perm.sim.path") },
            { id: "tool", label: t("perm.sim.tool") },
            { id: "mcp", label: t("perm.kind.mcp") },
          ]}
          onPick={(id) => setProbe({ ...probe, kind: id as typeof probe.kind })}
        />
        <input
          aria-label={t("perm.sim.input")}
          value={probe.value}
          placeholder={
            probe.kind === "path"
              ? t("perm.sim.ph.path")
              : probe.kind === "command"
                ? t("perm.sim.ph.command")
                : t("perm.sim.ph.tool")
          }
          onChange={(event) => setProbe({ ...probe, value: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter") void check();
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={probe.value.trim() === ""}
          onClick={() => void check()}
        >
          {t("perm.sim.check")}
        </button>
      </div>
      {probeError !== undefined && <p className="sub warn">{probeError}</p>}
      {verdicts !== undefined && (
        <div className="perm-verdicts">
          {verdicts.map(([what, verdict]) => (
            <div key={what} className={`perm-verdict ${verdict.decision}`}>
              <strong>
                {t(
                  (
                    {
                      run: "perm.v.op.run",
                      read: "perm.v.op.read",
                      write: "perm.v.op.write",
                      use: "perm.v.op.use",
                    } as Record<string, MessageKey>
                  )[what] ?? "perm.v.op.other",
                  { op: what },
                )}
                {t(DECISION_LABEL[verdict.decision])}
                {verdict.decision === "ask" &&
                  verdict.preapproved !== undefined &&
                  t("perm.v.preapproved")}
              </strong>
              {verdict.reason !== undefined && verdict.reason !== "" && (
                <span className="sub"> {verdict.reason}</span>
              )}
              {verdict.chain.length > 0 && (
                <ul>
                  {verdict.chain.map((hit, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited and removed by position
                    <li key={`${hit.pattern}-${index}`}>
                      <span className="kind">
                        {hit.layer in LAYER_LABEL
                          ? t(LAYER_LABEL[hit.layer] as MessageKey)
                          : hit.layer}
                      </span>
                      {hit.mode !== undefined
                        ? t("perm.v.protected", {
                            mode: t(
                              MODE_LABEL[hit.mode as Guarded["mode"]] ?? "perm.mode.readonly",
                            ),
                          })
                        : `${t(EFFECT_LABEL[hit.effect ?? "ask"])} ${t(KIND_LABEL[hit.kind ?? "tool"])}`}{" "}
                      <code>{hit.pattern}</code>
                      {hit.ignored !== undefined && (
                        <span className="sub">{t("perm.v.ignored")}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
