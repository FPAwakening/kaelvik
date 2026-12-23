export const bundledMagpie = {
  entry: {
    id: "kaelvik.magpie",
    name: "Magpie",
    type: "integration",
    version: "1.0.0",
    description: {
      "zh-CN": "连接本机 Magpie，使用模型与路由组，按需接入技能、共享指令和 MCP 路由。",
      en: "Connect local Magpie models and routing groups, with optional skills, shared instructions and MCP routing.",
      ja: "ローカルの Magpie に接続し、モデル、ルーティンググループ、スキル、共有指示、MCP を利用します。",
      ko: "로컬 Magpie 모델, 라우팅 그룹, 스킬, 공유 지침 및 MCP 라우터를 연결합니다.",
    },
    author: "Kaelvik",
    manifest: "extensions/kaelvik.magpie/1.0.0/manifest.json",
    sha256: "453f1ffc6288eb729720ad14751b459fd766496d2ada5e09eb3f08df08fdde0b",
    size: 24,
  },
  manifest:
    '{\n  "$schema": "https://kaelvik.dev/schemas/extension-manifest.v1.json",\n  "manifestVersion": 1,\n  "id": "kaelvik.magpie",\n  "name": "Magpie",\n  "version": "1.0.0",\n  "type": "integration",\n  "description": {\n    "zh-CN": "连接本机 Magpie，使用模型与路由组，按需接入技能、共享指令和 MCP 路由。",\n    "en": "Connect local Magpie models and routing groups, with optional skills, shared instructions and MCP routing.",\n    "ja": "ローカルの Magpie に接続し、モデル、ルーティンググループ、スキル、共有指示、MCP を利用します。",\n    "ko": "로컬 Magpie 모델, 라우팅 그룹, 스킬, 공유 지침 및 MCP 라우터를 연결합니다."\n  },\n  "author": {\n    "name": "Kaelvik"\n  },\n  "license": "AGPL-3.0-only",\n  "engines": {\n    "kaelvik": ">=0.0.0"\n  },\n  "permissions": [\n    "integration.magpie"\n  ],\n  "entry": "integration.json",\n  "files": [\n    {\n      "path": "integration.json",\n      "sha256": "e4bef4657696d034b53c922c1237cb522ca899968fa8d2344c0c148b0f9e3dba",\n      "size": 24\n    }\n  ],\n  "signature": {\n    "algorithm": "ed25519",\n    "keyId": "kaelvik-official-2026",\n    "value": "250951364dcb3305b554b1f00317ef6dd7049bae7f433f12c4b2aa67897a1eb567f26c818adaa4d345273fddafbcd77a1fbb1a6befe368329f768b141b52df07"\n  }\n}\n',
  content: '{ "adapter": "magpie" }\n',
} as const;
