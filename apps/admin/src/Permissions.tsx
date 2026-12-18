import type { MessageKey } from "@kaelvik/i18n";
import {
  type PermissionPolicy,
  type PermissionRule,
  type ProtectedPath,
  parsePermissionPolicy,
} from "@kaelvik/protocol";
import { Card, Checkbox, Col, Flex, Input, Row, Typography } from "antd";
import { t } from "./i18n.js";

/** The organization's permission rules as edited: one rule per line, `类型 模式`. */
export interface PermissionsDraft {
  allow: string;
  ask: string;
  deny: string;
  /** One protected path per line, `readonly 模式` or `hidden 模式`. */
  protected: string;
  localAllow: boolean;
}

const KIND_WORDS: Record<string, PermissionRule["kind"]> = {
  tool: "tool",
  工具: "tool",
  command: "command",
  命令: "command",
  path: "path",
  路径: "path",
  mcp: "mcp",
};
const MODE_WORDS: Record<string, ProtectedPath["mode"]> = {
  readonly: "readonly",
  只读: "readonly",
  hidden: "hidden",
  不可见: "hidden",
};
const KIND_NAMES: Record<PermissionRule["kind"], MessageKey> = {
  tool: "admin.perm.kw.tool",
  command: "admin.perm.kw.command",
  path: "admin.perm.kw.path",
  mcp: "admin.perm.kw.mcp",
};
const MODE_NAMES: Record<ProtectedPath["mode"], MessageKey> = {
  readonly: "admin.perm.kw.readonly",
  hidden: "admin.perm.kw.hidden",
};

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

export function permissionsDraft(policy: PermissionPolicy | undefined): PermissionsDraft {
  const rules = policy?.rules ?? [];
  const of = (effect: PermissionRule["effect"]) =>
    rules
      .filter((rule) => rule.effect === effect)
      .map((rule) => `${t(KIND_NAMES[rule.kind])} ${rule.pattern}`)
      .join("\n");
  return {
    allow: of("allow"),
    ask: of("ask"),
    deny: of("deny"),
    protected: (policy?.protectedPaths ?? [])
      .map((entry) => `${t(MODE_NAMES[entry.mode])} ${entry.pattern}`)
      .join("\n"),
    localAllow: policy?.localAllow !== false,
  };
}

/** The policy the draft stands for, or a sentence saying which line is wrong. */
export function permissionsPolicy(draft: PermissionsDraft): PermissionPolicy | string {
  const rules: { effect: string; kind: string; pattern: string }[] = [];
  for (const effect of ["allow", "ask", "deny"] as const) {
    for (const line of lines(draft[effect])) {
      const [word = "", ...rest] = line.split(/\s+/);
      const kind = KIND_WORDS[word.toLowerCase()];
      if (kind === undefined) {
        return t("admin.perm.err.kind", {
          line,
          kinds: [
            t("admin.perm.kw.tool"),
            t("admin.perm.kw.command"),
            t("admin.perm.kw.path"),
          ].join("/"),
        });
      }
      rules.push({ effect, kind, pattern: rest.join(" ") });
    }
  }
  const protectedPaths: { mode: string; pattern: string }[] = [];
  for (const line of lines(draft.protected)) {
    const [word = "", ...rest] = line.split(/\s+/);
    const mode = MODE_WORDS[word.toLowerCase()];
    if (mode === undefined)
      return t("admin.perm.err.mode", {
        line,
        modes: [t("admin.perm.kw.readonly"), t("admin.perm.kw.hidden")].join("/"),
      });
    protectedPaths.push({ mode, pattern: rest.join(" ") });
  }
  const parsed = parsePermissionPolicy({
    ...(rules.length === 0 ? {} : { rules }),
    ...(protectedPaths.length === 0 ? {} : { protectedPaths }),
    ...(draft.localAllow ? {} : { localAllow: false }),
  });
  return typeof parsed === "string" ? t("admin.perm.err", { error: parsed }) : parsed;
}

/** True when the policy says nothing, so it need not be published at all. */
export const emptyPermissions = (policy: PermissionPolicy) =>
  (policy.rules ?? []).length === 0 &&
  (policy.protectedPaths ?? []).length === 0 &&
  policy.localAllow !== false;

export function PermissionsCard({
  value,
  onChange,
}: {
  value: PermissionsDraft;
  onChange: (next: PermissionsDraft) => void;
}) {
  const column = (effect: "allow" | "ask" | "deny", title: string, hint: string) => (
    <Col xs={24} md={8}>
      <Typography.Text strong>{title}</Typography.Text>
      <Input.TextArea
        aria-label={title}
        autoSize={{ minRows: 4, maxRows: 12 }}
        style={{ fontFamily: "monospace", marginTop: 4 }}
        value={value[effect]}
        placeholder={hint}
        onChange={(event) => onChange({ ...value, [effect]: event.target.value })}
      />
    </Col>
  );
  return (
    <Card title={t("admin.perm.title")}>
      <Flex vertical gap={12}>
        <Typography.Text type="secondary">{t("admin.perm.note")}</Typography.Text>
        <Row gutter={[12, 12]}>
          {column("allow", t("admin.perm.allow"), t("admin.perm.ex.allow"))}
          {column("ask", t("admin.perm.ask"), t("admin.perm.ex.ask"))}
          {column("deny", t("admin.perm.deny"), t("admin.perm.ex.deny"))}
        </Row>
        <div>
          <Typography.Text strong>{t("admin.perm.protected")}</Typography.Text>
          <Input.TextArea
            aria-label={t("admin.perm.protected")}
            autoSize={{ minRows: 3, maxRows: 10 }}
            style={{ fontFamily: "monospace", marginTop: 4 }}
            value={value.protected}
            placeholder={t("admin.perm.ex.protected")}
            onChange={(event) => onChange({ ...value, protected: event.target.value })}
          />
          <Typography.Text type="secondary">{t("admin.perm.protected.note")}</Typography.Text>
        </div>
        <Checkbox
          checked={value.localAllow}
          onChange={(event) => onChange({ ...value, localAllow: event.target.checked })}
        >
          {t("admin.perm.localAllow")}
        </Checkbox>
      </Flex>
    </Card>
  );
}
