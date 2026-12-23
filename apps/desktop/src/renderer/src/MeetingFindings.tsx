import { type Meeting, type Speech, sameModel } from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";

/** What a seat did with its own proposal, and what it said changed its mind. */
export function Stance({ stance }: { stance: NonNullable<Speech["stance"]> }) {
  const t = useT();
  const unsupported = stance.kind !== "retain" && !stance.basis.length && !stance.user;
  return (
    <>
      <span
        className={`mt-pill mt-stance ${stance.kind === "retain" ? "ok" : "pending"}`}
        data-meet="stance"
        data-stance={stance.kind}
      >
        {t(`meet.stance.${stance.kind}`)}
      </span>
      {unsupported && (
        <small className="mt-unsupported" data-meet="no-basis" title={t("meet.noBasisHint")}>
          <Icon name="warn" />
          {t("meet.noBasis")}
        </small>
      )}
    </>
  );
}

export function MeetingFindings({
  meeting: m,
  review,
}: {
  meeting: Meeting;
  review: (id: number) => void;
}) {
  const t = useT();
  const name = (id: number) => {
    const seat = m.speeches.find((s) => s.id === id)?.seat;
    return m.seats.find((s) => s.id === seat)?.name ?? "";
  };
  const cite = (refs: number[]) =>
    refs.map((id) => (
      <button key={id} type="button" className="mt-text mt-cite" onClick={() => review(id)}>
        #{id} {name(id)}
      </button>
    ));
  const found = m.findings;
  const changed = m.speeches.filter((s) => s.stance && s.stance.kind !== "retain");
  const alone = sameModel(m.speeches.filter((s) => !s.answers));
  if (!found && !changed.length && !alone) return null;
  return (
    <div className="mt-card mt-stack mt-findings" data-meet="findings">
      {found?.conclusion && (
        <section>
          <h3>{t("meet.conclusion")}</h3>
          <p>{found.conclusion}</p>
        </section>
      )}
      {found && (
        <section data-meet="disputes">
          <h3>
            {t("meet.disputes")}
            {found.disputes.length > 0 && (
              <span className="mt-pill pending">{found.disputes.length}</span>
            )}
          </h3>
          {found.disputes.map((d) => (
            <div key={d.topic} className="mt-dispute" data-meet="dispute">
              <strong>{d.topic}</strong>
              <ul>
                {d.positions.map((p) => (
                  <li key={p.view}>
                    {p.view} {cite(p.refs)}
                  </li>
                ))}
              </ul>
              {d.settle && <small>{t("meet.settle", { text: d.settle })}</small>}
            </div>
          ))}
          {found.disputes.length === 0 && found.dropped === 0 && (
            <small>{t("meet.noDisputes")}</small>
          )}
          {found.dropped > 0 && <small>{t("meet.dropped", { count: found.dropped })}</small>}
        </section>
      )}
      {found && found.minority.length > 0 && (
        <section data-meet="minority">
          <h3>{t("meet.minority")}</h3>
          <ul>
            {found.minority.map((v) => (
              <li key={v.view}>
                {v.view} {cite(v.refs)}
                {v.reason && <small>{t("meet.minorityWhy", { text: v.reason })}</small>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {found?.overturn && (
        <section>
          <h3>{t("meet.overturn")}</h3>
          <p>{found.overturn}</p>
        </section>
      )}
      {changed.length > 0 && (
        <section data-meet="stances">
          <h3>{t("meet.stances")}</h3>
          {changed.map((s) => (
            <div key={s.id} className="mt-line">
              {cite([s.id])}
              {s.stance && <Stance stance={s.stance} />}
              {s.stance && (s.stance.basis.length > 0 || s.stance.user) && (
                <small>
                  {t("meet.basis")} {cite(s.stance.basis)}
                  {s.stance.user && t("meet.basisUser")}
                </small>
              )}
            </div>
          ))}
        </section>
      )}
      {alone && (
        <small data-meet="one-model">
          <Icon name="warn" />
          {t("meet.oneModelDone")}
        </small>
      )}
    </div>
  );
}
