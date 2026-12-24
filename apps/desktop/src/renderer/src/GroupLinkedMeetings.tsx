import { useEffect, useState } from "react";
import { useT } from "./i18n.js";

export function GroupLinkedMeetings({
  project,
  group,
  open,
}: {
  project: string;
  group: string;
  open: (id: string) => void;
}) {
  const t = useT();
  const [links, setLinks] =
    useState<Awaited<ReturnType<typeof window.kaelvik.meetingGroupLinks>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    setLinks(undefined);
    void window.kaelvik.meetingGroupLinks(project, group).then(
      (value) => {
        if (current) setLinks(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [project, group]);
  if (failed) return <p role="alert">{t("meeting.storage")}</p>;
  if (!links) return <p role="status">{t("common.loading")}</p>;
  if (!links.length) return <p>{t("group.ui.noLinkedMeetings")}</p>;
  return (
    <ul className="gc-audit-list">
      {links.map((link) => (
        <li key={link.id}>
          <button
            type="button"
            data-group="open-linked-meeting"
            data-id={link.id}
            onClick={() => open(link.id)}
          >
            {link.title}
          </button>
          <small>
            {" "}
            · {t(link.returned ? "group.ui.linkedReturned" : "group.ui.linkedPending")}
          </small>
        </li>
      ))}
    </ul>
  );
}
