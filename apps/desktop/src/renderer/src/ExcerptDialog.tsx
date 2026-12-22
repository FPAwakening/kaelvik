import { useEffect, useRef, useState } from "react";
import {
  type Encoding,
  type Excerpt,
  encodings,
  findText,
  isSpreadsheet,
  PAGE_BYTES,
  readPage,
} from "./attachment-text.js";
import { useT } from "./i18n.js";

export function ExcerptDialog({
  initial,
  onClose,
}: {
  initial: Excerpt;
  onClose: (part?: Excerpt) => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<HTMLPreElement>(null);
  const active = useRef<AbortController | null>(null);
  const [part, setPart] = useState(initial);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const { file, start, end, match, text, encoding } = part;
  const next = match && match.value === query ? match.next : 0;
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => {
      active.current?.abort();
      node?.close();
    };
  }, []);
  useEffect(() => {
    const pane = preview.current;
    if (!pane) return;
    if (part.match) pane.querySelector("mark")?.scrollIntoView({ block: "center" });
    else pane.scrollTop = part.end === part.file.size ? pane.scrollHeight : 0;
  }, [part]);

  const load = async (offset?: number, codec = encoding) => {
    const controller = new AbortController();
    active.current?.abort();
    active.current = controller;
    setBusy(true);
    setProblem("");
    try {
      const result =
        offset === undefined
          ? await findText(file, query, next, controller.signal, codec)
          : await readPage(file, offset, codec, { aligned: offset === end && codec === encoding });
      if (controller.signal.aborted) return;
      if (result) setPart(result);
      else
        setProblem(
          offset === undefined
            ? t("excerpt.noMatch")
            : t("main.attach.notText", { name: file.name }),
        );
    } catch {
      if (!controller.signal.aborted) setProblem(t("main.attach.readFail", { name: file.name }));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <dialog className="excerpt" ref={dialog} aria-label={file.name} onCancel={() => onClose()}>
      <div className="excerpt-heading">
        <strong className="clip">{file.name}</strong>
        {!isSpreadsheet(file) && (
          <label>
            {t("excerpt.encoding")}
            <select
              value={encoding}
              disabled={busy}
              onChange={(event) => {
                const offset = end === file.size ? file.size - PAGE_BYTES : start;
                void load(offset, event.target.value as Encoding);
              }}
            >
              {Object.entries(encodings).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && query) void load();
        }}
      >
        <input
          type="search"
          maxLength={256}
          disabled={busy}
          placeholder={t("excerpt.query")}
          aria-label={t("excerpt.query")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setProblem("");
          }}
        />
        <button type="submit" className="btn" disabled={busy || !query}>
          {t(next ? "excerpt.nextMatch" : "excerpt.search")}
        </button>
      </form>
      <div className="excerpt-pages">
        <button
          type="button"
          className="btn"
          disabled={busy || !start}
          onClick={() => void load(0)}
        >
          {t("excerpt.head")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || !start}
          onClick={() => void load(start - PAGE_BYTES)}
        >
          {t("excerpt.prev")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || end === file.size}
          onClick={() => void load(end)}
        >
          {t("excerpt.next")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || end === file.size}
          onClick={() => void load(file.size - PAGE_BYTES)}
        >
          {t("excerpt.tail")}
        </button>
      </div>
      <span className="sub" role="status">
        {busy
          ? t("excerpt.loading")
          : problem ||
            t(isSpreadsheet(file) ? "excerpt.sheetRange" : "excerpt.range", {
              start: (start + 1).toLocaleString(),
              end: end.toLocaleString(),
              size: file.size.toLocaleString(),
            })}
      </span>
      <pre ref={preview}>
        {match ? (
          <>
            {text.slice(0, match.index)}
            <mark>{match.value}</mark>
            {text.slice(match.index + match.value.length)}
          </>
        ) : (
          text
        )}
      </pre>
      <div className="excerpt-actions">
        <button type="button" className="btn" onClick={() => onClose()}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy || !!problem}
          onClick={() => onClose(part)}
        >
          {t("excerpt.use")}
        </button>
      </div>
    </dialog>
  );
}
