import { useState } from "react";
import type { SourcePreview } from "../../shared.js";
import { useT } from "./i18n.js";
import { MarketSubmission } from "./MarketSubmission.js";
import { SkillAuthoring } from "./SkillAuthoring.js";

export function MarketAuthor() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SourcePreview>();
  const [skill, setSkill] = useState<{ name: string; description: string; body: string }>();
  const templates = ["skill", "theme", "hero-card", "mcp", "hook", "subagent", "sop"] as const;
  const [template, setTemplate] = useState<(typeof templates)[number]>("skill");
  const folder =
    "my-market/packages/acme." +
    {
      skill: "notes",
      theme: "palette",
      "hero-card": "welcome",
      mcp: "search-tools",
      hook: "guard",
      subagent: "investigator",
      sop: "fix-workflow",
    }[template];

  async function pick() {
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await window.kaelvik.marketPreviewSource());
    } catch {
      setResult({ error: t("market.author.local") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="market-author">
      <section className="card">
        <h2>{t("market.author.create")}</h2>
        <p>{t("market.author.draftHelp")}</p>
        <button
          className="btn"
          type="button"
          aria-expanded={!!skill}
          onClick={() =>
            setSkill(
              skill
                ? undefined
                : {
                    name: "meeting-notes",
                    description: t("set.skillSource.demoDescription"),
                    body: t("set.skillSource.demoBody"),
                  },
            )
          }
        >
          {skill ? t("common.cancel") : t("market.author.draft")}
        </button>
        {skill && (
          <div className="market-author-draft">
            <label>
              {t("common.name")}
              <input
                value={skill.name}
                maxLength={64}
                onChange={(e) => setSkill({ ...skill, name: e.target.value })}
              />
            </label>
            <label>
              {t("set.ext.desc")}
              <input
                value={skill.description}
                maxLength={400}
                onChange={(e) => setSkill({ ...skill, description: e.target.value })}
              />
            </label>
            <label>
              {t("set.ext.body")}
              <textarea
                value={skill.body}
                rows={4}
                maxLength={40000}
                onChange={(e) => setSkill({ ...skill, body: e.target.value })}
              />
            </label>
            <SkillAuthoring skill={skill} demo />
          </div>
        )}
      </section>
      <section className="card">
        <h2>{t("market.author.pick")}</h2>
        <p>{t("market.author.local")}</p>
        <button type="button" className="btn primary" disabled={busy} onClick={pick}>
          {busy ? t("common.loading") : t("market.author.check")}
        </button>
        {result &&
          ("error" in result ? (
            <div className="market-banner deny" role="alert">
              {t("market.author.failed")} {result.error}
            </div>
          ) : (
            <>
              <div className="market-banner ok" role="status">
                {t("market.author.valid")} · {result.id}@{result.version} · {result.type}
              </div>
              <p>
                {t("market.fact.perms")} · <code>{result.permissions.join(", ")}</code>
              </p>
              <details>
                <summary>{t("market.fact.files", { n: result.files.length })}</summary>
                <pre>{result.files.join("\n")}</pre>
              </details>
              <b>{result.entry}</b>
              <pre>{result.text}</pre>
              {result.truncated && <p className="sub">{t("market.author.truncated")}</p>}
            </>
          ))}
      </section>
      <section className="card">
        <details className="market-author-steps">
          <summary>{t("market.author.start")}</summary>
          <p>{t("market.author.types")}</p>
          <p className="sub">{t("market.author.runtimeTypes")}</p>
          <label>
            {t("market.author.template")}{" "}
            <select
              value={template}
              onChange={(e) => setTemplate(e.target.value as typeof template)}
            >
              {templates.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <pre>{`pnpm market init ${folder} --type ${template}
pnpm market check ${folder}
pnpm market preview ${folder}`}</pre>
        </details>
      </section>
      <MarketSubmission />
      <section className="card">
        <h2>{t("market.author.publish")}</h2>
        <p>{t("market.author.sign")}</p>
        <details className="market-author-steps">
          <summary>{t("market.author.build")}</summary>
          <p>{t("market.author.keyHelp")}</p>
          <pre>{`pnpm market keygen acme-1
pnpm market publish my-market --author-key acme-1`}</pre>
          <p>{t("market.author.host")}</p>
        </details>
      </section>
    </div>
  );
}
