import { useLayoutEffect, useRef, useState } from "react";
import { roundKind } from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import { jump, MeetingChat, ROUND_LABEL } from "./MeetingChat.js";
import { Avatar, DeleteMeeting, MeetingDialog, ModelSelect, modelName } from "./MeetingParts.js";
import type { MeetingProps } from "./Meetings.js";
export function MeetingRoom({
  meeting: m,
  view,
  busy,
  act,
  back,
  project,
  closeReview,
  anchor,
}: MeetingProps & { project: string; closeReview: () => void; anchor: number }) {
  const t = useT();
  const [target, setTarget] = useState("");
  const [note, setNote] = useState(m.unsent ?? "");
  const [quote, setQuote] = useState(0);
  const [mine, setMine] = useState(false);
  const [immediate, setImmediate] = useState(false);
  const [history, setHistory] = useState(false);
  const selected = m.speeches.find((s) => s.id === quote);
  const waiting = m.status === "waiting" && !m.closing;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<(() => void) | undefined>(undefined);
  const cancelSave = () => {
    clearTimeout(timer.current);
    pendingSave.current = undefined;
  };
  useLayoutEffect(
    () => () => {
      clearTimeout(timer.current);
      pendingSave.current?.();
    },
    [],
  );
  const write = (text: string) => {
    cancelSave();
    setNote(text);
    const save = () => {
      pendingSave.current = undefined;
      void act({ type: "compose", text });
    };
    if (!note.trim() || !text.trim()) save();
    else {
      pendingSave.current = save;
      timer.current = setTimeout(save, 320);
    }
  };
  const focus = (seat: string, id = 0) => {
    setSide(false);
    setTarget(seat);
    setQuote(id);
    const placeCaret = () => document.getElementById("mt-note")?.focus();
    if (side) requestAnimationFrame(placeCaret);
    else placeCaret();
  };
  const [budget, setBudget] = useState(m.budget);
  const [side, setSide] = useState(false);
  const [follow, setFollow] = useState(false);
  const [targets, setTargets] = useState<string[]>([]);
  const running = m.status === "running";
  const paused = m.status === "paused";
  const review = m.status === "finished";
  const final = m.round >= m.rounds;
  const answered = m.speeches.filter((s) => s.round === m.round && !s.answers).length;
  const failures = m.failures ?? [];
  const label = (round: number) => t(ROUND_LABEL[roundKind(round, m.rounds)]);
  const name = (id: string) => m.seats.find((s) => s.id === id)?.name ?? t("meet.host");
  const refs = m.speeches.filter(
    (s) => roundKind(s.round, m.rounds) === "critique" && !s.answers && s.refs.length,
  );
  const queued = m.notes.filter((n) => n.round === m.round + 1);
  const rounds = Array.from({ length: Math.max(m.round, m.rounds) }, (_, i) => i + 1);
  const summary = () => {
    if ((final && waiting) || window.confirm(t("meet.earlyConfirm"))) void act({ type: "summary" });
  };
  const sendNote = async (next = false) => {
    if (!note.trim() || busy) return;
    cancelSave();
    const result = await act(
      follow
        ? { type: "follow", targets, text: note }
        : next
          ? { type: "note", target, text: note }
          : {
              type: "interject",
              target,
              quote,
              text: note,
              immediate: running && m.phase !== "answer" && immediate,
            },
    );
    if (result) {
      setNote("");
      setTarget("");
      setQuote(0);
      setImmediate(false);
      setFollow(false);
      setHistory(false);
    } else if (!follow) write(note);
  };
  const transcript = useRef<HTMLDivElement>(null);
  const seen = useRef<{ round: number; status: string; anchor: number } | undefined>(undefined);
  // The meeting is polled and the scroll handler sets state, so this runs far more
  // often than anything happens: it only moves the view when the round, the status
  // or the anchor actually changed, or to follow new text while the person is at
  // the bottom. Moving it on every render pulls the page back under their wheel.
  useLayoutEffect(() => {
    const panel = transcript.current;
    if (!panel) return;
    const before = seen.current;
    seen.current = { round: m.round, status: m.status, anchor };
    if (anchor) {
      if (before?.anchor !== anchor) jump(`mt-s-${anchor}`);
      return;
    }
    const changed = before?.round !== m.round;
    const moved = changed || before?.status !== m.status;
    if (paused) {
      if (moved) document.getElementById("mt-recovery")?.scrollIntoView({ block: "start" });
      return;
    }
    if (history && (!changed || m.automatic)) return;
    if (!running && !m.automatic && m.round > 1) {
      if (moved) document.getElementById(`mt-r-${m.round}`)?.scrollIntoView({ block: "start" });
    } else if (!review) panel.scrollTop = panel.scrollHeight;
  }, [m, paused, anchor, running, history, review]);
  useLayoutEffect(() => {
    if (queued.length) document.getElementById("mt-queued")?.scrollIntoView({ block: "end" });
  }, [queued.length]);
  const details = (
    <>
      <h3>{t("meet.people")}</h3>
      {[...m.seats, { id: "host", model: m.host, name: t("meet.host") }].map((s, i) => {
        const live = m.live?.some((v) => v.seat === s.id);
        return (
          <button
            type="button"
            key={s.id}
            className="mt-person"
            disabled={review || s.id === "host"}
            onClick={() => focus(s.id)}
          >
            <Avatar index={s.id === "host" ? -1 : i} />
            <span className="mt-grow">
              <strong>{s.name}</strong>
              <small>{modelName(view, s.model)}</small>
            </span>
            <small className={live ? "mt-active" : ""}>
              {t(
                live
                  ? m.phase === "answer"
                    ? "meet.responding"
                    : "meet.activeSeat"
                  : m.pending.includes(s.id)
                    ? "meet.queuedSeat"
                    : m.speeches.some((x) => x.round === m.round && x.seat === s.id)
                      ? "meet.spoken"
                      : "meet.listen",
              )}
            </small>
          </button>
        );
      })}
      <h3>{t("meet.focus")}</h3>
      <small>{m.scene}</small>
      {refs.map((s) => {
        const answer = m.speeches.find((x) => x.round > s.round && x.refs.includes(s.id));
        return (
          <button
            type="button"
            className="mt-quote"
            key={s.id}
            onClick={() => {
              setSide(false);
              jump(`mt-s-${s.id}`);
            }}
          >
            <strong>
              #{s.id} · {name(s.seat)} ·{" "}
              {answer ? `${t("meet.responded")} #${answer.id}` : t("meet.unanswered")}
            </strong>
            <span className="clip">{s.text}</span>
          </button>
        );
      })}
      <h3>{t("meet.usage")}</h3>
      <small>
        {m.tokens.toLocaleString()} / {m.budget.toLocaleString()} ·{" "}
        {t("meet.calls", { count: m.calls })}
      </small>
      <progress max={m.budget} value={m.tokens} />
      {m.blind && (
        <small>
          <Icon name="lock" />
          {t("meet.blind")}
        </small>
      )}
    </>
  );
  return (
    <>
      <header className="mt-head">
        <button
          className="mt-icon"
          type="button"
          data-meet="back"
          title={t("meet.back")}
          onClick={back}
        >
          <Icon name="left" />
        </button>
        <div className="mt-grow">
          <h2 className="clip" title={m.title}>
            {m.title}
          </h2>
          <small>
            {project} · {m.round}/{Math.max(m.rounds, m.round)} ·{" "}
            {m.phase === "summary" ? t("meet.organizing") : label(m.round)}
          </small>
        </div>
        <button
          type="button"
          className="mt-panel-toggle"
          data-meet="focus"
          onClick={() => setSide(true)}
          title={t("meet.focus")}
        >
          <Icon name="sidebar" />
        </button>
        {!review && (
          <>
            <select
              data-meet="mode"
              aria-label={t("meet.mode")}
              disabled={busy || m.closing}
              value={m.automatic ? "auto" : "manual"}
              onChange={(e) => void act({ type: "mode", automatic: e.target.value === "auto" })}
            >
              <option value="auto">{t("meet.automatic")}</option>
              <option value="manual">{t("meet.manualRound")}</option>
            </select>
            {!m.closing && (!final || !waiting) && m.speeches.length > 0 && (
              <button
                type="button"
                data-meet="summary"
                disabled={busy || !!note.trim()}
                onClick={summary}
              >
                {t("meet.early")}
              </button>
            )}
          </>
        )}
        {review ? (
          <button type="button" className="mt-primary" onClick={closeReview}>
            {t("meet.minutes")}
          </button>
        ) : running ? (
          <button
            type="button"
            data-meet="pause"
            disabled={busy}
            onClick={() => void act({ type: "pause" })}
          >
            {t("composer.pause")}
          </button>
        ) : (
          <DeleteMeeting remove={() => void act({ type: "delete" })} />
        )}
      </header>
      <div className="mt-room">
        <div className="mt-tabs mt-rounds">
          {!!m.interventions?.length && (
            <button type="button" data-meet="mine" onClick={() => setMine(true)}>
              <Icon name="chat" />
              {t("meet.mine")} · {m.interventions.length}
            </button>
          )}
          <strong className="mt-progress-title">{t("meet.rounds")}</strong>
          {rounds.map((r) => (
            <button
              type="button"
              disabled={r > m.round}
              aria-pressed={r === m.round && !m.closing}
              key={r}
              onClick={() => jump(`mt-r-${r}`)}
            >
              <b>{r < m.round ? "✓" : r}</b>
              <span>
                {label(r)}
                {r <= m.round && (
                  <small>
                    {t("meet.responses", {
                      count: m.speeches.filter((x) => x.round === r && !x.answers).length,
                      total:
                        r > m.rounds
                          ? m.speeches.filter((x) => x.round === r).length +
                            (m.round === r ? m.pending.length : 0)
                          : m.seats.length,
                    })}
                  </small>
                )}
              </span>
            </button>
          ))}
          <button
            type="button"
            aria-pressed={!!m.closing || review}
            className="mt-progress-end"
            disabled={!review && !m.closing}
            onClick={() => {
              if (review) closeReview();
              else setHistory(false);
            }}
          >
            <b>{review ? "✓" : rounds.length + 1}</b>
            {t("meet.summary")}
          </button>
        </div>
        <div className="mt-main">
          <div
            className="mt-scroll mt-transcript"
            ref={transcript}
            onScroll={(e) => {
              const el = e.currentTarget;
              setHistory(el.scrollHeight - el.scrollTop - el.clientHeight > 65);
            }}
          >
            <div className="mt-host">
              <strong>{t("meet.topic")}</strong>
              <p>{m.scene}</p>
              {m.material && (
                <details>
                  <summary>{t("meet.material")}</summary>
                  <p>{m.material}</p>
                </details>
              )}
            </div>
            {rounds.slice(0, m.round).map((round) => (
              <section className="mt-turns" key={round} id={`mt-r-${round}`}>
                <h3>
                  {round} · {label(round)}
                </h3>
                {m.notes
                  .filter((n) => n.round === round)
                  .map((n) => (
                    <div key={m.notes.indexOf(n)} className="mt-note">
                      @{n.target ? name(n.target) : t("meet.all")} · {n.text}
                    </div>
                  ))}
                <MeetingChat
                  meeting={m}
                  view={view}
                  round={round}
                  reply={(s) => focus(s.seat, s.id)}
                />
                {round === m.round &&
                  running &&
                  m.pending.map((id) => {
                    const live = m.live?.find((v) => v.seat === id);
                    const failed = failures.find((v) => v.seat === id);
                    const role = m.seats.find((s) => s.id === id);
                    return (
                      <article key={id} className="mt-speech" data-meet="speaker" data-seat={id}>
                        <Avatar index={m.seats.findIndex((s) => s.id === id)} />
                        <div>
                          <div className="mt-line">
                            <strong>{name(id)}</strong>
                            <small>{modelName(view, role?.model ?? m.host)}</small>
                            {live && (
                              <small>
                                {t("meet.elapsed", {
                                  seconds: Math.max(
                                    0,
                                    Math.floor((Date.now() - live.started) / 1000),
                                  ),
                                })}
                              </small>
                            )}
                          </div>
                          {live?.text && (
                            <p className="mt-bubble" data-meet="stream">
                              {live.text}
                            </p>
                          )}
                          <small className="mt-typing">
                            {live && <span className="mt-dot" />}
                            {failed?.reason ??
                              t(
                                !live
                                  ? "meet.queuedSeat"
                                  : live.text
                                    ? "meet.writing"
                                    : live.thinking
                                      ? "meet.reasoning"
                                      : live.retrying
                                        ? "meet.retrying"
                                        : "meet.connecting",
                              )}
                          </small>
                        </div>
                      </article>
                    );
                  })}
              </section>
            ))}
            {m.skipped.length > 0 && (
              <small>
                <Icon name="warn" />
                {t("meet.skipped")} {m.skipped.map(name).join(t("common.listSep"))}
              </small>
            )}
            {!review && queued.length > 0 && (
              <div id="mt-queued" className="mt-stack">
                <h3>{t("meet.queued")}</h3>
                {queued.map((n) => (
                  <div className="mt-line mt-note" key={m.notes.indexOf(n)}>
                    <span className="mt-grow">
                      @{n.target ? name(n.target) : t("meet.all")} · {n.text}
                    </span>
                    <button
                      type="button"
                      className="mt-text"
                      disabled={busy}
                      onClick={() => void act({ type: "removeNote", index: m.notes.indexOf(n) })}
                    >
                      {t("meet.undo")}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {paused && (
              <div className="mt-card mt-stack" id="mt-recovery">
                <h3>
                  {t("sched.paused")}
                  {m.phase !== "summary" && (
                    <small>
                      {t("meet.responses", { count: answered, total: answered + m.pending.length })}
                    </small>
                  )}
                </h3>
                {m.pending.map((id) => {
                  const failed = failures.find((v) => v.seat === id);
                  return (
                    <div key={id} className="mt-failure">
                      <div className="mt-line">
                        <Avatar index={m.seats.findIndex((s) => s.id === id)} />
                        <strong className="mt-grow">{name(id)}</strong>
                        <ModelSelect
                          view={view}
                          id={m.seats.find((s) => s.id === id)?.model ?? m.host}
                          disabled={busy}
                          onChange={(model) => {
                            if (window.confirm(t("meet.change", { model: modelName(view, model) })))
                              void act({ type: "change", seat: id, model });
                          }}
                        />
                        {id !== "host" && (
                          <button
                            type="button"
                            data-meet="skip"
                            disabled={busy}
                            onClick={() => void act({ type: "skip", seat: id })}
                          >
                            {t("meet.skip")}
                          </button>
                        )}
                      </div>
                      {failed && <small data-meet="failure">{failed.reason}</small>}
                      {failed?.draft && (
                        <details>
                          <summary>{t("meet.fragment")}</summary>
                          <p className="mt-bubble">{failed.draft}</p>
                        </details>
                      )}
                    </div>
                  );
                })}
                <div className="mt-line">
                  <label>
                    {t("meet.budget")}
                    <input
                      type="number"
                      min="1000"
                      max="2000000"
                      value={budget || ""}
                      onChange={(e) => setBudget(Number(e.target.value))}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={
                      busy ||
                      budget === m.budget ||
                      !Number.isInteger(budget) ||
                      budget < 1000 ||
                      budget > 2000000
                    }
                    onClick={() => void act({ type: "budget", budget })}
                  >
                    {t("common.save")}
                  </button>
                </div>
              </div>
            )}
          </div>
          {!review && (
            <div className="mt-compose">
              {history && (
                <button
                  type="button"
                  className="mt-latest"
                  onClick={() => {
                    setHistory(false);
                    const panel = transcript.current;
                    if (panel) panel.scrollTop = panel.scrollHeight;
                  }}
                >
                  <Icon name="down" />
                  {t("meet.latest")}
                </button>
              )}
              {m.closing && m.status === "waiting" && (
                <div className="mt-line">
                  <small className="mt-grow">{t("meet.drafting")}</small>
                  <button type="button" data-meet="discard" onClick={() => write("")}>
                    {t("meet.discard")}
                  </button>
                </div>
              )}
              {selected && (
                <button type="button" className="mt-quote" onClick={() => setQuote(0)}>
                  <strong>
                    #{selected.id} {name(selected.seat)}
                  </strong>
                  <span className="clip mt-grow">{selected.text}</span>×
                </button>
              )}
              <textarea
                id="mt-note"
                rows={2}
                maxLength={4000}
                data-meet="note"
                aria-label={t("meet.interject")}
                placeholder={t("meet.interject")}
                value={note}
                disabled={busy}
                onChange={(e) => write(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "@" && (!note || /\s$/.test(note))) {
                    const pick = document.querySelector<HTMLSelectElement>(
                      'select[data-meet="target"]',
                    );
                    if (pick?.showPicker) {
                      e.preventDefault();
                      pick.showPicker();
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendNote();
                  }
                }}
              />
              <div className="mt-line mt-controls">
                <select
                  data-meet="target"
                  aria-label={t("meet.people")}
                  title={t("meet.modeHelp")}
                  value={target}
                  onChange={(e) => focus(e.target.value, quote)}
                >
                  <option value="">@ {t("meet.all")}</option>
                  {m.seats.map((s) => (
                    <option value={s.id} key={s.id}>
                      @ {s.name}
                    </option>
                  ))}
                </select>
                {running && m.phase !== "summary" && m.phase !== "answer" && (
                  <select
                    data-meet="timing"
                    aria-label={t("meet.interject")}
                    value={immediate ? "cut" : "after"}
                    onChange={(e) => setImmediate(e.target.value === "cut")}
                  >
                    <option value="after">{t("meet.afterSpeech")}</option>
                    <option value="cut">{t("meet.cut")}</option>
                  </select>
                )}
                <small className="mt-grow clip" role="status">
                  {running
                    ? m.phase === "summary"
                      ? t("meet.organizing")
                      : m.phase === "answer"
                        ? t(m.closing ? "meet.beforeMinutes" : "meet.responding")
                        : t("meet.responses", {
                            count: answered,
                            total: answered + m.pending.length,
                          })
                    : paused
                      ? t("sched.paused")
                      : ""}
                </small>
                {paused && (
                  <button
                    type="button"
                    data-meet="retry"
                    disabled={busy}
                    className="mt-primary"
                    onClick={() => void act({ type: "retry" })}
                  >
                    {t(failures.length ? "meet.again" : "meet.resume")}
                  </button>
                )}
                {waiting &&
                  (final ? (
                    <>
                      <button
                        type="button"
                        data-meet="follow"
                        disabled={busy || m.round >= m.rounds + 10}
                        onClick={() => {
                          setTargets(m.seats.map((s) => s.id));
                          setFollow(true);
                        }}
                      >
                        {t("meet.follow")}
                      </button>
                      <button
                        type="button"
                        data-meet="summary"
                        disabled={busy || !m.speeches.length || !!note.trim()}
                        className="mt-primary"
                        onClick={summary}
                      >
                        {t("meet.summary")}
                      </button>
                    </>
                  ) : note.trim() ? (
                    <button
                      type="button"
                      data-meet="next-note"
                      disabled={busy || !!quote}
                      onClick={() => void sendNote(true)}
                    >
                      {t("meet.sendNext")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-meet="round"
                      className="mt-primary"
                      disabled={busy}
                      onClick={() => void act({ type: "round" })}
                    >
                      {t(
                        roundKind(m.round + 1, m.rounds) === "critique"
                          ? "meet.askNext"
                          : "meet.replyNext",
                      )}
                    </button>
                  ))}
                <button
                  type="button"
                  data-meet="note-send"
                  className="mt-primary mt-send"
                  title={t("composer.send")}
                  disabled={busy || !note.trim()}
                  onClick={() => void sendNote()}
                >
                  <Icon name="up" />
                </button>
              </div>
            </div>
          )}
        </div>
        <aside className="mt-details mt-stack">{details}</aside>
      </div>
      {mine && (
        <MeetingDialog title={t("meet.mine")} close={() => setMine(false)}>
          {m.interventions?.map((q) => (
            <button
              type="button"
              className="mt-quote"
              key={q.id}
              onClick={() => {
                setMine(false);
                jump(`mt-q-${q.id}`);
              }}
            >
              <strong>
                @
                {q.targets.length === m.seats.length
                  ? t("meet.all")
                  : q.targets.map(name).join(t("common.listSep"))}{" "}
                · {q.targets.length - q.remaining.length - q.skipped.length}/{q.targets.length}
              </strong>
              <span className="clip">{q.text}</span>
            </button>
          ))}
        </MeetingDialog>
      )}
      {side && (
        <MeetingDialog
          title={t("meet.focus")}
          close={() => setSide(false)}
          footer={
            <button type="button" data-meet="close-focus" onClick={() => setSide(false)}>
              {t("common.close")}
            </button>
          }
        >
          {details}
        </MeetingDialog>
      )}
      {follow && (
        <MeetingDialog
          title={t("meet.follow")}
          close={() => setFollow(false)}
          footer={
            <>
              <small className="mt-grow">{t("meet.calls", { count: targets.length })}</small>
              <button
                type="button"
                className="mt-primary"
                data-meet="ask"
                disabled={busy || !targets.length || !note.trim()}
                onClick={() => void sendNote()}
              >
                {t("composer.send")}
              </button>
            </>
          }
        >
          {m.seats.map((s) => (
            <label className="mt-check" key={s.id}>
              <input
                type="checkbox"
                checked={targets.includes(s.id)}
                onChange={(e) =>
                  setTargets(
                    e.target.checked ? [...targets, s.id] : targets.filter((id) => id !== s.id),
                  )
                }
              />
              {s.name} · {modelName(view, s.model)}
            </label>
          ))}
          <textarea
            rows={5}
            maxLength={4000}
            data-meet="follow-text"
            placeholder={t("meet.note")}
            aria-label={t("meet.note")}
            value={note}
            onChange={(e) => write(e.target.value)}
          />
          <small>{t("meet.share")}</small>
        </MeetingDialog>
      )}
    </>
  );
}
