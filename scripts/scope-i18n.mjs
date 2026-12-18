import { readFileSync, writeFileSync } from "node:fs";

const files = {
  en: {
    after: `"set.mcp.env.vars": "Environment variables (one name=value per line)",`,
    add: `  "set.mcp.dir": "Working directory (inside the workspace)",
  "set.mcp.dir.ph": "Empty: the whole workspace",
  "set.mcp.network": "Network destinations (one per line)",
  "set.mcp.network.ph": "Empty: the command network rules",`,
  },
  "zh-CN": {
    after: `"set.mcp.env.vars": "环境变量（每行一个 名称=值）",`,
    add: `  "set.mcp.dir": "工作目录（工作区内）",
  "set.mcp.dir.ph": "留空：整个工作区",
  "set.mcp.network": "网络目的地（每行一个）",
  "set.mcp.network.ph": "留空：沿用命令的网络规则",`,
  },
  ja: {
    after: `"set.mcp.env.vars": "環境変数（1 行に 1 つ name=value）",`,
    add: `  "set.mcp.dir": "作業ディレクトリ（ワークスペース内）",
  "set.mcp.dir.ph": "空：ワークスペース全体",
  "set.mcp.network": "ネットワーク宛先（1 行に 1 つ）",
  "set.mcp.network.ph": "空：コマンドのネットワークルールに従う",`,
  },
  ko: {
    after: `"set.mcp.env.vars": "환경 변수(한 줄에 name=value 하나씩)",`,
    add: `  "set.mcp.dir": "작업 디렉터리(워크스페이스 안)",
  "set.mcp.dir.ph": "비우면 워크스페이스 전체",
  "set.mcp.network": "네트워크 대상(한 줄에 하나)",
  "set.mcp.network.ph": "비우면 명령 네트워크 규칙을 따름",`,
  },
};

const badDir = {
  en: `"main.set.mcpBadDir": "MCP server \\"{name}\\": the directory must be a path inside the workspace",`,
  "zh-CN": `"main.set.mcpBadDir": "MCP 服务器“{name}”：目录必须是工作区内的相对路径",`,
  ja: `"main.set.mcpBadDir": "MCP サーバー「{name}」: ディレクトリはワークスペース内のパスでなければなりません",`,
  ko: `"main.set.mcpBadDir": "MCP 서버 '{name}': 디렉터리는 워크스페이스 안의 경로여야 합니다",`,
};

const admin = {
  en: `  "admin.pr.mcpDir": "Directory inside the workspace (empty = all)",
  "admin.pr.mcpNetwork": "Network destinations, comma-separated (empty = command rules)",`,
  "zh-CN": `  "admin.pr.mcpDir": "工作区内目录（留空 = 全部）",
  "admin.pr.mcpNetwork": "网络目的地，逗号分隔（留空 = 命令规则）",`,
  ja: `  "admin.pr.mcpDir": "ワークスペース内ディレクトリ（空 = 全体）",
  "admin.pr.mcpNetwork": "ネットワーク宛先、カンマ区切り（空 = コマンドルール）",`,
  ko: `  "admin.pr.mcpDir": "워크스페이스 안 디렉터리(비우면 전체)",
  "admin.pr.mcpNetwork": "네트워크 대상, 쉼표 구분(비우면 명령 규칙)",`,
};

const anchors = {
  en: `"admin.pr.mcpIdentity": "Send the member's identity to this connector",`,
  "zh-CN": `"admin.pr.mcpIdentity"`,
  ja: `"admin.pr.mcpIdentity"`,
  ko: `"admin.pr.mcpIdentity"`,
};

const badDirAnchor = `"main.set.mcpDupName"`;

for (const [locale, { after, add }] of Object.entries(files)) {
  const path = `packages/i18n/src/messages/${locale}.ts`;
  let text = readFileSync(path, "utf8");
  if (!text.includes(after)) throw new Error(`anchor not found in ${locale}`);
  text = text.replace(after, `${after}\n${add}`);
  const badDirLine = badDir[locale];
  const idx = text.indexOf(badDirAnchor);
  if (idx < 0) throw new Error(`badDir anchor not found in ${locale}`);
  const lineEnd = text.indexOf("\n", idx);
  text = `${text.slice(0, lineEnd + 1)}  ${badDirLine}\n${text.slice(lineEnd + 1)}`;
  const aIdx = text.indexOf(anchors[locale]);
  if (aIdx < 0) throw new Error(`admin anchor not found in ${locale}`);
  const aEnd = text.indexOf("\n", aIdx);
  text = `${text.slice(0, aEnd + 1)}${admin[locale]}\n${text.slice(aEnd + 1)}`;
  writeFileSync(path, text);
  console.log(`${locale} updated`);
}
