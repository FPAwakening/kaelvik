import { useRef, useState } from "react";
import type { Bridge } from "../../shared.js";
import { useT } from "./i18n.js";

type References = Awaited<ReturnType<Bridge["marketMcpReferences"]>>;

export function McpReferences() {
  const t = useT();
  const [items, setItems] = useState<References>();
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const load = async () => {
    const current = ++sequence.current;
    setItems(undefined);
    setFailed(false);
    try {
      const next = await window.kaelvik.marketMcpReferences();
      if (current === sequence.current) setItems(next);
    } catch {
      if (current === sequence.current) setFailed(true);
    }
  };
  return (
    <details
      className="card mcp-tools"
      data-mcp-references=""
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
        else {
          sequence.current++;
          setItems(undefined);
        }
      }}
    >
      <summary>{t("set.mcp.reference.title")}</summary>
      <p className="sub">{t("set.mcp.reference.hint")}</p>
      <button className="btn" type="button" onClick={() => void load()}>
        {t("set.mcp.reference.refresh")}
      </button>
      {failed ? (
        <p role="alert">{t("set.mcp.reference.failed")}</p>
      ) : items === undefined ? (
        <p className="sub">{t("set.mcp.reference.loading")}</p>
      ) : items.length === 0 ? (
        <p className="sub">{t("set.mcp.reference.empty")}</p>
      ) : (
        items.map((server) => (
          <div key={server.serverId} data-mcp-reference={server.serverId}>
            <p>
              <b>{server.name}</b> ·{" "}
              <span className="sub">
                {t(server.ready ? "set.mcp.reference.ready" : "set.mcp.reference.off")}
              </span>
            </p>
            <p>
              serverId: <code>{server.serverId}</code>
            </p>
            {server.tools.length === 0 ? (
              <p className="sub">{t("set.mcp.reference.noTools")}</p>
            ) : (
              <ul>
                {server.tools.map((tool) => (
                  <li key={tool}>
                    <code>{tool}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))
      )}
    </details>
  );
}
