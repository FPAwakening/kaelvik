import type { SetStateAction } from "react";
import type { Attachment } from "../../shared.js";

export interface FileDraft {
  revision: string;
  text: string;
  saving?: Promise<unknown>;
}

// Window-local: unsent messages, attachments and edits never go into browser storage.
export class SessionDrafts {
  readonly files = new Map<string, FileDraft>();
  editing: string | undefined;
  readonly #listeners = new Set<() => void>();
  #message = { text: "", attached: [] as Attachment[] };

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  message = () => this.#message;
  setText = (next: SetStateAction<string>) => {
    const text = typeof next === "function" ? next(this.#message.text) : next;
    if (text === this.#message.text) return;
    this.#message = { ...this.#message, text };
    for (const listener of this.#listeners) listener();
  };
  setAttached = (next: SetStateAction<Attachment[]>) => {
    const attached = typeof next === "function" ? next(this.#message.attached) : next;
    this.#message = { ...this.#message, attached };
    for (const listener of this.#listeners) listener();
  };
}

const windowsDrafts = new Map<string, Map<string, SessionDrafts>>();

export function draftsFor(workspace: string | null, session: string | undefined): SessionDrafts {
  if (!workspace || !session) return new SessionDrafts();
  let project = windowsDrafts.get(workspace);
  if (!project) {
    project = new Map();
    windowsDrafts.set(workspace, project);
  }
  let drafts = project.get(session);
  if (!drafts) {
    drafts = new SessionDrafts();
    project.set(session, drafts);
  }
  return drafts;
}

export function discardDrafts(workspace: string, session?: string): void {
  if (session === undefined) windowsDrafts.delete(workspace);
  else windowsDrafts.get(workspace)?.delete(session);
}
