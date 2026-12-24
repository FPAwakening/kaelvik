import { contextBridge, ipcRenderer } from "electron";
import type { Bridge, SessionEvent } from "../shared.js";

const bridge: Bridge = {
  platform:
    process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux",
  info: () => ipcRenderer.invoke("app:info"),
  setLocale: (locale) => ipcRenderer.invoke("app:locale", locale),
  setWindowTheme: (theme) => ipcRenderer.invoke("app:window-theme", theme),
  settings: () => ipcRenderer.invoke("settings:get"),
  relaunch: () => ipcRenderer.invoke("app:relaunch"),
  commands: () => ipcRenderer.invoke("commands:list"),
  extensions: () => ipcRenderer.invoke("extensions:list"),
  saveExtension: (input) => ipcRenderer.invoke("extensions:save", input),
  exportSkillSource: (input) => ipcRenderer.invoke("extensions:exportSkillSource", input),
  deleteExtension: (item) => ipcRenderer.invoke("extensions:delete", item),
  memory: () => ipcRenderer.invoke("memory:get"),
  memoryRules: () => ipcRenderer.invoke("memory:rules"),
  saveMemoryRules: (revision, rules) => ipcRenderer.invoke("memory:saveRules", revision, rules),
  saveMemory: (text) => ipcRenderer.invoke("memory:save", text),
  saveSettings: (input) => ipcRenderer.invoke("settings:save", input),
  setHotkey: (input) => ipcRenderer.invoke("hotkey:set", input),
  setBrowser: (input) => ipcRenderer.invoke("browser:set", input),
  setNetworkAllow: (input) => ipcRenderer.invoke("network:set", input),
  setDlp: (input) => ipcRenderer.invoke("dlp:set", input),
  previewDlp: (input) => ipcRenderer.invoke("dlp:preview", input),
  testModel: (model) => ipcRenderer.invoke("settings:test", model),
  listModels: (model) => ipcRenderer.invoke("settings:listModels", model),
  approval: () => ipcRenderer.invoke("session:approval:get"),
  setApproval: (mode) => ipcRenderer.invoke("session:approval", mode),
  pickModel: (id) => ipcRenderer.invoke("settings:use", id),
  stats: () => ipcRenderer.invoke("app:stats"),
  usageInsights: (range) => ipcRenderer.invoke("app:usage-insights", range),
  chooseWorkspace: () => ipcRenderer.invoke("workspace:choose"),
  recentProjects: () => ipcRenderer.invoke("workspace:recent"),
  addProject: () => ipcRenderer.invoke("workspace:add"),
  openProject: (path, options) => ipcRenderer.invoke("workspace:open", path, options),
  workspaceBusy: () => ipcRenderer.invoke("workspace:busy"),
  projectsOverview: () => ipcRenderer.invoke("projects:overview"),
  spawnProject: (path: string, options) => ipcRenderer.invoke("workspace:spawn", path, options),
  forgetProject: (path: string) => ipcRenderer.invoke("workspace:forget", path),
  renameProject: (path: string, name: string) => ipcRenderer.invoke("project:rename", path, name),
  newSession: (options) => ipcRenderer.invoke("session:new", options),
  worktree: () => ipcRenderer.invoke("worktree:info"),
  revealFile: (path) => ipcRenderer.invoke("workspace:reveal", path),
  openFolder: (path) => ipcRenderer.invoke("workspace:open-folder", path),
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),
  readClipboard: () => ipcRenderer.invoke("clipboard:read"),
  copyImage: (src) => ipcRenderer.invoke("clipboard:image", src),
  worktreeDiff: () => ipcRenderer.invoke("worktree:diff"),
  applyWorktree: () => ipcRenderer.invoke("worktree:apply"),
  removeWorktree: () => ipcRenderer.invoke("worktree:remove"),
  subagents: () => ipcRenderer.invoke("subagents:list"),
  subagentDiff: (id) => ipcRenderer.invoke("subagents:diff", id),
  mergeSubagent: (id) => ipcRenderer.invoke("subagents:merge", id),
  discardSubagent: (id) => ipcRenderer.invoke("subagents:discard", id),
  subagentPrefs: () => ipcRenderer.invoke("subagents:prefs"),
  setSubagentPrefs: (prefs) => ipcRenderer.invoke("subagents:setPrefs", prefs),
  jobs: () => ipcRenderer.invoke("jobs:list"),
  jobOutput: (id) => ipcRenderer.invoke("jobs:output", id),
  stopJob: (id) => ipcRenderer.invoke("jobs:stop", id),
  sessionReady: (id) => ipcRenderer.invoke("session:ready", id),
  listSessions: () => ipcRenderer.invoke("sessions:list"),
  searchSessions: (term) => ipcRenderer.invoke("sessions:search", term),
  workspaceFiles: (sessionId) => ipcRenderer.invoke("workspace:files", sessionId),
  linkedDirs: () => ipcRenderer.invoke("linked:list"),
  linkedSuggest: () => ipcRenderer.invoke("linked:suggest"),
  linkDir: (path?: string) => ipcRenderer.invoke("linked:add", path),
  unlinkDir: (path: string) => ipcRenderer.invoke("linked:remove", path),
  previewFile: (path, sessionId) => ipcRenderer.invoke("workspace:preview", path, sessionId),
  writeFile: (path, content, ticket) =>
    ipcRenderer.invoke("workspace:write", path, content, ticket),
  runTerminal: (command) => ipcRenderer.invoke("terminal:run", command),
  browserBounds: (input: unknown) => ipcRenderer.invoke("browser:bounds", input),
  browserHide: (sessionId) => ipcRenderer.invoke("browser:hide", sessionId),
  browserStatus: (sessionId) => ipcRenderer.invoke("browser:status", sessionId),
  onBrowserChanged: (listener) => {
    const handler = (_: unknown, event: Parameters<typeof listener>[0]) => listener(event);
    ipcRenderer.on("browser:changed", handler);
    return () => {
      ipcRenderer.removeListener("browser:changed", handler);
    };
  },
  browserHistory: () => ipcRenderer.invoke("browser:history"),
  browserNavigate: (url, tab, sessionId) =>
    ipcRenderer.invoke("browser:navigate", url, tab, sessionId),
  browserBindTab: (sessionId, tab, navId) =>
    ipcRenderer.invoke("browser:bind", sessionId, tab, navId),
  browserTakeOver: (sessionId, tab) => ipcRenderer.invoke("browser:takeover", sessionId, tab),
  browserAction: (action, tab, sessionId) =>
    ipcRenderer.invoke("browser:action", action, tab, sessionId),
  browserInput: (input: unknown) => ipcRenderer.invoke("browser:input", input),
  browserPickFile: (input: unknown) => ipcRenderer.invoke("browser:pickfile", input),
  browserDismissFile: (input: unknown) => ipcRenderer.invoke("browser:dismissfile", input),
  browserTabNew: (sessionId) => ipcRenderer.invoke("browser:tabnew", sessionId),
  browserTabClose: (tab?: string) => ipcRenderer.invoke("browser:tabclose", tab),
  browserFind: (input: unknown) => ipcRenderer.invoke("browser:find", input),
  browserOpenExternal: (tab?: string) => ipcRenderer.invoke("browser:openext", tab),
  browserCopyFrame: (tab?: string) => ipcRenderer.invoke("browser:copyframe", tab),
  onBrowserFocus: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("browser:focus-address", handler);
    return () => {
      ipcRenderer.removeListener("browser:focus-address", handler);
    };
  },
  onBrowserFileWant: (listener) => {
    const handler = (_: unknown, want: { nodeId: number; mode: string }) => listener(want);
    ipcRenderer.on("browser:filewant", handler);
    return () => {
      ipcRenderer.removeListener("browser:filewant", handler);
    };
  },
  browserInfo: (tab, sessionId) => ipcRenderer.invoke("browser:info", tab, sessionId),
  currentSession: () => ipcRenderer.invoke("sessions:current"),
  openSession: (id) => ipcRenderer.invoke("sessions:open", id),
  prefetchSession: (id) => ipcRenderer.invoke("sessions:prefetch", id),
  sessionOutput: (toolCallId, sessionId, index) =>
    ipcRenderer.invoke("sessions:output", toolCallId, sessionId, index),
  earlierMessages: (before) => ipcRenderer.invoke("sessions:earlier", before),
  rewind: (request) => ipcRenderer.invoke("session:rewind", request),
  deleteSession: (id) => ipcRenderer.invoke("sessions:delete", id),
  markSession: (id, change) => ipcRenderer.invoke("sessions:mark", id, change),
  cloneSession: (id) => ipcRenderer.invoke("sessions:clone", id),
  exportSession: (id) => ipcRenderer.invoke("sessions:export", id),
  exportHandoff: (id) => ipcRenderer.invoke("handoff:export", id),
  importHandoff: () => ipcRenderer.invoke("handoff:import"),
  runnerTasks: () => ipcRenderer.invoke("runner:takeovers"),
  takeoverRunnerTask: (id) => ipcRenderer.invoke("runner:takeover", id),
  schedules: () => ipcRenderer.invoke("schedules:list"),
  meetingView: (project) => ipcRenderer.invoke("meetings:list", project),
  meetingGroupPreview: (project, group, topic) =>
    ipcRenderer.invoke("meetings:group-preview", project, group, topic),
  meetingGroupLinks: (project, group) => ipcRenderer.invoke("meetings:group-links", project, group),
  meetingGroupMinutesPreview: (project, meeting, revision, edited) =>
    ipcRenderer.invoke("meetings:group-minutes-preview", project, meeting, revision, edited),
  meetingGroupReturn: (project, meeting, revision, edited) =>
    ipcRenderer.invoke("meetings:group-return", project, meeting, revision, edited),
  groupAudit: (project, group, before, limit) =>
    ipcRenderer.invoke("groups:audit", project, group, before, limit),
  groupView: (project) => ipcRenderer.invoke("groups:list", project),
  groupHeaders: (project) => ipcRenderer.invoke("groups:headers", project),
  groupHistory: (project, request) => ipcRenderer.invoke("groups:history", project, request),
  groupHistoryContext: (project, location) =>
    ipcRenderer.invoke("groups:historyContext", project, location),
  groupPreview: (project, id, action) => ipcRenderer.invoke("groups:preview", project, id, action),
  group: (request) => ipcRenderer.invoke("groups:act", request),
  groupRecommend: (project, draft) => ipcRenderer.invoke("groups:recommend", project, draft),
  groupTarget: (project, group, task) => ipcRenderer.invoke("groups:target", project, group, task),
  groupExcerpt: (project, session) => ipcRenderer.invoke("groups:excerpt", project, session),
  meetingContext: (project, id) => ipcRenderer.invoke("meetings:context", project, id),
  meeting: (request) => ipcRenderer.invoke("meetings:act", request),
  createSchedule: (input) => ipcRenderer.invoke("schedules:create", input),
  setScheduleEnabled: (id, enabled) => ipcRenderer.invoke("schedules:setEnabled", id, enabled),
  removeSchedule: (id) => ipcRenderer.invoke("schedules:remove", id),
  openAudit: () => ipcRenderer.invoke("audit:open"),
  readAudit: () => ipcRenderer.invoke("audit:read"),
  rollback: (snapshot) => ipcRenderer.invoke("review:rollback", snapshot),
  magpie: (action, options) => ipcRenderer.invoke("market:magpie", action, options),
  marketState: () => ipcRenderer.invoke("market:state"),
  marketPreviewSource: () => ipcRenderer.invoke("market:previewSource"),
  marketDev: (action, tool) => ipcRenderer.invoke("market:dev", action, tool),
  marketDevLive: (action, input) => ipcRenderer.invoke("market:devLive", action, input),
  marketUseRuntime: (id, sessionId) => ipcRenderer.invoke("market:useRuntime", id, sessionId),
  marketRuntimeSelection: (sessionId) => ipcRenderer.invoke("market:runtimeSelection", sessionId),
  marketMcpReferences: () => ipcRenderer.invoke("market:mcpReferences"),
  horonPreview: (sessionId, output) => ipcRenderer.invoke("horon:preview", sessionId, output),
  horonReference: (sessionId, token) => ipcRenderer.invoke("horon:reference", sessionId, token),
  horonCancel: (token) => ipcRenderer.invoke("horon:cancel", token),
  horonSync: (sessionId, action, token) =>
    ipcRenderer.invoke("horon:sync", sessionId, action, token),
  marketSubmissionDraft: () => ipcRenderer.invoke("market:submissionDraft"),
  marketSubmissionSave: (digest) => ipcRenderer.invoke("market:submissionSave", digest),
  marketCatalog: () => ipcRenderer.invoke("market:catalog"),
  marketDetails: (source, id, hash) => ipcRenderer.invoke("market:details", source, id, hash),
  marketInstall: (source, id, hash) => ipcRenderer.invoke("market:install", source, id, hash),
  marketUpdate: (id, hash) => ipcRenderer.invoke("market:update", id, hash),
  marketRollback: (id) => ipcRenderer.invoke("market:rollback", id),
  marketSetEnabled: (id, enabled) => ipcRenderer.invoke("market:enable", id, enabled),
  marketUninstall: (id) => ipcRenderer.invoke("market:uninstall", id),
  marketReviewSources: (sources, revision) =>
    ipcRenderer.invoke("market:reviewSources", sources, revision),
  marketSaveSources: (sources, revision, token) =>
    ipcRenderer.invoke("market:sources", sources, revision, token),
  activeExtensions: () => ipcRenderer.invoke("market:active"),
  listArt: () => ipcRenderer.invoke("art:list"),
  importArt: () => ipcRenderer.invoke("art:import"),
  removeArt: (id) => ipcRenderer.invoke("art:remove", id),
  extractSpreadsheet: (bytes) => ipcRenderer.invoke("attachments:spreadsheet", bytes),
  send: (text, attachments, id) => ipcRenderer.invoke("session:send", text, attachments ?? [], id),
  steer: (text, attachments, id) =>
    ipcRenderer.invoke("session:steer", text, attachments ?? [], id),
  abort: () => ipcRenderer.invoke("session:abort"),
  pause: () => ipcRenderer.invoke("session:pause"),
  effort: () => ipcRenderer.invoke("session:effort:get"),
  setEffort: (value) => ipcRenderer.invoke("session:effort", value),
  compact: () => ipcRenderer.invoke("session:compact"),
  inspectContext: (id, query) => ipcRenderer.invoke("session:inspect-context", id, query),
  setMode: (mode, procedure) => ipcRenderer.invoke("session:mode", mode, procedure),
  policy: () => ipcRenderer.invoke("policy:get"),
  auth: () => ipcRenderer.invoke("auth:get"),
  signIn: () => ipcRenderer.invoke("auth:begin"),
  openSignInPage: () => ipcRenderer.invoke("auth:open"),
  cancelSignIn: () => ipcRenderer.invoke("auth:cancel"),
  signOut: () => ipcRenderer.invoke("auth:signout"),
  approveFlow: (edited) => ipcRenderer.invoke("flow:approve", edited),
  unqueue: (id, action) => ipcRenderer.invoke("session:unqueue", id, action),
  answerApproval: (id, approved, detail) =>
    ipcRenderer.invoke("approval:answer", id, approved, detail),
  permissions: () => ipcRenderer.invoke("permissions:get"),
  savePermissions: (scope, layer, change) =>
    ipcRenderer.invoke("permissions:save", scope, layer, change),
  explainPermission: (kind, value) => ipcRenderer.invoke("permissions:explain", kind, value),
  previewProtected: (pattern) => ipcRenderer.invoke("permissions:preview", pattern),
  probeOrg: (url) => ipcRenderer.invoke("org:probe", url),
  connectOrg: (input) => ipcRenderer.invoke("org:connect", input),
  verifySettings: () => ipcRenderer.invoke("verify:get"),
  saveVerifySettings: (input) => ipcRenderer.invoke("verify:save", input),
  hooks: () => ipcRenderer.invoke("hooks:get"),
  saveHooks: (hooks) => ipcRenderer.invoke("hooks:save", hooks),
  languageServers: () => ipcRenderer.invoke("lsp:get"),
  saveLanguageServers: (settings) => ipcRenderer.invoke("lsp:save", settings),
  onEvent: (listener) => {
    const handler = (_: unknown, event: SessionEvent) => listener(event);
    ipcRenderer.on("session:event", handler);
    return () => {
      ipcRenderer.removeListener("session:event", handler);
    };
  },
};

contextBridge.exposeInMainWorld("kaelvik", bridge);
