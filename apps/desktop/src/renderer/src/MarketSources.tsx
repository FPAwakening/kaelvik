import { useEffect, useRef, useState } from "react";
import type { MarketSourceReview, MarketState } from "../../shared.js";
import { useT } from "./i18n.js";

type Source = MarketState["personal"][number];
const keyRow = (keyId = "", key = "") => ({ uid: crypto.randomUUID(), keyId, key });
const formOf = (source?: Source) => ({
  id: source?.id ?? "",
  name: source?.name ?? "",
  url: source?.url ?? "",
  keys: Object.entries(source?.keys ?? {}).map(([id, key]) => keyRow(id, key)),
});

export function MarketSources({
  state,
  busy,
  save,
}: {
  state: MarketState;
  busy: boolean;
  save: (sources: Source[], token: string, done: string) => Promise<boolean>;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => formOf());
  const [review, setReview] = useState<MarketSourceReview & { sources: Source[]; done: string }>();
  const [checked, setChecked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const confirmation = useRef<HTMLFieldSetElement>(null);
  const editable = !state.managed && !state.disabled;
  const pending = busy || checking;
  const trusting = review?.changes.some((change) => change.action === "trust");
  useEffect(() => {
    if (review) confirmation.current?.scrollIntoView({ block: "nearest" });
  }, [review]);

  const edit = (source?: Source) => {
    setProblem("");
    setReview(undefined);
    setDraft(formOf(source));
    form.current?.querySelector("input")?.focus();
  };
  const confirm = async (sources: Source[], token: string, done: string) => {
    setReview(undefined);
    if (await save(sources, token, done)) setDraft(formOf());
  };
  const prepare = async (sources: Source[], done: string) => {
    setProblem("");
    setChecking(true);
    setChecked(false);
    try {
      const result = await window.kaelvik.marketReviewSources(sources, state.sourceRevision);
      if ("error" in result) setProblem(result.error);
      else if (!result.changes.length) await confirm(sources, result.token, done);
      else setReview({ ...result, sources, done });
    } catch {
      setProblem(t("market.source.unavailable"));
    } finally {
      setChecking(false);
    }
  };
  const submit = () => {
    const url = draft.url.trim();
    const entries = draft.keys.map(
      ({ keyId, key }) => [keyId.trim(), key.trim().toLowerCase()] as const,
    );
    if (
      new Set(entries.map(([id]) => id)).size !== entries.length ||
      entries.some(
        ([id, key]) =>
          id === "__proto__" || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || !/^[a-f0-9]{64}$/.test(key),
      )
    ) {
      setProblem(t("market.source.invalid"));
      return;
    }
    const next = {
      id: draft.id || `src-${crypto.randomUUID()}`,
      name: draft.name.trim() || url.slice(0, 60),
      url,
      ...(entries.length ? { keys: Object.fromEntries(entries) } : {}),
    };
    void prepare(
      draft.id
        ? state.personal.map((item) => (item.id === draft.id ? next : item))
        : [...state.personal, next],
      t(draft.id ? "market.source.done" : "market.done.addSource"),
    );
  };
  const update = (uid: string, patch: { keyId?: string; key?: string }) =>
    setDraft({
      ...draft,
      keys: draft.keys.map((row) => (row.uid === uid ? { ...row, ...patch } : row)),
    });

  return (
    <div className="card market-list">
      {state.sources.map((source) => {
        const personal = state.personal.find((item) => item.id === source.id);
        return (
          <div className="ext-row market-source" key={source.id} data-source={source.id}>
            <div className="market-source-info">
              <b>{source.name}</b> <span className="tag">{t(ORIGIN[source.origin])}</span>
              <code>{source.url}</code>
              {source.signers.map(({ keyId, fingerprint }) => (
                <code key={keyId}>
                  {keyId} · SHA-256: {fingerprint}
                </code>
              ))}
            </div>
            {editable && personal && (
              <>
                <button
                  type="button"
                  className="btn market-edit"
                  disabled={pending || !!review}
                  onClick={() => edit(personal)}
                >
                  {t("common.edit")}
                </button>
                <button
                  type="button"
                  className="btn market-remove"
                  disabled={pending || !!review}
                  onClick={() =>
                    void prepare(
                      state.personal.filter((item) => item.id !== source.id),
                      t("market.done.removeSource"),
                    )
                  }
                >
                  {t("market.action.remove")}
                </button>
              </>
            )}
          </div>
        );
      })}
      {state.managed && <p className="sub">{t("market.sources.managed")}</p>}
      {editable && (
        <form
          ref={form}
          className="market-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && !review) submit();
          }}
        >
          <fieldset disabled={pending || !!review}>
            <legend>{t(draft.id ? "market.source.edit" : "market.source.title")}</legend>
            <div className="market-fields">
              <label>
                {t("market.source.name")}
                <input
                  aria-label={t("market.source.name")}
                  placeholder={t("market.source.name.ph")}
                  maxLength={60}
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label>
                {t("market.source.url")}
                <input
                  aria-label={t("market.source.url")}
                  placeholder={t("market.source.url.ph")}
                  required
                  maxLength={300}
                  spellCheck={false}
                  value={draft.url}
                  onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                />
              </label>
            </div>
            <p className="sub">{t("market.source.guide")}</p>
            {draft.keys.map(({ uid, keyId, key }) => (
              <div className="market-fields" key={uid}>
                <label>
                  {t("market.source.keyId")}
                  <input
                    className="market-key-id"
                    value={keyId}
                    spellCheck={false}
                    autoComplete="off"
                    required
                    maxLength={64}
                    onChange={(event) => update(uid, { keyId: event.target.value })}
                  />
                </label>
                <label>
                  {t("market.source.publicKey")}
                  <input
                    className="market-public-key"
                    value={key}
                    spellCheck={false}
                    autoComplete="off"
                    required
                    onChange={(event) => update(uid, { key: event.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="btn market-drop-key"
                  onClick={() =>
                    setDraft({ ...draft, keys: draft.keys.filter((row) => row.uid !== uid) })
                  }
                >
                  {t(
                    state.personal.some(
                      (source) => source.id === draft.id && Object.hasOwn(source.keys ?? {}, keyId),
                    )
                      ? "market.source.revoke"
                      : "market.action.remove",
                  )}
                </button>
              </div>
            ))}
            <div className="row">
              {draft.keys.length < 10 && (
                <button
                  type="button"
                  className="btn market-add-key"
                  onClick={() => setDraft({ ...draft, keys: [...draft.keys, keyRow()] })}
                >
                  {t("market.source.addKey")}
                </button>
              )}
              <span className="end" />
              {(draft.id || draft.keys.length > 0) && (
                <button type="button" className="btn" onClick={() => edit()}>
                  {t("common.cancel")}
                </button>
              )}
              <button className="btn primary" type="submit" disabled={!draft.url.trim()}>
                {t(draft.id ? "common.save" : "market.action.add")}
              </button>
            </div>
          </fieldset>
          {problem && (
            <div role="alert" className="market-banner deny">
              {problem}
            </div>
          )}
        </form>
      )}
      {editable && review && (
        <fieldset
          className="market-trust"
          ref={confirmation}
          aria-label={t("market.source.review")}
        >
          <b>{t("market.source.review")}</b>
          {review.changes.map(({ sourceId, action, keyId, fingerprint, url }) => (
            <div key={`${sourceId}/${action}/${keyId}`}>
              <span className={`tag ${action === "trust" ? "ask" : "deny"}`}>
                {t(action === "trust" ? "market.source.trust" : "market.source.revoke")}
              </span>{" "}
              <b>{keyId}</b>
              <code>{url}</code>
              <code>
                SHA-256: <span className="market-fingerprint">{fingerprint}</span>
              </code>
            </div>
          ))}
          {review.changes.some((change) => change.action === "revoke") && (
            <p className="sub warn">{t("market.source.warning")}</p>
          )}
          {trusting && (
            <label className="check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
              />
              {t("market.source.checked")}
            </label>
          )}
          <div className="row">
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() => setReview(undefined)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={pending || (trusting && !checked)}
              onClick={() => void confirm(review.sources, review.token, review.done)}
            >
              {t("market.source.confirm")}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  );
}

const ORIGIN = {
  "built-in": "market.origin.builtIn",
  environment: "market.origin.environment",
  personal: "market.origin.personal",
  policy: "market.origin.policy",
} as const;
