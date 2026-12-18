import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionSource } from "./publish.js";

/** A 1x1 PNG, enough to stand for artwork in tests. */
export const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** Writes package source folders for a hero card and a theme, for tests and local markets. */
export async function writeSamplePackages(
  root?: string,
): Promise<{ root: string; hero: string; theme: string; skill: string }> {
  const base = root ?? (await mkdtemp(join(tmpdir(), "kaelvik-ext-")));
  const hero = join(base, "hero");
  const theme = join(base, "theme");
  const skill = join(base, "skill");
  await mkdir(join(hero, "art"), { recursive: true });
  await mkdir(theme, { recursive: true });
  const heroSource: ExtensionSource = {
    id: "kaelvik.hero-card",
    name: { "zh-CN": "英雄卡", en: "Hero card", ja: "ヒーローカード", ko: "히어로 카드" },
    version: "1.0.0",
    type: "hero-card",
    description: {
      "zh-CN": "工作台首页的英雄卡。",
      en: "The hero card on the home page.",
      ja: "ホーム画面のヒーローカード。",
      ko: "홈 화면의 히어로 카드입니다.",
    },
    author: { name: "Kaelvik" },
    engines: { kaelvik: ">=0.0.0" },
    permissions: ["ui.home-card"],
    entry: "hero.json",
  };
  await writeFile(join(hero, "extension.json"), JSON.stringify(heroSource));
  await writeFile(join(hero, "art", "dot.png"), PIXEL_PNG);
  await writeFile(
    join(hero, "hero.json"),
    JSON.stringify({
      title: {
        "zh-CN": "今天做点什么",
        en: "What shall we do today",
        ja: "今日は何をしますか",
        ko: "오늘은 무엇을 할까요",
      },
      sub: {
        "zh-CN": "选择项目目录，然后把任务交给 Agent",
        en: "Pick a project directory and hand the task to the agent",
        ja: "プロジェクトを選んで、タスクをエージェントに任せましょう",
        ko: "프로젝트 디렉터리를 선택하고 작업을 에이전트에 맡기세요",
      },
      defaultArt: "dot",
      artwork: [
        {
          id: "dot",
          label: { "zh-CN": "像素", en: "Pixel", ja: "ピクセル", ko: "픽셀" },
          file: "art/dot.png",
          tint: false,
        },
      ],
    }),
  );
  const themeSource: ExtensionSource = {
    id: "kaelvik.theme-celadon",
    name: "青瓷",
    version: "1.0.0",
    type: "theme",
    description: "青瓷色的界面主题。",
    author: { name: "Kaelvik" },
    engines: { kaelvik: ">=0.0.0" },
    permissions: ["ui.theme"],
    entry: "theme.json",
  };
  await writeFile(join(theme, "extension.json"), JSON.stringify(themeSource));
  await writeFile(
    join(theme, "theme.json"),
    JSON.stringify({
      accent: { colour: "#3fb8a0", ink: "#04130f" },
      tokens: { "--radius-m": "14px" },
      dark: { "--bg": "#0a1412", "--surface": "#10201c" },
      light: { "--bg": "#f1f7f5" },
    }),
  );
  const skillSource: ExtensionSource = {
    id: "kaelvik.skill-sample",
    name: "示例 Skill",
    version: "1.0.0",
    type: "skill",
    description: "一份示例 skill。",
    author: { name: "Kaelvik" },
    engines: { kaelvik: ">=0.0.0" },
    permissions: ["agent.skill"],
    entry: "SKILL.md",
  };
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "extension.json"), JSON.stringify(skillSource));
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: sample\ndescription: 测试用 skill\n---\n\n做某类事的步骤。\n",
  );
  await writeFile(
    join(skill, "SKILL.en.md"),
    "---\nname: sample\ndescription: A sample skill\n---\n\nSteps for doing a kind of work.\n",
  );
  return { root: base, hero, theme, skill };
}
