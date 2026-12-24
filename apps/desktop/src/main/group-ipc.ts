import { createHash, randomUUID } from "node:crypto";
import type {
  Group,
  GroupAction,
  GroupDraft,
  GroupMember,
  GroupMessage,
  GroupPreview,
  GroupRequest,
  GroupTask,
  GroupView,
} from "../groups.js";
import { ctx, handle, runForProject } from "./context.js";
import {
  checkDependencies,
  continuedMemberIdentity,
  currentTopic,
  eligible,
  groupTask,
  makeGroup,
  memberOf,
  nextReplies,
  proposeTask,
  relay,
  transitionGroup,
} from "./group-domain.js";
import {
  abortGroupExecution,
  type GroupExecutionUpdate,
  groupExecutionStatus,
  groupExecutionTarget,
  startGroupExecution,
} from "./group-execution.js";
import { registerGroupHistoryIpc } from "./group-history.js";
import {
  appendMeetingMinutes,
  type GroupMeetingBridge,
  type GroupMeetingReturn,
} from "./group-meeting.js";
import { groupRequest, prepareCall, recommendGroup, streamGroup } from "./group-model.js";
import { GroupRecords } from "./group-records.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import { conversationExcerpt } from "./meeting-context.js";
import { ensure } from "./meeting-domain.js";
import { meetingCatalog, meetingGuard, type ResolveModel } from "./meeting-model.js";
import { completeHistory } from "./session-history.js";

function identity(host: Host, project: string) {
  const policy = host.policy();
  ensure(project && project === ctx().workspace && policy.project?.role !== "none", "denied");
  return JSON.stringify([
    project,
    host.account.user?.id ?? "",
    host.account.user?.provider ?? "",
    host.serverAtStart.url,
    host.serverAtStart.policyKey,
    policy.project?.key ?? "",
  ]);
}

interface Running {
  group: string;
  project: string;
  controller: AbortController;
  text: string;
  held: number;
}
export function registerGroupIpc(host: Host, resolve: ResolveModel): GroupMeetingBridge {
  const stores = new Map<string, GroupRecords>();
  const runs = new Map<string, Running>();
  const pumping = new Set<string>();
  const taskReserve = new Map<string, number>();
  const starting = new Map<string, boolean>();
  const reservedWrites = new Map<string, string>();
  let recommending = false;
  const held = () =>
    [...runs.values()].reduce((n, r) => n + r.held, 0) +
    [...taskReserve.values()].reduce((n, r) => n + r, 0);
  const key = (g: string, m: string) => `${g}:${m}`;
  function records(project: string) {
    const scope = identity(host, project);
    let store = stores.get(scope);
    if (!store) {
      store = new GroupRecords(scope, (id, last) => {
        // Never dispatch fresh work after its durable authority has been lost.
        for (const run of runs.values()) {
          if (run.group === id && run.project === project) run.controller.abort();
        }
        for (const task of last?.tasks ?? []) {
          if (task.status !== "running" || !task.sessionId) continue;
          if (starting.has(task.sessionId)) starting.set(task.sessionId, false);
          abortGroupExecution(host, project, task.sessionId);
        }
      });
      stores.set(scope, store);
    }
    return store;
  }
  function check(store: GroupRecords, project: string) {
    ensure(identity(host, project) === store.scope, "denied");
  }
  function modelBinding(model: string) {
    const info = host.info();
    const catalog = meetingCatalog(host);
    const option = catalog.models.find((v) => v.id === model);
    ensure(option, "denied");
    const binding = createHash("sha256")
      .update(
        JSON.stringify([
          info.viaGateway,
          host.policy(),
          info.viaGateway ? host.orgModel() : host.settings.byId(model),
        ]),
      )
      .digest("hex");
    return { binding, modelName: option.name };
  }
  /** Persisted only inside the encrypted group record. Credentials are never included
   * in a renderer view or an execution-target preview. Rotating a credential requires
   * a fresh user confirmation before the old group's material reaches that identity.
   */
  function memberIdentity(model: string) {
    const info = host.info();
    ensure(
      meetingCatalog(host).models.some((v) => v.id === model),
      "denied",
    );
    let identity: unknown;
    if (info.viaGateway) {
      identity = [
        "gateway",
        host.account.user?.id,
        host.serverAtStart.url,
        host.serverAtStart.policyKey,
        model,
      ];
    } else {
      const p = host.settings.byId(model);
      ensure(p, "denied");
      identity = [
        "local",
        model,
        p.baseUrl.replace(/\/+$/, ""),
        p.model,
        p.protocol ?? "openai",
        p.apiKey,
      ];
    }
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }
  function verifiedIdentity(g: Group, member: GroupMember): string | undefined {
    try {
      const current = memberIdentity(member.model);
      if (member.binding !== undefined)
        return continuedMemberIdentity(current, member.binding, undefined, undefined);
      // For older records, only a previously completed request with an identical
      // saved private configuration can establish continuity. Never match by name.
      const prior = g.messages.findLast(
        (m) =>
          m.sender === member.id && m.model === member.model && m.state === "done" && m.binding,
      );
      return continuedMemberIdentity(
        current,
        undefined,
        prior?.binding,
        prior ? modelBinding(member.model).binding : undefined,
      );
    } catch {
      return undefined;
    }
  }
  function requireMember(g: Group, member: GroupMember) {
    const identity = verifiedIdentity(g, member);
    if (!identity) throw new Error(t("group.main.rebind"));
    return identity;
  }
  function bindMembers(g: Group) {
    for (const member of g.members) member.binding = memberIdentity(member.model);
  }
  function bindEditedMembers(g: Group, previous: Group, confirmed: string[] | undefined) {
    ensure(
      confirmed === undefined ||
        (Array.isArray(confirmed) && confirmed.every((id) => g.members.some((m) => m.id === id))),
    );
    const selected = new Set(confirmed ?? []);
    for (const member of g.members) {
      const before = previous.members.find((m) => m.id === member.id);
      const current = memberIdentity(member.model);
      if (
        !before ||
        selected.has(member.id) ||
        (before.model === member.model && verifiedIdentity(previous, before) === current)
      ) {
        member.binding = current;
      } else {
        // Merely editing the title, duties or other settings never rebinds a
        // private history to a different identity.
        if (before.model !== member.model) throw new Error(t("group.main.rebind"));
        if (before.binding) member.binding = before.binding;
      }
    }
  }
  function bindQueued(g: Group) {
    for (const reply of g.messages)
      if (reply.state === "queued" && !reply.binding && reply.model) {
        try {
          const member = memberOf(g, reply.sender);
          member.binding = requireMember(g, member);
          Object.assign(reply, modelBinding(reply.model));
        } catch {
          reply.state = "failed";
          reply.error = t("group.main.rebind");
        }
      }
  }
  function visible(g: Group) {
    return {
      ...g,
      members: g.members.map((member) => {
        const { binding: _binding, ...view } = member;
        return { ...view, needsRebind: !verifiedIdentity(g, member) };
      }),
      messages: g.messages.map((m) => {
        const running = runs.get(key(g.id, m.id));
        const { binding: _binding, ...publicMessage } = m;
        return running && m.state === "running"
          ? { ...publicMessage, text: running.text }
          : publicMessage;
      }),
    };
  }
  async function get(store: GroupRecords, id: string) {
    const value = (await store.list()).find((g) => g.id === id);
    ensure(value, "stale");
    return value;
  }
  // Saving the reservation and unique reply ID precedes the request. If the process dies,
  // the persisted reservation is never released without an actual report.
  async function speak(store: GroupRecords, project: string, g: Group, m: GroupMessage) {
    const k = key(g.id, m.id);
    const controller = new AbortController();
    let call: ReturnType<typeof prepareCall> | undefined;
    const run: Running = { group: g.id, project, controller, text: "", held: 0 };
    runs.set(k, run);
    try {
      const reserved = await store.update(
        g.id,
        (next) => {
          ensure(next);
          check(store, project);
          const reply = next.messages.find((v) => v.id === m.id);
          if (reply?.state !== "queued" || !nextReplies(next).some((v) => v.id === m.id)) return;
          const topic = currentTopic(next);
          const member = memberOf(next, reply.sender);
          try {
            requireMember(next, member);
            ensure(
              reply.model === member.model && reply.binding === modelBinding(member.model).binding,
              "stale",
            );
            call = prepareCall(
              host,
              resolve,
              project,
              topic.id,
              member.model,
              groupRequest(next, reply, meetingGuard(host).mask),
              topic.budget - topic.tokens,
              held(),
            );
            run.held = call.reserve;
            reply.usage = call.reserve;
            topic.tokens += call.reserve;
            reply.state = "running";
          } catch (error) {
            reply.state = "failed";
            reply.error =
              error instanceof Error ? meetingGuard(host).mask(error.message) : t("meeting.failed");
          }
          return next;
        },
        "request.reserve",
        m.id,
      );
      if (!call || !reserved?.messages.some((v) => v.id === m.id && v.state === "running")) return;
      const result = await streamGroup(
        call,
        controller.signal,
        (text) => {
          if (!controller.signal.aborted) run.text = text;
        },
        () => {
          check(store, project);
          ensure(m.model && m.binding === modelBinding(m.model).binding, "stale");
        },
      );
      const charge = call.reserve;
      await store.update(
        g.id,
        (next) => {
          const reply = next?.messages.find((v) => v.id === m.id);
          if (!next || !reply) return;
          const topic = next.topics.find((v) => v.id === reply.topic);
          if (topic) topic.tokens = Math.max(0, topic.tokens - charge) + result.tokens;
          reply.usage = result.tokens;
          if (reply.state === "running") {
            reply.state = controller.signal.aborted
              ? "interrupted"
              : result.error
                ? "failed"
                : "done";
            reply.text = result.text;
            if (result.error) reply.error = result.error;
            if (reply.state === "done" && (result.relay || result.proposal)) {
              try {
                check(store, project);
                if (result.relay) relay(next, reply, result.relay);
                else if (
                  result.proposal &&
                  proposeTask(next, reply, result.proposal, meetingCatalog(host)) &&
                  !reply.text
                )
                  reply.text = result.proposal.title;
                bindQueued(next);
              } catch {
                /* No new request under changed scope. */
              }
            }
          }
          return next;
        },
        "request.settle",
        m.id,
      );
    } catch {
      controller.abort();
      call?.finish();
      await store
        .update(
          g.id,
          (next) => {
            const reply = next?.messages.find((v) => v.id === m.id);
            if (!next || !reply || !["queued", "running"].includes(reply.state)) return;
            reply.state = "failed";
            reply.error = t("meeting.storage");
            return next;
          },
          "request.fail",
          m.id,
        )
        .catch(() => undefined);
    } finally {
      runs.delete(k);
      void pump(store, project, g.id);
    }
  }
  async function pump(store: GroupRecords, project: string, id: string) {
    if (pumping.has(id)) return;
    pumping.add(id);
    try {
      check(store, project);
      const g = await get(store, id);
      const available = nextReplies(g).filter((m) => !runs.has(key(id, m.id)));
      // A canceled stream may still be settling usage. Don't start another call for that seat meanwhile.
      const inFlight = [...runs.entries()].filter(([, r]) => r.group === id);
      const occupied = new Set(
        inFlight.map(([k]) => g.messages.find((m) => k === key(id, m.id))?.sender),
      );
      const retiring = inFlight.filter(
        ([k]) => !g.messages.some((m) => m.state === "running" && k === key(id, m.id)),
      ).length;
      for (const m of available
        .filter((m) => !occupied.has(m.sender))
        .slice(0, Math.max(0, 2 - retiring)))
        void speak(store, project, g, m);
    } catch {
      /* A closed or switched window can't launch queued work. */
    } finally {
      pumping.delete(id);
    }
  }
  async function updateTask(
    store: GroupRecords,
    group: string,
    id: string,
    update: GroupExecutionUpdate,
    project: string,
  ) {
    return store.update(
      group,
      (g) => {
        const task = g?.tasks.find((t) => t.id === id);
        if (!g || !task || !["running", "unknown", "review"].includes(task.status)) return;
        try {
          check(store, project);
        } catch {
          if (task.sessionId) taskReserve.delete(task.sessionId);
          if (task.status === "running") {
            task.status = "unknown";
            g.paused = true;
            return g;
          }
          return;
        }
        if (update.sessionId && update.sessionId !== task.sessionId) return;
        if (task.status === "review" && update.status === "running") return;
        const actual = task.sessionId
          ? host.usageLedger.budget(project, task.sessionId).conversation.tokens
          : 0;
        const finalStatus =
          task.stopRequested && update.status === "done" ? "failed" : update.status;
        const active = finalStatus === "running";
        const usage = active
          ? Math.max(task.usage ?? 0, actual)
          : Math.max(task.status === "unknown" ? (task.usage ?? 0) : 0, actual);
        const masked =
          task.stopRequested && update.status === "done"
            ? t("meeting.run.interrupted")
            : update.result
              ? meetingGuard(host).mask(update.result).slice(0, 16000)
              : task.result;
        if (task.status === finalStatus && task.result === masked && task.usage === usage) return;
        const topic = g.topics.find((v) => v.id === task.topic);
        if (topic) topic.tokens = Math.max(0, topic.tokens - (task.usage ?? 0)) + usage;
        task.usage = usage;
        task.status = finalStatus;
        if (finalStatus === "done" && update.resultVersion)
          task.resultVersion = update.resultVersion;
        else delete task.resultVersion;
        if (masked !== undefined) task.result = masked;
        if (!active && task.sessionId) taskReserve.delete(task.sessionId);
        if (task.sessionId && (finalStatus === "done" || finalStatus === "failed"))
          reservedWrites.delete(task.sessionId);
        return g;
      },
      "task.update",
      id,
    );
  }
  async function view(project: string): Promise<GroupView> {
    const store = records(project);
    for (const g of await store.list()) {
      for (const task of g.tasks) {
        check(store, project);
        if (!task.sessionId || !["running", "unknown", "review"].includes(task.status)) continue;
        const update = await groupExecutionStatus(host, project, task.sessionId, task);
        if (update) {
          try {
            await updateTask(store, g.id, task.id, update, project);
          } catch (error) {
            if (!store.failedGroups().some((row) => row.id === g.id)) throw error;
            break;
          }
        }
      }
      void pump(store, project, g.id);
    }
    check(store, project);
    return {
      ...meetingCatalog(host),
      groups: (await store.list()).map(visible),
      storageWarnings: store.failedGroups(),
    };
  }
  async function preview(
    project: string,
    id: string,
    action: Extract<GroupAction, { type: "send" }>,
  ): Promise<GroupPreview> {
    ensure(action?.type === "send");
    const store = records(project);
    const draft = structuredClone(await get(store, id));
    check(store, project);
    const count = draft.messages.length;
    transitionGroup(draft, action, meetingCatalog(host));
    const mask = meetingGuard(host).mask;
    return {
      recipients: draft.messages.slice(count + 1).map((reply) => {
        const request = groupRequest(draft, reply, mask);
        const payload = request.messages[0];
        const member = memberOf(draft, reply.sender);
        requireMember(draft, member);
        return {
          id: member.id,
          name: mask(member.name),
          model: member.model,
          material:
            payload?.role === "user" ? JSON.stringify(JSON.parse(payload.content), null, 2) : "",
        };
      }),
    };
  }
  async function taskTarget(project: string, groupId: string, taskId: string) {
    const store = records(project);
    const g = await get(store, groupId);
    const task = groupTask(g, taskId);
    eligible(g, task, meetingCatalog(host));
    requireMember(g, memberOf(g, task.member));
    if (["write", "execute"].includes(task.mode)) {
      ensure(![...reservedWrites.values()].includes(project), "limit");
      ensure(
        !(await store.list()).some((other) =>
          other.tasks.some(
            (previous) =>
              previous.id !== task.id &&
              ["write", "execute"].includes(previous.mode) &&
              ["running", "review", "unknown"].includes(previous.status),
          ),
        ),
        "limit",
      );
    }
    const target = await groupExecutionTarget(
      host,
      project,
      task.mode,
      memberOf(g, task.member).model,
    );
    check(store, project);
    if (task.dependsOn.length) {
      if (!target.workspaceVersion) throw new Error(t("group.main.dependencyChanged"));
      checkDependencies(g, task, target.workspaceVersion);
    }
    return target;
  }
  async function action(a: GroupRequest) {
    ensure(a && typeof a.project === "string" && typeof a.id === "string");
    const project = a.project;
    const store = records(project);
    ensure(host.storing(), "denied");
    let launch: GroupTask | undefined;
    let approvedTarget: Awaited<ReturnType<typeof taskTarget>> | undefined;
    if (a.type === "approve") {
      approvedTarget = await taskTarget(project, a.id, a.task);
      ensure(
        approvedTarget.available &&
          a.target &&
          Object.keys({ ...approvedTarget, ...a.target }).every(
            (k) =>
              approvedTarget?.[k as keyof typeof approvedTarget] ===
              a.target[k as keyof typeof a.target],
          ),
        "stale",
      );
    }
    const g = await store
      .update(
        a.id,
        (prev) => {
          check(store, project);
          const c = meetingCatalog(host);
          if (!prev) {
            ensure(a.type === "create" && a.id === "" && a.revision === 0, "stale");
            const created = makeGroup(a.draft, c);
            bindMembers(created);
            return created;
          }
          ensure(prev.revision === a.revision, "stale");
          if (a.type === "approve") {
            const task = groupTask(prev, a.task);
            eligible(prev, task, c);
            requireMember(prev, memberOf(prev, task.member));
            ensure(
              approvedTarget && memberOf(prev, task.member).model === approvedTarget.modelId,
              "stale",
            );
            if (task.dependsOn.length) {
              if (!approvedTarget.workspaceVersion)
                throw new Error(t("group.main.dependencyChanged"));
              checkDependencies(prev, task, approvedTarget.workspaceVersion);
            }
            const writes = ["write", "execute"].includes(task.mode);
            if (writes) ensure(![...reservedWrites.values()].includes(project), "limit");
            const topic = currentTopic(prev);
            const reserve = Math.min(12000, topic.budget - topic.tokens);
            ensure(reserve >= 512, "limit");
            task.status = "running";
            task.sessionId = randomUUID();
            task.target = approvedTarget;
            task.usage = reserve;
            topic.tokens += reserve;
            launch = structuredClone(task);
            starting.set(task.sessionId, true);
            if (writes) reservedWrites.set(task.sessionId, project);
          } else if (a.type === "stopTask") {
            const task = groupTask(prev, a.task);
            ensure(task.status === "running" && task.sessionId, "stale");
            task.stopRequested = true;
          } else {
            // Keep partial public text, never internal thinking or raw tool output.
            for (const m of prev.messages) {
              const run = runs.get(key(prev.id, m.id));
              if (run && m.state === "running") m.text = run.text;
            }
            const previous = a.type === "edit" ? structuredClone(prev) : undefined;
            transitionGroup(prev, a, c);
            if (a.type === "edit" && previous) bindEditedMembers(prev, previous, a.confirmedModels);
            bindQueued(prev);
            if (a.type === "pause" || a.type === "takeover" || (a.type === "send" && a.immediate)) {
              const targeted =
                a.type === "send" && (a.targets.length || a.quote)
                  ? prev.messages.findLast((m) => m.sender === "user")?.targets
                  : undefined;
              for (const task of prev.tasks)
                if (task.status === "running" && (!targeted || targeted.includes(task.member)))
                  task.stopRequested = true;
            }
          }
          return prev;
        },
        a.type,
        "task" in a ? a.task : "message" in a ? a.message : undefined,
      )
      .catch((error) => {
        if (launch?.sessionId) {
          starting.delete(launch.sessionId);
          reservedWrites.delete(launch.sessionId);
        }
        throw error;
      });
    ensure(g);
    for (const m of g.messages)
      if (m.state === "interrupted") runs.get(key(g.id, m.id))?.controller.abort();
    if (a.type === "pause" || a.type === "takeover" || (a.type === "send" && a.immediate)) {
      const targeted =
        a.type === "send" && (a.targets.length || a.quote)
          ? g.messages.findLast((m) => m.sender === "user")?.targets
          : undefined;
      for (const task of g.tasks)
        if (
          task.status === "running" &&
          task.sessionId &&
          (!targeted || targeted.includes(task.member))
        ) {
          if (starting.has(task.sessionId)) starting.set(task.sessionId, false);
          abortGroupExecution(host, project, task.sessionId);
        }
    }
    if (a.type === "stopTask") {
      const task = groupTask(g, a.task);
      if (task.sessionId) {
        if (starting.has(task.sessionId)) starting.set(task.sessionId, false);
        abortGroupExecution(host, project, task.sessionId);
      }
    }
    if (launch?.sessionId && launch.target) {
      const task = launch;
      const sessionId = launch.sessionId;
      taskReserve.set(sessionId, task.usage ?? 0);
      try {
        const result = await startGroupExecution(
          host,
          {
            project,
            mode: task.mode,
            taskId: task.id,
            sessionId,
            target: launch.target,
            tokenLimit: task.usage ?? 0,
            text: [
              task.title,
              task.text,
              task.acceptance && `Acceptance: ${task.acceptance}`,
              task.evidence && `Selected material:\n${task.evidence}`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
          (u) =>
            void updateTask(store, g.id, task.id, u, project)
              .then(() => pump(store, project, g.id))
              .catch(() => undefined),
          () => {
            check(store, project);
            ensure(starting.get(sessionId) === true, "stale");
            requireMember(g, memberOf(g, task.member));
          },
        );
        ensure(result.sessionId === sessionId, "stale");
      } catch {
        taskReserve.delete(sessionId);
        await updateTask(
          store,
          g.id,
          task.id,
          { sessionId, status: "failed", result: t("meeting.dispatchFailed") },
          project,
        );
      } finally {
        starting.delete(sessionId);
      }
    }
    check(store, project);
    void pump(store, project, g.id);
    return visible(await get(store, g.id));
  }
  async function recommend(project: string, draft: GroupDraft) {
    const store = records(project);
    ensure(!recommending && host.storing(), "limit");
    recommending = true;
    try {
      return await recommendGroup(
        host,
        resolve,
        project,
        draft,
        () => check(store, project),
        held(),
      );
    } finally {
      recommending = false;
    }
  }
  async function excerpt(project: string, id: string) {
    const store = records(project);
    const live = host.live.get(id);
    const core = ctx().gateway;
    const messages =
      live && live.project === project
        ? (await completeHistory(live))
          ? live.history
          : undefined
        : core && host.storing() && !live
          ? (await host.readConversation(core, id))?.messages
          : undefined;
    check(store, project);
    ensure(messages);
    const { redactor, internalDomains } = meetingGuard(host);
    return conversationExcerpt(messages, (text) => redactor.mask(text, internalDomains()));
  }
  handle(
    "groups:preview",
    (project: string, id: string, action: Extract<GroupAction, { type: "send" }>) =>
      runForProject(project, () => preview(project, id, action)),
  );
  handle("groups:audit", (project: string, group: string, before?: number, limit?: number) =>
    runForProject(project, async () => {
      const store = records(project);
      ensure(host.storing(), "denied");
      const page = await store.audit(group, before, limit);
      check(store, project);
      ensure(host.storing(), "denied");
      return page;
    }),
  );
  handle("groups:list", (project: string) => runForProject(project, () => view(project)));
  handle("groups:act", (a: GroupRequest) => runForProject(a.project, () => action(a)));
  handle("groups:recommend", (project: string, draft: GroupDraft) =>
    runForProject(project, () => recommend(project, draft)),
  );
  handle("groups:target", (project: string, id: string, task: string) =>
    runForProject(project, () => taskTarget(project, id, task)),
  );
  handle("groups:excerpt", (project: string, id: string) =>
    runForProject(project, () => excerpt(project, id)),
  );
  registerGroupHistoryIpc(host, records, check);
  return {
    scope: (project) => identity(host, project),
    async origin(project, group, topic) {
      const store = records(project);
      const g = await get(store, group);
      check(store, project);
      ensure(host.storing() && !g.archived && g.topics.some((v) => v.id === topic), "denied");
      return { group, topic, scope: store.scope };
    },
    async preview(project, group, topic) {
      const store = records(project);
      const g = await get(store, group);
      check(store, project);
      ensure(host.storing() && !g.archived && g.topics.some((v) => v.id === topic), "denied");
      const mask = meetingGuard(host).mask;
      const recent: string[] = [];
      let size = 0;
      for (let i = g.messages.length - 1; i >= 0 && size < 8000; i--) {
        const m = g.messages[i];
        if (!m || m.topic !== topic || m.state !== "done") continue;
        const line = mask(`${m.name}: ${m.text}`);
        recent.unshift(line);
        size += line.length + 2;
      }
      return mask(recent.join("\n\n"))
        .slice(-8000)
        .replace(/^[\uDC00-\uDFFF]/u, "");
    },
    async returned(project, origin, meeting) {
      const store = records(project);
      ensure(store.scope === origin.scope && host.storing(), "denied");
      const g = await get(store, origin.group);
      check(store, project);
      const message = g.messages.find((m) => m.topic === origin.topic && m.meeting?.id === meeting);
      return message
        ? { group: g.id, topic: origin.topic, message: message.id, already: true }
        : undefined;
    },
    async returnMinutes(project, origin, meeting, revision, text) {
      const store = records(project);
      ensure(origin.scope === store.scope && host.storing(), "denied");
      let result: GroupMeetingReturn | undefined;
      await store.update(
        origin.group,
        (g) => {
          check(store, project);
          ensure(g && host.storing() && !g.archived, "denied");
          const checked = meetingGuard(host).mask(text);
          ensure(checked === text, "stale");
          result = appendMeetingMinutes(g, origin, meeting, revision, checked);
          return result.already ? undefined : g;
        },
        "meeting.minutes",
        meeting,
        origin.topic,
      );
      ensure(result);
      return result;
    },
  };
}
