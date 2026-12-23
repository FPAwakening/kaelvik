import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  budgetFor,
  type MeetingDraft,
  type MeetingView,
  type Seat,
  sameModel,
  titleOf,
} from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import {
  Avatar,
  DeleteMeeting,
  MeetingDialog,
  ModelSelect,
  modelName,
  RoundsSelect,
} from "./MeetingParts.js";
import type { MeetingProps } from "./Meetings.js";

function draftOf({
  automatic,
  title,
  scene,
  seats,
  rounds,
  blind,
  host,
  budget,
  material,
}: MeetingDraft): MeetingDraft {
  return {
    automatic: automatic === true,
    title,
    scene,
    seats,
    rounds,
    blind,
    host,
    budget,
    material,
  };
}

function seatReady(view: MeetingView, seats: Seat[], seat: Seat) {
  return (
    seat.name.trim() &&
    seat.duty.trim() &&
    view.models.some((m) => m.id === seat.model) &&
    !seats.some(
      (s) => s.id !== seat.id && s.name.trim().toLowerCase() === seat.name.trim().toLowerCase(),
    )
  );
}

export function MeetingSetup({
  meeting,
  view,
  manual,
  project,
  busy,
  act,
  back,
  onSettings,
}: MeetingProps & { manual: boolean; project: string; onSettings: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState(() => draftOf(meeting));
  const [step, setStep] = useState(
    (meeting.seats.length > 0 && meeting.scene.trim()) || meeting.phase === "recommend" ? 1 : 0,
  );
  const [auto, setAuto] = useState(!manual && meeting.seats.length === 0);
  const [edit, setEdit] = useState<Seat>();
  const [previous, setPrevious] = useState<Seat[]>();
  const [recommending, setRecommending] = useState(meeting.phase === "recommend");
  const [saved, setSaved] = useState(draft);
  const attempted = useRef<MeetingDraft | null>(null);
  const { title, scene, seats, host, rounds, material, budget, blind } = draft;
  const sparse =
    !!scene.trim() &&
    (scene.trim().length < 5 || (title + scene).replace(/[\s\p{P}]/gu, "").length < 14);
  const change = (patch: Partial<MeetingDraft>) => setDraft({ ...draft, ...patch });
  const changed = saved !== draft;
  const active = meeting.status === "running" || recommending;
  const starting = active && meeting.direct === true;
  const progress = meeting.live?.find((s) => s.seat === "host");
  const canRecommend = Boolean(view.main && scene.trim() && !active);
  const invalid =
    seats.length < 2 ||
    seats.some((s) => !seatReady(view, seats, s)) ||
    !view.models.some((m) => m.id === host);
  const save = async () => {
    if (!changed) return meeting;
    attempted.current = draft;
    const result = await act({ type: "save", draft });
    if (result) setSaved(draft);
    return result;
  };
  const saveIdle = useEffectEvent(() => {
    if (!busy && !active && attempted.current !== draft) void save();
  });
  useEffect(() => {
    if (
      saved === draft ||
      active ||
      busy ||
      !Number.isInteger(draft.budget) ||
      draft.budget < 1000 ||
      draft.budget > 2000000
    )
      return;
    const timer = setTimeout(saveIdle, 850);
    return () => clearTimeout(timer);
  }, [saved, active, busy, draft]);
  useEffect(() => {
    if (!recommending || busy || meeting.status === "running") return;
    const updated = draftOf(meeting);
    attempted.current = null;
    setDraft(updated);
    setSaved(updated);
    setRecommending(false);
    if (meeting.error && !meeting.seats.length) {
      setStep(0);
      setAuto(true);
    } else setAuto(false);
  }, [meeting, recommending, busy]);

  const recommend = async (fill = false) => {
    setStep(1);
    setPrevious(seats.length ? seats : undefined);
    setRecommending(true);
    const result = await act({ type: "recommend", draft, fill });
    if (!result) setRecommending(false);
  };
  const leave = async () => {
    if (active || (await save())) back();
  };
  const next = async () => {
    if (step === 0 && auto) {
      await recommend();
      return;
    }
    if (step < 2) {
      setStep(step + 1);
      return;
    }
    const persisted = await save();
    if (persisted) await act({ type: "round" }, persisted);
  };
  const add = () =>
    setEdit({
      id: crypto.randomUUID(),
      model: view.models[seats.length % view.models.length]?.id ?? host,
      name: "",
      duty: "",
      output: "",
      locked: true,
    });
  const defaults = () => {
    const roles = (["architect", "test", "audit"] as const).map((key, index) => ({
      id: crypto.randomUUID(),
      model: view.models[index % view.models.length]?.id ?? host,
      name: t(`meet.${key}`),
      duty: t(`meet.${key}.duty`),
      output: t(`meet.${key}.output`),
      locked: false,
    }));
    change({ seats: roles });
    setAuto(false);
    setStep(1);
  };
  const replace = (seat: Seat) =>
    change({
      seats: seats.some((s) => s.id === seat.id)
        ? seats.map((s) => (s.id === seat.id ? seat : s))
        : [...seats, seat],
    });
  const move = (seat: Seat, to: number) => {
    const others = seats.filter((s) => s.id !== seat.id);
    others.splice(to, 0, seat);
    change({ seats: others });
  };
  const validStep =
    step === 0
      ? scene.trim() && view.models.length && (!auto || canRecommend)
      : step === 1
        ? !invalid
        : !invalid &&
          budget >= 1000 &&
          budget <= 2000000 &&
          Number.isInteger(budget) &&
          budget > meeting.tokens;
  return (
    <>
      <header className="mt-head">
        <button data-meet="back" className="mt-text" type="button" disabled={busy} onClick={leave}>
          <Icon name="chat" />
          {t("meet.title")}
        </button>
        <Icon name="right" />
        <strong className="mt-grow clip">{t("meet.new")}</strong>
        {meeting.id && !active && <DeleteMeeting remove={() => void act({ type: "delete" })} />}
        {changed && !active ? (
          <button type="button" className="mt-text" disabled={busy} onClick={() => void save()}>
            {t("meet.save")}
          </button>
        ) : (
          meeting.id && !active && <small>{t("meet.saved")}</small>
        )}
      </header>
      <div key={step} className="mt-scroll">
        <div className={`mt-content mt-step mt-step-${step}`}>
          <div className="mt-steps">
            {(["meet.describe", "meet.roles", "meet.confirm"] as const).map((label, i) => (
              <span key={label} data-current={i <= step}>
                <b>{i < step ? "✓" : i + 1}</b>
                {t(label)}
              </span>
            ))}
          </div>
          {view.models.length === 0 && (
            <div className="mt-line">
              <span>{t("meet.modelNone")}</span>
              <button type="button" onClick={onSettings}>
                {t("nav.settings")}
              </button>
            </div>
          )}
          {step === 0 ? (
            <>
              <h1>{t("meet.question")}</h1>
              <div className="mt-card mt-form">
                <label>
                  {t("meet.topic")}
                  <input
                    type="text"
                    data-meet="title"
                    value={title}
                    placeholder={titleOf(scene) || t("meet.titleAuto")}
                    maxLength={128}
                    onChange={(e) => change({ title: e.target.value })}
                  />
                </label>
                <label>
                  {t("meet.scene")}
                  <textarea
                    data-meet="scene"
                    rows={4}
                    value={scene}
                    placeholder={t("meet.hint")}
                    maxLength={12000}
                    onChange={(e) => change({ scene: e.target.value })}
                  />
                </label>
                {auto && (sparse || (!changed && meeting.error)) && (
                  <div className="mt-guidance" data-meet="guidance">
                    <small role="status">{t("meet.sparse")}</small>
                    <div className="mt-line">
                      <button
                        type="button"
                        data-meet="example"
                        disabled={
                          scene.includes(t("meet.sample")) ||
                          scene.length + t("meet.sample").length >= 12000
                        }
                        onClick={() => {
                          change({
                            scene: `${scene.trim()}\n${t("meet.sample")}`.trim().slice(0, 12000),
                          });
                          document
                            .querySelector<HTMLTextAreaElement>('[data-meet="scene"]')
                            ?.focus();
                        }}
                      >
                        {t("meet.example")}
                      </button>
                      {!seats.length && (
                        <button
                          type="button"
                          data-meet="defaults"
                          disabled={!scene.trim() || !view.models.length || busy}
                          onClick={defaults}
                        >
                          {t("meet.defaults")}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <small>
                  <Icon name="folder" />
                  {project}
                </small>
              </div>
              <div className="mt-choices">
                {[true, false].map((suggest) => (
                  <button
                    key={String(suggest)}
                    type="button"
                    data-meet={suggest ? "auto" : "manual"}
                    aria-pressed={auto === suggest}
                    onClick={() => setAuto(suggest)}
                    disabled={suggest && !view.main}
                  >
                    <strong>
                      <Icon name={suggest ? "spark" : "sliders"} />
                      {t(suggest ? "meet.auto" : "meet.manual")}
                    </strong>
                    <small>
                      {suggest
                        ? t("meet.autoHint", { model: modelName(view, view.main) })
                        : t("meet.manualHint")}
                    </small>
                  </button>
                ))}
              </div>
              {auto && (
                <small>
                  <Icon name="lock" />
                  {t("meet.inputs")}
                </small>
              )}
            </>
          ) : step === 1 ? (
            <>
              <div className="mt-line">
                <h1 className="mt-grow">{t(starting ? "meet.working" : "meet.assignment")}</h1>
                {!starting && (
                  <button
                    data-meet="recommend"
                    type="button"
                    disabled={
                      !canRecommend || busy || (seats.length === 5 && seats.every((s) => s.locked))
                    }
                    onClick={() => void recommend(seats.every((s) => s.locked))}
                  >
                    <Icon name="refresh" />
                    {t(seats.every((s) => s.locked) ? "meet.fill" : "meet.rearrange")}
                  </button>
                )}
              </div>
              {active ? (
                <div className="mt-card mt-line" role="status">
                  <Icon name="spark" />
                  <span className="mt-grow" data-meet="recommending">
                    {modelName(view, view.main)} ·{" "}
                    {t(
                      progress?.writing
                        ? "meet.working"
                        : progress?.thinking
                          ? "meet.reasoning"
                          : progress?.retrying
                            ? "meet.retrying"
                            : "meet.connecting",
                    )}
                    {progress && (
                      <>
                        {" "}
                        ·{" "}
                        {t("meet.elapsed", {
                          seconds: Math.max(0, Math.floor((Date.now() - progress.started) / 1000)),
                        })}
                      </>
                    )}
                    {starting && <small>{t("meet.startNext")}</small>}
                  </span>
                  <button type="button" onClick={() => void act({ type: "pause" })}>
                    {t("job.stop")}
                  </button>
                </div>
              ) : (
                <>
                  {previous && (
                    <div className="mt-line">
                      <span className="mt-grow">{t("meet.suggested")}</span>
                      <button
                        type="button"
                        onClick={() => {
                          change({ seats: previous });
                          setPrevious(undefined);
                        }}
                      >
                        <Icon name="undo" />
                        {t("meet.restore")}
                      </button>
                    </div>
                  )}
                  <div className="mt-host mt-line">
                    <Avatar index={-1} />
                    <div className="mt-grow">
                      <strong>{t("meet.host")}</strong>
                      <small>{t("meet.hostHint")}</small>
                    </div>
                    <ModelSelect
                      view={view}
                      id={host}
                      onChange={(value) => change({ host: value })}
                    />
                  </div>
                  <div className="mt-line">
                    <h3>{t("meet.seats")}</h3>
                    <small className="mt-grow">
                      {t("meet.counts", {
                        seats: seats.length,
                        models: new Set(seats.map((s) => s.model).filter(Boolean)).size,
                      })}
                    </small>
                    {seats.length === 0 && (
                      <button
                        type="button"
                        data-meet="defaults"
                        disabled={!view.models.length}
                        onClick={defaults}
                      >
                        {t("meet.defaults")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="mt-text"
                      data-meet="add"
                      onClick={add}
                      disabled={seats.length >= 5}
                    >
                      <Icon name="plus" />
                      {t("meet.add")}
                    </button>
                  </div>
                  {sameModel(seats) && (
                    <small data-meet="one-model">
                      <Icon name="warn" />
                      {t(view.models.length > 1 ? "meet.oneModel" : "meet.onlyModel")}
                    </small>
                  )}
                  {seats.length > 0 && (
                    <div className="mt-card mt-table">
                      {seats.map((s, index) => (
                        <div className="mt-seat" key={s.id} data-meet="seat">
                          <div className="mt-title">
                            <Avatar index={index} />
                            <strong>{s.name}</strong>
                          </div>
                          <ModelSelect
                            view={view}
                            id={s.model}
                            onChange={(model) => replace({ ...s, model, locked: true })}
                          />
                          <button
                            type="button"
                            className="mt-duty"
                            title={`${s.duty}\n${s.output}`}
                            onClick={() => setEdit(s)}
                          >
                            <span>{s.duty}</span>
                            <small>{s.output}</small>
                          </button>
                          <div className="mt-actions">
                            <button
                              type="button"
                              className="mt-icon"
                              data-meet="lock"
                              aria-pressed={s.locked}
                              title={t(s.locked ? "meet.unlock" : "meet.lock")}
                              onClick={() => replace({ ...s, locked: !s.locked })}
                            >
                              <Icon name="lock" />
                            </button>
                            <button
                              type="button"
                              className="mt-icon"
                              data-meet="edit"
                              title={t("common.edit")}
                              onClick={() => setEdit(s)}
                            >
                              <Icon name="pen" />
                            </button>
                            <button
                              type="button"
                              className="mt-icon"
                              title={t("admin.pr.up")}
                              disabled={index === 0}
                              onClick={() => move(s, index - 1)}
                            >
                              <Icon name="up" />
                            </button>
                            <button
                              type="button"
                              className="mt-icon"
                              title={t("admin.pr.down")}
                              disabled={index === seats.length - 1}
                              onClick={() => move(s, index + 1)}
                            >
                              <Icon name="down" />
                            </button>
                            <button
                              type="button"
                              className="mt-icon"
                              title={t("linked.remove")}
                              onClick={() =>
                                change({ seats: seats.filter((other) => other.id !== s.id) })
                              }
                            >
                              <Icon name="x" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <small>
                    <Icon name="lock" />
                    {t("meet.lockHint")}
                  </small>
                  {invalid && (
                    <small>
                      {t(
                        seats.length < 2
                          ? "meet.atLeast"
                          : [host, ...seats.map((s) => s.model)].some(
                                (id) => !view.models.some((v) => v.id === id),
                              )
                            ? "meet.pick"
                            : "meet.required",
                      )}
                    </small>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              <h1>{t("meet.confirmTitle")}</h1>
              <p>{title.trim() ? title : titleOf(scene)}</p>
              <div className="mt-columns">
                <div className="mt-card mt-stack">
                  <h3>{t("meet.roles")}</h3>
                  {[...seats, { id: "host", name: t("meet.host"), model: host }].map((s, i) => (
                    <div className="mt-line" key={s.id}>
                      <Avatar index={s.id === "host" ? -1 : i} />
                      <strong className="mt-grow">{s.name}</strong>
                      <small>{modelName(view, s.model)}</small>
                    </div>
                  ))}
                  <label htmlFor="mt-setup-rounds">
                    {t("meet.rounds")}
                    <RoundsSelect
                      id="mt-setup-rounds"
                      value={rounds}
                      onChange={(next) =>
                        change({
                          rounds: next,
                          ...(budget === budgetFor(material, rounds)
                            ? { budget: budgetFor(material, next) }
                            : {}),
                        })
                      }
                    />
                  </label>
                  <small>{t("meet.roundsHint")}</small>
                  <label className="mt-check">
                    <input
                      type="checkbox"
                      checked={blind}
                      onChange={(e) => change({ blind: e.target.checked })}
                    />
                    {t("meet.blind")}
                  </label>
                  <label>
                    {t("meet.material")}
                    <textarea
                      rows={2}
                      placeholder={t("meet.share")}
                      value={material}
                      maxLength={50000}
                      onChange={(e) => change({ material: e.target.value })}
                    />
                  </label>
                </div>
                <div className="mt-card mt-stack">
                  <h3>{t("meet.mode")}</h3>
                  <div className="mt-modes">
                    {[true, false].map((v) => (
                      <button
                        type="button"
                        key={String(v)}
                        data-meet={v ? "automatic" : "manual-round"}
                        aria-pressed={!!draft.automatic === v}
                        onClick={() => change({ automatic: v })}
                      >
                        {t(v ? "meet.automatic" : "meet.manualRound")}
                      </button>
                    ))}
                  </div>
                  <small>
                    {t(draft.automatic ? "meet.autoHintRound" : "meet.manualHintRound")}
                  </small>
                  <h3>{t("meet.plan")}</h3>
                  <h1>{t("meet.calls", { count: rounds * seats.length + 1 })}</h1>
                  <small>
                    {rounds} × {seats.length} + 1 · {t("meet.host")}
                  </small>
                  <small>{t("meet.costExtra")}</small>
                  <label>
                    {t("meet.budget")}
                    <input
                      type="number"
                      min="1000"
                      max="2000000"
                      value={budget || ""}
                      onChange={(e) => change({ budget: Number(e.target.value) })}
                    />
                  </label>
                  <small>{t("meet.used", { tokens: meeting.tokens.toLocaleString() })}</small>
                  <small>
                    <Icon name="lock" />
                    {t("meet.share")}
                  </small>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      <footer className="mt-footer">
        <button
          type="button"
          disabled={busy}
          onClick={() => (step && !active ? setStep(step - 1) : void leave())}
        >
          <Icon name="left" />
          {t(step && !active ? "meet.prev" : "meet.back")}
        </button>
        <small className="mt-grow">
          {step === 0 && auto ? t("meet.calls", { count: 1 }) : step === 2 ? t("meet.safe") : ""}
        </small>
        {!starting && (
          <button
            type="button"
            data-meet="next"
            className="mt-primary"
            disabled={busy || active || !validStep}
            onClick={() => void next()}
          >
            {t(
              step === 0 && auto
                ? sparse
                  ? "meet.tryAnyway"
                  : "meet.recommend"
                : step === 2
                  ? draft.automatic
                    ? "meet.beginAuto"
                    : "meet.begin"
                  : "meet.next",
            )}
            <Icon name="right" />
          </button>
        )}
      </footer>
      {edit && (
        <Editor
          initial={edit}
          seats={seats}
          view={view}
          close={() => setEdit(undefined)}
          submit={(seat) => {
            replace(seat);
            setEdit(undefined);
          }}
        />
      )}
    </>
  );
}

function Editor({
  initial,
  seats,
  view,
  close,
  submit,
}: {
  initial: Seat;
  seats: Seat[];
  view: MeetingView;
  close: () => void;
  submit: (s: Seat) => void;
}) {
  const t = useT();
  const [seat, setSeat] = useState({ ...initial, locked: true });
  const update = (patch: Partial<Seat>) => setSeat({ ...seat, ...patch });
  return (
    <MeetingDialog
      title={t("meet.edit")}
      close={close}
      footer={
        <>
          {seats.length < 5 && seats.some((s) => s.id === seat.id) && (
            <button
              type="button"
              disabled={!seatReady(view, seats, seat)}
              onClick={() => setSeat({ ...seat, id: crypto.randomUUID(), name: "" })}
            >
              {t("ctx.copy")}
            </button>
          )}
          <span className="mt-grow" />
          <button type="button" onClick={close}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="mt-primary"
            data-meet="role-save"
            disabled={!seatReady(view, seats, seat)}
            onClick={() => submit(seat)}
          >
            {t("meet.saveRole")}
          </button>
        </>
      }
    >
      <div className="mt-line">
        {(["architect", "audit", "test"] as const).map((key) => (
          <button
            type="button"
            key={key}
            onClick={() =>
              update({
                name: t(`meet.${key}`),
                duty: t(`meet.${key}.duty`),
                output: t(`meet.${key}.output`),
              })
            }
          >
            {t(`meet.${key}`)}
          </button>
        ))}
      </div>
      <label>
        {t("meet.role")}
        <input
          data-meet="role-name"
          value={seat.name}
          maxLength={60}
          onChange={(e) => update({ name: e.target.value })}
        />
      </label>
      <label htmlFor="mt-role-model">
        {t("meet.model")}
        <ModelSelect
          control="mt-role-model"
          view={view}
          id={seat.model}
          onChange={(model) => update({ model })}
        />
      </label>
      <label>
        {t("meet.duty")}
        <textarea
          rows={4}
          data-meet="role-duty"
          value={seat.duty}
          maxLength={2000}
          onChange={(e) => update({ duty: e.target.value })}
        />
      </label>
      <label>
        {t("meet.output")}
        <textarea
          rows={3}
          data-meet="role-output"
          value={seat.output}
          maxLength={2000}
          onChange={(e) => update({ output: e.target.value })}
        />
      </label>
      <label className="mt-check">
        <input
          type="checkbox"
          checked={seat.locked}
          onChange={(e) => update({ locked: e.target.checked })}
        />
        {t("meet.lock")}
      </label>
      {!seatReady(view, seats, seat) && <small>{t("meet.required")}</small>}
    </MeetingDialog>
  );
}
