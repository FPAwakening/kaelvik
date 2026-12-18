/**
 * The `run` command shared by the chat channels (ADR 0015, ADR 0018):
 *
 *   run [--submit] [--base <branch>] owner/repo what to do
 *
 * `--submit` asks for the finished work to be reviewed and opened as a pull
 * request on <branch> (main when `--base` is not given). The review title is
 * the task's first line, because a chat message carries nothing better.
 */
export interface RunCommand {
  repo: string;
  prompt: string;
  submit?: { base: string; title: string };
}

const TITLE_MAX = 200;

export function parseRunCommand(text: string): RunCommand | undefined {
  const body = /^run\s+([\s\S]+)$/i.exec(text.trim())?.[1];
  if (body === undefined) return undefined;
  let rest = body;
  let wantsSubmit = false;
  let base: string | undefined;
  for (;;) {
    if (/^--submit(?:\s|$)/.test(rest)) {
      wantsSubmit = true;
      rest = rest.replace(/^--submit\s*/, "");
      continue;
    }
    const branch = /^--base\s+(\S+)\s*/.exec(rest);
    if (branch !== null) {
      base = branch[1];
      rest = rest.slice(branch[0].length);
      continue;
    }
    break;
  }
  const match = /^([a-z0-9_.-]+\/[a-z0-9_.-]+)\s+([\s\S]+)$/i.exec(rest);
  if (match === null) return undefined;
  const prompt = (match[2] ?? "").trim();
  const command: RunCommand = { repo: (match[1] ?? "").toLowerCase(), prompt };
  if (wantsSubmit) {
    const firstLine = prompt.split("\n", 1)[0]?.trim() ?? "";
    command.submit = {
      base: base ?? "main",
      title: (firstLine === "" ? "无人值守任务的更改" : firstLine).slice(0, TITLE_MAX),
    };
  }
  return command;
}
