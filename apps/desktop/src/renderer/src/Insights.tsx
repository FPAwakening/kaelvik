import type { Locale, MessageKey, Translate } from "@kaelvik/i18n";
import { type CSSProperties, useEffect, useState } from "react";
import { type InsightRange, projectName, type UsageInsights, type UsageRow } from "../../shared.js";
import { useLocale, useT } from "./i18n.js";
import { Fit } from "./ui.js";

const RANGES: readonly InsightRange[] = ["today", "7d", "30d", "all"];
const TIME_PARTS = [
  ["waitMs", "insights.time.wait", "var(--warn)"],
  ["thinkMs", "insights.time.think", "var(--accent-fg)"],
  ["outputMs", "insights.time.output", "var(--ok)"],
  ["toolMs", "insights.time.tool", "var(--accent)"],
  ["otherMs", "insights.time.other", "var(--faint)"],
] as const satisfies readonly (readonly [keyof UsageInsights["time"], MessageKey, string])[];

/** Numbers, days and durations written the way the chosen language writes them. */
function writers(locale: Locale, t: Translate) {
  // Significant digits keep compact figures short enough for the stat cards:
  // 51916000 -> "5190万", never clipped into "5191.…".
  const compact = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumSignificantDigits: 4,
  });
  const whole = new Intl.NumberFormat(locale);
  const tenths = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const day = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" });
  const dayHour = new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
  });
  const moment = new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return {
    compact: (value: number) => compact.format(value),
    whole: (value: number) => whole.format(value),
    percent: (part: number, of: number) => (of > 0 ? `${Math.round((part / of) * 100)}%` : "—"),
    // Prices are in whatever currency the person entered them in, so no symbol is assumed.
    money: (value: number) =>
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: value > 0 && value < 1 ? 4 : 2,
      }).format(value),
    /** `YYYY-MM-DD` as a local day. */
    day: (text: string) => {
      const [year = 0, month = 1, date = 1] = text.split("-").map(Number);
      return day.format(new Date(year, month - 1, date));
    },
    /** `YYYY-MM-DD HH` as day plus clock hour, for the trend's end labels. */
    dayHour: (text: string) => dayHour.format(bucket(text)),
    moment: (iso: string) => moment.format(new Date(iso)),
    duration: (ms: number) => {
      const seconds = Math.round(ms / 1000);
      // Short stretches keep a decimal: a run of a few hundred milliseconds is not "0 seconds".
      if (ms < 10_000) return t("duration.s", { s: tenths.format(ms / 1000) });
      if (seconds < 60) return t("duration.s", { s: seconds });
      if (seconds < 3600) {
        return t("duration.ms", { m: Math.floor(seconds / 60), s: seconds % 60 });
      }
      return t("duration.hm", {
        h: Math.floor(seconds / 3600),
        m: Math.floor((seconds % 3600) / 60),
      });
    },
  };
}

/** A trend bucket key — `YYYY-MM-DD` or `YYYY-MM-DD HH` — as a local Date. */
function bucket(text: string): Date {
  const [day, hh] = text.split(" ");
  const [year = 0, month = 1, date = 1] = (day ?? "").split("-").map(Number);
  return new Date(year, month - 1, date, Number(hh ?? 0));
}

type Writers = ReturnType<typeof writers>;

const tokensOf = (row: { inputTokens: number; outputTokens: number }) =>
  row.inputTokens + row.outputTokens;

function costOf(row: UsageRow, w: Writers, t: Translate): string {
  if (row.pricedRuns === 0) return t("insights.cost.unknown");
  const prefix = row.partial || row.pricedRuns < row.runs ? "≥" : "";
  return prefix + w.money(row.cost);
}

function Trend({
  data,
  hourly,
  w,
  t,
}: {
  data: UsageInsights["trend"];
  hourly: boolean;
  w: Writers;
  t: Translate;
}) {
  const top = Math.max(1, ...data.map(tokensOf));
  return (
    <div className="card insight-wide">
      <h5>
        {t(hourly ? "insights.trend.hourly" : "insights.trend")}
        <span className="insight-legend">
          <i style={{ background: "var(--accent)" }} />
          {t("insights.legend.input")}
          <i style={{ background: "var(--ok)" }} />
          {t("insights.legend.output")}
        </span>
      </h5>
      <div className="insight-bars">
        {data.map((point) => {
          const label = t("insights.trend.point", {
            day: hourly ? w.dayHour(point.at) : w.day(point.at),
            input: w.whole(point.inputTokens),
            output: w.whole(point.outputTokens),
          });
          return (
            <div key={point.at} className="insight-bar" role="img" aria-label={label}>
              <em className="insight-tip" aria-hidden="true">
                {label}
              </em>
              <i
                style={{ height: `${(point.outputTokens / top) * 100}%`, background: "var(--ok)" }}
              />
              <i
                style={{
                  height: `${(point.inputTokens / top) * 100}%`,
                  background: "var(--accent)",
                }}
              />
            </div>
          );
        })}
      </div>
      {/* One slot under each bar, laid out like the bar row, so the first and
          last labels sit centered under their bars at any count. Hourly slots
          are only wide enough for the bare hour digit; the full span, dates
          included, gets its own line underneath. */}
      <div className={`insight-axis${hourly ? " hourly" : ""}`}>
        {data.map((point, index) => {
          const atEnd = index === 0 || index === data.length - 1;
          const label = hourly
            ? atEnd || bucket(point.at).getHours() % 6 === 0
              ? String(bucket(point.at).getHours())
              : ""
            : atEnd
              ? w.day(point.at)
              : "";
          return <span key={point.at}>{label}</span>;
        })}
      </div>
      {hourly && data.length > 0 && (
        <div className="meta insight-span">
          {w.dayHour((data[0] as (typeof data)[number]).at)} –{" "}
          {w.dayHour((data[data.length - 1] as (typeof data)[number]).at)}
        </div>
      )}
    </div>
  );
}

function TimeSpent({ data, w, t }: { data: UsageInsights; w: Writers; t: Translate }) {
  const total = data.time.totalMs;
  return (
    <div className="card insight-wide">
      <h5>{t("insights.time")}</h5>
      {data.totals.timedRuns < data.totals.runs && (
        <div className="meta">
          {t("insights.timed.partial", { timed: data.totals.timedRuns, runs: data.totals.runs })}
        </div>
      )}
      <div className="insight-stack">
        {TIME_PARTS.map(([key, , colour]) => (
          <i
            key={key}
            style={{
              width: `${total > 0 ? (data.time[key] / total) * 100 : 0}%`,
              background: colour,
            }}
          />
        ))}
      </div>
      <div className="insight-parts">
        {TIME_PARTS.map(([key, label, colour]) => (
          <div key={key}>
            <i style={{ background: colour }} />
            <span className="clip">{t(label)}</span>
            <b>{w.duration(data.time[key])}</b>
            <small>{w.percent(data.time[key], total)}</small>
          </div>
        ))}
      </div>
    </div>
  );
}

/** How many of the calendar's newest days the shown range covers; the calendar itself always spans the same weeks. */
const RANGE_DAYS: Record<InsightRange, number> = {
  today: 1,
  "7d": 7,
  "30d": 30,
  all: Number.POSITIVE_INFINITY,
};

function Activity({
  data,
  range,
  w,
  t,
}: {
  data: UsageInsights["activity"];
  range: InsightRange;
  w: Writers;
  t: Translate;
}) {
  // The calendar keeps its weeks whatever range is shown, for context; the
  // days the figures above count are the lit ones, and the scale is theirs.
  const first = Math.max(0, data.length - RANGE_DAYS[range]);
  const top = Math.max(1, ...data.slice(first).map((cell) => cell.tokens));
  // The first column starts on the weekday of the first day, so each row is one weekday.
  const lead = data[0] === undefined ? 0 : new Date(`${data[0].day}T00:00:00`).getDay();
  const level = (tokens: number) => (tokens === 0 ? 0 : Math.min(4, Math.ceil((tokens / top) * 4)));
  const weeks = Math.max(1, Math.ceil((lead + data.length) / 7));
  return (
    <div className="card insight-wide">
      <h5>
        {t("insights.activity")} · {t(`insights.range.${range}`)}
        <span className="insight-legend">
          {t("insights.activity.less")}
          {[0, 1, 2, 3, 4].map((step) => (
            <i key={step} className="insight-cell" data-level={step} />
          ))}
          {t("insights.activity.more")}
        </span>
      </h5>
      <div className="insight-calendar" style={{ "--weeks": weeks } as CSSProperties}>
        {Array.from({ length: lead }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed blanks before the first day.
          <i key={`lead-${index}`} className="insight-cell blank" />
        ))}
        {data.map((cell, index) => (
          <i
            key={cell.day}
            className={`insight-cell${index < first ? " outside" : ""}`}
            data-level={level(cell.tokens)}
            role="img"
            title={t("insights.activity.cell", {
              day: w.day(cell.day),
              tokens: w.whole(cell.tokens),
              runs: cell.runs,
            })}
          />
        ))}
      </div>
    </div>
  );
}

/** A table of rows that each total some runs: by model, by project or by conversation. */
function Breakdown<Row extends UsageRow>({
  title,
  first,
  rows,
  name,
  extra = [],
  w,
  t,
}: {
  title: string;
  first: string;
  rows: readonly Row[];
  name: (row: Row) => { text: string; key: string; dim?: boolean };
  extra?: readonly (readonly [heading: string, cell: (row: Row) => string])[];
  w: Writers;
  t: Translate;
}) {
  if (rows.length === 0) return null;
  return (
    <>
      <div className="sect">{title}</div>
      <div className="insight-table">
        <table>
          <thead>
            <tr>
              <th>{first}</th>
              {extra.map(([heading]) => (
                <th key={heading}>{heading}</th>
              ))}
              <th className="num">{t("insights.col.runs")}</th>
              <th className="num">{t("insights.col.tokens")}</th>
              <th className="num">{t("insights.col.cost")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const shown = name(row);
              return (
                <tr key={shown.key}>
                  <td className={shown.dim === true ? "name dim" : "name"} title={shown.text}>
                    {shown.text}
                  </td>
                  {extra.map(([heading, cell]) => (
                    <td key={heading} title={cell(row)}>
                      {cell(row)}
                    </td>
                  ))}
                  <td className="num">{w.whole(row.runs)}</td>
                  <td className="num" title={w.whole(tokensOf(row))}>
                    {w.compact(tokensOf(row))}
                  </td>
                  <td className="num">{costOf(row, w, t)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Where the tokens, the money and the time went: the ledger's figures for a stretch of time. */
export function Insights() {
  const t = useT();
  const locale = useLocale();
  const w = writers(locale, t);
  const [range, setRange] = useState<InsightRange>("7d");
  const [data, setData] = useState<UsageInsights>();
  useEffect(() => {
    let current = true;
    void window.kaelvik.usageInsights(range).then((found) => {
      if (current) setData(found);
    });
    return () => {
      current = false;
    };
  }, [range]);

  const totals = data?.totals;
  return (
    <section className="view on insights">
      <div className="wrap">
        <div className="row">
          <h1>{t("insights.title")}</h1>
          <span className="range-tabs insight-ranges" role="tablist">
            {RANGES.map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={range === key}
                onClick={() => setRange(key)}
              >
                {t(`insights.range.${key}`)}
              </button>
            ))}
          </span>
        </div>
        <p className="sub">{t("insights.note")}</p>
        {data?.incomplete && (
          <p className="sub warn" role="alert">
            {t("main.budget.incomplete")}
          </p>
        )}
        {data === undefined && (
          <div className="card insight-loading" role="status">
            <i />
            {t("insights.loading")}
          </div>
        )}
        {data !== undefined && totals !== undefined && totals.runs === 0 && (
          <div className="card insight-empty">{t("insights.empty")}</div>
        )}
        {data !== undefined && totals !== undefined && totals.runs > 0 && (
          <>
            <div className="grid insight-stats">
              <div className="card">
                <h5>{t("insights.tokens")}</h5>
                <Fit className="big" title={w.whole(tokensOf(totals))}>
                  {w.compact(tokensOf(totals))}
                </Fit>
                <div className="meta">
                  {t("insights.tokens.detail", {
                    input: w.compact(totals.inputTokens),
                    output: w.compact(totals.outputTokens),
                  })}
                </div>
              </div>
              <div className="card">
                <h5>{t("insights.cost")}</h5>
                <Fit className="big">{costOf(totals, w, t)}</Fit>
                <div className="meta">
                  {totals.pricedRuns === 0
                    ? t("insights.cost.none")
                    : totals.partial
                      ? t("insights.cost.knownOnly")
                      : totals.pricedRuns < totals.runs
                        ? t("insights.cost.partial", {
                            priced: totals.pricedRuns,
                            runs: totals.runs,
                          })
                        : ""}
                </div>
              </div>
              <div className="card">
                <h5>{t("insights.cache")}</h5>
                <Fit className="big">{w.percent(totals.cachedInputTokens, totals.inputTokens)}</Fit>
                <div className="meta">
                  {t("insights.cache.detail", { cached: w.compact(totals.cachedInputTokens) })}
                </div>
              </div>
              <div className="card">
                <h5>{t("insights.sessions")}</h5>
                <Fit className="big">{w.whole(totals.sessions)}</Fit>
                <div className="meta">{t("insights.sessions.detail", { runs: totals.runs })}</div>
              </div>
              <div className="card">
                <h5>{t("insights.tools")}</h5>
                <Fit className="big">{w.whole(totals.toolCalls)}</Fit>
                <div className="meta">
                  {t("insights.tools.detail", { count: totals.modelCalls })}
                </div>
              </div>
              <div className="card">
                <h5>{t("insights.active")}</h5>
                <Fit className="big" title={w.duration(data.time.totalMs)}>
                  {w.duration(data.time.totalMs)}
                </Fit>
                <div className="meta">
                  {data.outputPerSecond === undefined
                    ? ""
                    : t("insights.speed", { rate: Math.round(data.outputPerSecond) })}
                </div>
              </div>
            </div>
            <div className="insight-charts">
              <Trend data={data.trend} hourly={data.granularity === "hour"} w={w} t={t} />
              {totals.timedRuns > 0 && <TimeSpent data={data} w={w} t={t} />}
            </div>
            <div className="insight-lower">
              <Activity data={data.activity} range={range} w={w} t={t} />
              <div className="insight-tables-side">
                <Breakdown
                  title={t("insights.byModel")}
                  first={t("insights.col.model")}
                  rows={data.models}
                  name={(row) => ({ key: row.name, text: row.name })}
                  w={w}
                  t={t}
                />
                <Breakdown
                  title={t("insights.byProject")}
                  first={t("insights.col.project")}
                  rows={data.projects}
                  name={(row) => ({ key: row.name, text: projectName(row.name) })}
                  w={w}
                  t={t}
                />
              </div>
            </div>
            <Breakdown
              title={t("insights.bySession")}
              first={t("insights.col.session")}
              rows={data.sessions}
              name={(row) => ({
                key: row.id,
                text: row.title ?? t("insights.session.untitled"),
                dim: row.title === undefined,
              })}
              extra={[
                [
                  t("insights.col.project"),
                  (row) => (row.project === undefined ? "" : projectName(row.project)),
                ],
                [t("insights.col.model"), (row) => row.model ?? ""],
                [t("insights.col.last"), (row) => w.moment(row.lastAt)],
              ]}
              w={w}
              t={t}
            />
          </>
        )}
      </div>
    </section>
  );
}
