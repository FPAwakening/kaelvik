import { type ReactNode, useState } from "react";
import type { Meeting, MeetingView, Speech } from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import { Stance } from "./MeetingFindings.js";
import { Avatar, modelName } from "./MeetingParts.js";

export function jump(id: string) {
  const line = document.getElementById(id);
  line?.scrollIntoView({ block: "center" });
  line?.animate([{ background: "var(--accent-soft)" }, { background: "transparent" }], {
    duration: 1500,
  });
}

function Quote({ id, children, name }: { id: string; children: string; name: string }) {
  return (
    <button className="mt-quote" type="button" onClick={() => jump(id)}>
      <Icon name="undo" />
      <strong>{name}</strong>
      <span className="clip">{children}</span>
    </button>
  );
}
function Quotes({ rows }: { rows: ReactNode[] }) {
  const [expanded, setExpanded] = useState(false);
  const t = useT();
  return (
    <>
      {expanded ? rows : rows[0]}
      {rows.length > 1 && (
        <button
          type="button"
          className="mt-text mt-collapse"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name={expanded ? "up" : "down"} />
          {t("meet.moreRefs", { count: rows.length - 1 })}
        </button>
      )}
    </>
  );
}
function time(at?: number) {
  return at ? (
    <small>{new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>
  ) : null;
}
export function MeetingChat({
  meeting: m,
  view,
  round,
  reply,
}: {
  meeting: Meeting;
  view: MeetingView;
  round: number;
  reply: (s: Speech) => void;
}) {
  const t = useT();
  const name = (seat: string) => m.seats.find((s) => s.id === seat)?.name ?? t("meet.host");
  const quote = (s: Speech) => (
    <Quote key={s.id} name={`#${s.id} ${name(s.seat)}`} id={`mt-s-${s.id}`}>
      {s.text}
    </Quote>
  );
  const items: { seq: number; node: ReactNode }[] = [];
  for (const f of m.fragments ?? []) {
    if (f.round !== round) continue;
    items.push({
      seq: f.sequence,
      node: (
        <details className="mt-fragment" key={f.sequence + f.seat}>
          <summary>
            {name(f.seat)} · {t("meet.cutText")}
          </summary>
          <p>{f.text}</p>
        </details>
      ),
    });
  }
  for (const q of m.interventions ?? []) {
    if (q.round !== round) continue;
    const source = m.speeches.find((s) => s.id === q.quote);
    const active = m.responding?.includes(q.id) && m.status === "running";
    const answers = m.speeches.filter((s) => s.answers?.includes(q.id));
    items.push({
      seq: q.id,
      node: (
        <article id={`mt-q-${q.id}`} data-meet="intervention" key={`q${q.id}`} className="mt-mine">
          <Avatar index={-2} />
          <div>
            <div className="mt-line">
              <strong>{t("meet.me")}</strong>
              {time(q.at)}
            </div>
            <div className="mt-chat-card">
              {source && quote(source)}
              <p>
                <strong>
                  @
                  {q.targets.length === m.seats.length
                    ? t("meet.all")
                    : q.targets.map(name).join(t("common.listSep"))}
                </strong>{" "}
                {q.text}
              </p>
            </div>
            <div className="mt-line mt-ack">
              <small>
                {t(
                  q.remaining.length
                    ? active
                      ? "meet.responding"
                      : "meet.queuedInput"
                    : q.skipped.length
                      ? "meet.skipped"
                      : "meet.responded",
                )}{" "}
                · {answers.length}/{q.targets.length}
              </small>
              {answers.map((a) => (
                <button
                  key={a.id}
                  className="mt-text"
                  type="button"
                  onClick={() => jump(`mt-s-${a.id}`)}
                >
                  #{a.id}
                </button>
              ))}
            </div>
          </div>
        </article>
      ),
    });
  }
  for (const s of m.speeches) {
    if (s.round !== round) continue;
    const idx = m.seats.findIndex((x) => x.id === s.seat);
    const quotes: ReactNode[] = [];
    for (const q of m.interventions ?? [])
      if (s.answers?.includes(q.id))
        quotes.push(
          <Quote id={`mt-q-${q.id}`} key={`q${q.id}`} name={t("meet.me")}>
            {q.text}
          </Quote>,
        );
    for (const id of s.refs) {
      const other = m.speeches.find((x) => x.id === id);
      if (other) quotes.push(quote(other));
    }
    items.push({
      seq: s.sequence ?? -1,
      node: (
        <article
          key={s.id}
          id={`mt-s-${s.id}`}
          className="mt-speech"
          data-meet="speech"
          data-color={idx}
        >
          <Avatar index={idx} />
          <div>
            <div className="mt-line mt-message-meta">
              <strong>{name(s.seat)}</strong>
              <small>{modelName(view, s.model)}</small>
              <span className="mt-pill">
                {s.answers
                  ? t("meet.answerTag")
                  : s.kind ||
                    t(
                      round === 1
                        ? "meet.proposal"
                        : round === 2
                          ? "meet.critique"
                          : round > m.rounds
                            ? "meet.follow"
                            : "meet.response",
                    )}
              </span>
              {s.stance && <Stance stance={s.stance} />}
              {time(s.at)}
            </div>
            <div className="mt-chat-card">
              <Quotes rows={quotes} />
              <p>{s.text}</p>
            </div>
            <div className="mt-line mt-ack">
              <small>#{s.id}</small>
              {m.status !== "finished" && (
                <button
                  type="button"
                  data-meet="reply"
                  className="mt-text"
                  onClick={() => reply(s)}
                >
                  <Icon name="undo" />
                  {t("meet.reply")}
                </button>
              )}
            </div>
          </div>
        </article>
      ),
    });
  }
  return <>{items.sort((a, b) => a.seq - b.seq).map((v) => v.node)}</>;
}
