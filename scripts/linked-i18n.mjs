import { readFileSync, writeFileSync } from "node:fs";

const data = {
  en: `  "set.linked.h4": "Linked directories",
  "set.linked.tip": "Extra directories the file tools can also reach by absolute path",
  "linked.empty": "No linked directories. The file tools reach only this project.",
  "linked.add": "Link a directory…",
  "linked.remove": "Unlink",
  "linked.note": "Changes apply to conversations started after them.",`,
  "zh-CN": `  "set.linked.h4": "链接目录",
  "set.linked.tip": "文件工具可用绝对路径访问的额外目录",
  "linked.empty": "没有链接目录。文件工具只能访问当前项目。",
  "linked.add": "链接目录…",
  "linked.remove": "移除",
  "linked.note": "改动对其后开始的会话生效。",`,
  ja: `  "set.linked.h4": "リンクされたディレクトリ",
  "set.linked.tip": "ファイルツールが絶対パスで到達できる追加ディレクトリ",
  "linked.empty": "リンクされたディレクトリはありません。ファイルツールはこのプロジェクトのみに到達します。",
  "linked.add": "ディレクトリをリンク…",
  "linked.remove": "解除",
  "linked.note": "変更は開始後の会話に適用されます。",`,
  ko: `  "set.linked.h4": "링크된 디렉터리",
  "set.linked.tip": "파일 도구가 절대 경로로 도달할 수 있는 추가 디렉터리",
  "linked.empty": "링크된 디렉터리가 없습니다. 파일 도구는 이 프로젝트에만 도달합니다.",
  "linked.add": "디렉터리 링크…",
  "linked.remove": "해제",
  "linked.note": "변경은 이후에 시작된 대화에 적용됩니다.",`,
};

const anchors = {
  en: `"set.perms.h4": "Permissions & safety",`,
  "zh-CN": `"set.perms.h4": "权限与安全",`,
  ja: `"set.perms.h4":`,
  ko: `"set.perms.h4":`,
};

for (const [locale, block] of Object.entries(data)) {
  const path = `packages/i18n/src/messages/${locale}.ts`;
  const text = readFileSync(path, "utf8");
  const at = text.indexOf(anchors[locale]);
  if (at < 0) throw new Error(`anchor not found in ${locale}`);
  const lineEnd = text.indexOf("\n", at);
  const out = `${text.slice(0, lineEnd + 1)}${block}\n${text.slice(lineEnd + 1)}`;
  writeFileSync(path, out);
  console.log(`${locale} updated`);
}
