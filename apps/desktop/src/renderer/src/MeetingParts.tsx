import { type ReactNode, useEffect, useRef } from "react";
import { MAX_ROUNDS, type MeetingView, MIN_ROUNDS } from "../../meetings.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";

export function RoundsSelect({
  id,
  value,
  onChange,
  disabled = false,
}: {
  id: string;
  value: number;
  onChange: (rounds: number) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <select
      id={id}
      data-meet="rounds"
      aria-label={t("meet.rounds")}
      title={t("meet.roundsHint")}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
    >
      {Array.from({ length: MAX_ROUNDS - MIN_ROUNDS + 1 }, (_, i) => MIN_ROUNDS + i).map((n) => (
        <option key={n} value={n}>
          {t("meet.roundsCount", { count: n })}
        </option>
      ))}
    </select>
  );
}

export function modelName(view: MeetingView, id: string) {
  return view.models.find((m) => m.id === id)?.name ?? id;
}

export function ModelSelect({
  control,
  view,
  id,
  onChange,
  disabled = false,
}: {
  control?: string;
  view: MeetingView;
  id: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <select
      id={control}
      data-meet={control === "mt-task-model" ? "task-model" : "role-model"}
      aria-label={t("meet.model")}
      value={id}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {!view.models.some((m) => m.id === id) && (
        <option value={id} disabled>
          {t("meet.pick")}
        </option>
      )}
      {view.models.map((model) => (
        <option key={model.id} value={model.id}>
          {model.name}
        </option>
      ))}
    </select>
  );
}

const faces = [0, 1, 2, 5, 6, 3, 4].map(
  (i) => new URL(`./meeting-faces/${i}.svg`, import.meta.url).href,
);

export function Avatar({ index }: { index: number }) {
  return (
    <img
      className="mt-avatar"
      src={faces.at(index === -1 ? -2 : index === -2 ? -1 : index)}
      alt=""
    />
  );
}

export function MeetingDialog({
  title,
  close,
  children,
  footer,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
    };
  }, []);
  return (
    <dialog
      className="mt-dialog"
      ref={ref}
      aria-label={title}
      onPointerUp={(e) => {
        if (e.target !== e.currentTarget) return;
        const box = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < box.left ||
          e.clientY < box.top ||
          e.clientX > box.right ||
          e.clientY > box.bottom
        )
          close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="mt-head">
        <h2 className="mt-grow">{title}</h2>
        <button
          type="button"
          data-meet="close-dialog"
          className="mt-icon"
          aria-label={t("common.close")}
          onClick={close}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="mt-scroll mt-stack">{children}</div>
      {footer && <div className="mt-footer">{footer}</div>}
    </dialog>
  );
}
export function DeleteMeeting({ remove }: { remove: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      data-meet="delete"
      className="mt-text mt-delete"
      onClick={() => {
        if (window.confirm(t("meet.delete"))) remove();
      }}
    >
      {t("common.delete")}
    </button>
  );
}
