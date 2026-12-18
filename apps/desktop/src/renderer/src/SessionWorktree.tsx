/**
 * The strip between the header and the transcript: the worktree's bar,
 * the writable subagents' rows, and the diff panels either opens. The
 * two controllers (`useWorktreeCtl`, `useSubagentsCtl`) live here so the
 * review view can share `wt.apply` without owning the state.
 */
import { useEffect, useState } from "react";
import type { SubagentChange, SubagentView } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import { SUBAGENT_STATE_KEYS, SUBAGENT_TAGS, SUBAGENT_VERIFY } from "./labels.js";
import { patchFiles } from "./patch.js";
import { Diff } from "./rows.js";

export interface WorktreeInfo {
  branch: string;
  path: string;
  base: string;
}

export interface WorktreeCtl {
  worktree: WorktreeInfo | null;
  worktreeDiff: { files: string[]; patch: string } | undefined;
  apply: () => Promise<void>;
  remove: () => Promise<void>;
  showDiff: () => Promise<void>;
  closeDiff: () => void;
}

export function useWorktreeCtl(note: (text: string) => void): WorktreeCtl {
  const t = useT();
  /** The git worktree this conversation works in, when it has one. */
  const [worktree, setWorktree] = useState<WorktreeInfo | null>(null);
  const [worktreeDiff, setWorktreeDiff] = useState<{ files: string[]; patch: string }>();
  useEffect(() => {
    void window.kaelvik.worktree().then(setWorktree);
  }, []);
  const showDiff = async () => {
    const result = await window.kaelvik.worktreeDiff();
    if (result.error !== undefined) note(result.error);
    else setWorktreeDiff(result);
  };
  const apply = async () => {
    const result = await window.kaelvik.applyWorktree();
    note(result.message);
    if (result.ok) setWorktreeDiff(undefined);
  };
  const remove = async () => {
    if (!window.confirm(t("sess.worktree.discard.confirm"))) return;
    const result = await window.kaelvik.removeWorktree();
    if (result.message !== undefined) note(result.message);
    if (result.ok) {
      setWorktree(null);
      setWorktreeDiff(undefined);
    }
  };
  return {
    worktree,
    worktreeDiff,
    apply,
    remove,
    showDiff,
    closeDiff: () => setWorktreeDiff(undefined),
  };
}

export interface SubagentsCtl {
  subagents: SubagentView[];
  subagentDiff: { id: string; files: SubagentChange[]; patch: string } | undefined;
  showDiff: (id: string) => Promise<void>;
  merge: (id: string) => Promise<void>;
  discard: (id: string) => Promise<void>;
  closeDiff: () => void;
}

export function useSubagentsCtl(note: (text: string) => void): SubagentsCtl {
  const t = useT();
  /** Writable subagents of this conversation, each in a worktree of its own. */
  const [subagents, setSubagents] = useState<SubagentView[]>([]);
  /** The subagent whose changes are open, with them. */
  const [subagentDiff, setSubagentDiff] = useState<{
    id: string;
    files: SubagentChange[];
    patch: string;
  }>();
  useEffect(() => {
    void window.kaelvik.subagents().then(setSubagents);
    const stop = window.kaelvik.onEvent((event) => {
      if (event.type !== "subagent_state") return;
      setSubagents((known) => {
        const at = known.findIndex((item) => item.id === event.view.id);
        if (at < 0) return [...known, event.view];
        const next = [...known];
        next[at] = event.view;
        return next;
      });
    });
    return () => {
      stop();
    };
  }, []);
  const showDiff = async (id: string) => {
    if (subagentDiff?.id === id) {
      setSubagentDiff(undefined);
      return;
    }
    const result = await window.kaelvik.subagentDiff(id);
    if (result.error !== undefined) note(result.error);
    else setSubagentDiff({ id, files: result.files, patch: result.patch });
  };
  const merge = async (id: string) => {
    const result = await window.kaelvik.mergeSubagent(id);
    note(result.message);
    if (result.ok && subagentDiff?.id === id) setSubagentDiff(undefined);
  };
  const discard = async (id: string) => {
    if (!window.confirm(t("sess.subagent.discard.confirm", { id }))) return;
    const result = await window.kaelvik.discardSubagent(id);
    if (result.message !== undefined) note(result.message);
    if (subagentDiff?.id === id) setSubagentDiff(undefined);
  };
  return {
    subagents,
    subagentDiff,
    showDiff,
    merge,
    discard,
    closeDiff: () => setSubagentDiff(undefined),
  };
}

function DiffPanel({
  title,
  patch,
  extra,
  onClose,
}: {
  title: string;
  patch: string;
  extra?: string;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className={`wt-diff${extra === undefined ? "" : ` ${extra}`}`}>
      <div className="wt-diff-head">
        <b>{title}</b>
        <button type="button" className="icon-btn" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" size={12} />
        </button>
      </div>
      {patch === "" ? (
        <p className="sub">{t("sess.diff.empty")}</p>
      ) : (
        patchFiles(patch).map((file) => (
          <div className="wt-file" key={file.path}>
            <code className="wt-file-name">{file.path}</code>
            {file.binary ? (
              <p className="sub">{t("sess.diff.binary")}</p>
            ) : file.hunks === "" ? (
              <p className="sub">{t("sess.diff.perm")}</p>
            ) : (
              <Diff text={file.hunks} />
            )}
          </div>
        ))
      )}
    </div>
  );
}

export function WorktreeArea({
  wt,
  sa,
  busy,
}: {
  wt: WorktreeCtl;
  sa: SubagentsCtl;
  busy: boolean;
}) {
  const t = useT();
  const visible = sa.subagents.filter((item) => item.state !== "empty");
  /** Folded/open as the person last left it; unset folds away a list of two or more. */
  const [held, setHeld] = useState<boolean>();
  const open = held ?? visible.length <= 1;
  const pending = visible.filter(
    (item) => item.state === "ready" || item.state === "conflict",
  ).length;
  return (
    <div className="wt-area">
      {wt.worktree !== null && (
        <div className="wt-bar">
          <span className="sub">{t("sess.worktree.bar", { branch: wt.worktree.branch })}</span>
          <button type="button" className="btn" onClick={() => void wt.showDiff()}>
            {t("sess.worktree.diff")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void wt.apply()}
          >
            {t("sess.worktree.apply")}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void wt.remove()}>
            {t("sess.worktree.discard")}
          </button>
        </div>
      )}
      {visible.length > 0 && (
        <section className={`sa-list${open ? "" : " folded"}`} aria-label={t("sess.subagents")}>
          {visible.length > 1 && (
            <button
              type="button"
              className="sa-head"
              aria-expanded={open}
              onClick={() => setHeld(!open)}
            >
              <Icon name={open ? "down" : "right"} size={11} />
              <span>{t("sess.subagents")}</span>
              <span className="sub">{visible.length}</span>
              {pending > 0 && (
                <span className="tag sa-pending">
                  {t("sess.subagents.pending", { count: pending })}
                </span>
              )}
            </button>
          )}
          <div className="sa-rows">
            {visible.map((item) => {
              const added = item.files.reduce((sum, file) => sum + file.added, 0);
              const removed = item.files.reduce((sum, file) => sum + file.removed, 0);
              const pending = item.state === "ready" || item.state === "conflict";
              const verify = item.verification;
              const verifyMeta = verify === undefined ? undefined : SUBAGENT_VERIFY[verify.status];
              return (
                <div className={`sa-row ${item.state}`} key={item.id} data-subagent={item.id}>
                  <Icon name="branch" size={12} />
                  <code>{item.id}</code>
                  <span className="clip sa-title" title={item.title}>
                    {item.title}
                  </span>
                  <span className={`tag ${SUBAGENT_TAGS[item.state] ?? ""}`}>
                    {t(SUBAGENT_STATE_KEYS[item.state] ?? ("sub.state.failed" as const))}
                  </span>
                  {verify !== undefined && (
                    <span
                      className={`tag sa-verify ${verifyMeta?.[1] ?? ""}`}
                      data-verify={verify.status}
                      title={
                        verify.note ??
                        t("sub.verify.hint", {
                          round: verify.round,
                          max: verify.maxRounds,
                        })
                      }
                    >
                      {verifyMeta === undefined ? verify.status : t(verifyMeta[0])}
                    </span>
                  )}
                  {item.files.length > 0 && (
                    <span className="sub">
                      {t("sess.subagent.files", {
                        count: item.files.length,
                        added,
                        removed,
                      })}
                    </span>
                  )}
                  {item.message !== undefined && (
                    <span className="sub clip sa-message" title={item.message}>
                      {item.message}
                    </span>
                  )}
                  <span className="grow" />
                  {pending && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void sa.showDiff(item.id)}
                      >
                        {sa.subagentDiff?.id === item.id
                          ? t("sess.subagent.collapse")
                          : t("sess.subagent.show")}
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => void sa.merge(item.id)}
                      >
                        {t("sess.subagent.merge")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void sa.discard(item.id)}
                      >
                        {t("sess.worktree.discard")}
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
      {sa.subagentDiff !== undefined && (
        <DiffPanel
          title={t("sess.diff.subagent", {
            id: sa.subagentDiff.id,
            count: sa.subagentDiff.files.length,
          })}
          patch={sa.subagentDiff.patch}
          extra="sa-diff"
          onClose={sa.closeDiff}
        />
      )}
      {wt.worktreeDiff !== undefined && (
        <DiffPanel
          title={t("sess.diff.worktree", {
            base: wt.worktree?.base.slice(0, 8) ?? "",
            count: wt.worktreeDiff.files.length,
          })}
          patch={wt.worktreeDiff.patch}
          onClose={wt.closeDiff}
        />
      )}
    </div>
  );
}
