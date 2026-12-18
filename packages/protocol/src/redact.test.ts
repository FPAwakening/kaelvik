import { describe, expect, it } from "vitest";
import {
  callTouchesProtected,
  coveredBy,
  isProtectedPath,
  parsePolicyDlp,
  REDACTED,
  REDACTED_ADDRESS,
  REDACTED_PERSONAL,
  Redactor,
  redactOutbound,
  redactReplayFrames,
  redactSecrets,
  WITHHELD,
} from "./redact.js";

const GITHUB = `ghp_${"a1B2".repeat(9)}`;
const OPENAI = `sk-${"x9Y8".repeat(9)}`;

describe("redactSecrets", () => {
  it("masks the token shapes the submission scan knows and keeps the words around them", () => {
    const { text, count } = redactSecrets(`token is ${GITHUB} and key ${OPENAI}.`);
    expect(text).toBe(`token is ${REDACTED} and key ${REDACTED}.`);
    expect(count).toBe(2);
  });

  it("masks private key blocks and assigned passwords but not placeholders or ordinary words", () => {
    const block = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
    expect(redactSecrets(`x\n${block}\ny`).text).toBe(`x\n${REDACTED}\ny`);
    expect(redactSecrets('password = "Hunter2Hunter2!"').text).toBe(`password = "${REDACTED}"`);
    expect(redactSecrets('password = "your_password_here"').count).toBe(0);
    expect(redactSecrets("ask- the task-runner about sk-short").count).toBe(0);
  });
});

describe("protected paths", () => {
  it("mirrors the core's built-in names", () => {
    expect(isProtectedPath(".env")).toBe(true);
    expect(isProtectedPath("deploy/.env.production")).toBe(true);
    expect(isProtectedPath("deploy/.env.example")).toBe(false);
    expect(isProtectedPath("certs\\server.pem")).toBe(true);
    expect(isProtectedPath("src/main.ts")).toBe(false);
  });

  it("matches the organization's patterns by directory and glob", () => {
    expect(coveredBy("deploy/prod/values.yaml", ["deploy/prod/"])).toBe(true);
    expect(coveredBy("./config/secret.json", ["config/*.json"])).toBe(true);
    expect(coveredBy("config/a/secret.json", ["config/*.json"])).toBe(false);
    expect(coveredBy("config/a/secret.json", ["config/**.json"])).toBe(true);
    expect(coveredBy("src/app.ts", ["deploy/prod/"])).toBe(false);
  });

  it("judges calls by their path arguments and by the words of a command", () => {
    expect(callTouchesProtected("file_read", '{"path":".env"}')).toBe(true);
    expect(callTouchesProtected("file_read", '{"path":".env')).toBe(true);
    expect(callTouchesProtected("file_read", '{"path":"deploy/prod/x', ["deploy/prod/"])).toBe(
      true,
    );
    expect(callTouchesProtected("file_read", '{"path":"src/a.ts"}')).toBe(false);
    expect(callTouchesProtected("shell_run", '{"command":"cat .env | head"}')).toBe(true);
    expect(callTouchesProtected("shell_run", '{"command":"pnpm test"}')).toBe(false);
    expect(callTouchesProtected("file_read", '{"path":"deploy/prod/x"}', ["deploy/prod/"])).toBe(
      true,
    );
  });
});

describe("redactOutbound", () => {
  it("masks credential shapes, personal identifiers and private addresses", () => {
    const { text, count } = redactOutbound(
      `key ${OPENAI}; id 110101199003074278; phone 13912345678; mail a.b@example.com; host 10.1.2.3; public 8.8.8.8`,
    );
    expect(text).toBe(
      `key ${REDACTED}; id ${REDACTED_PERSONAL}; phone ${REDACTED_PERSONAL}; mail ${REDACTED_PERSONAL}; host ${REDACTED_ADDRESS}; public 8.8.8.8`,
    );
    expect(count).toBe(5);
  });

  it("masks the organization's destinations and their subdomains but not lookalikes", () => {
    const { text } = redactOutbound(
      "talk to gitlab.corp.internal:443 and ci.corp.internal, not corp.internal.evil.example or notcorp.internal",
      ["gitlab.corp.internal", "*.corp.internal"],
    );
    expect(text).toBe(
      `talk to ${REDACTED_ADDRESS}:443 and ${REDACTED_ADDRESS}, not ${REDACTED_ADDRESS}.evil.example or notcorp.internal`,
    );
  });

  it("leaves ordinary text and outside names alone", () => {
    expect(
      redactOutbound("pnpm test on github.com, port 3000", ["gitlab.corp.internal"]).count,
    ).toBe(0);
    expect(redactOutbound("version 1.39.12.34 looks like a phone prefix").text).not.toContain(
      REDACTED_PERSONAL,
    );
  });

  it("leaves package specs and @2x file names out of the email rule", () => {
    const { text, count } = redactOutbound(
      "imports vue@3.js and icon@2x.png, mail ops@corp.example.com, pin eslint@9.1.0",
    );
    expect(text).toBe(
      `imports vue@3.js and icon@2x.png, mail ${REDACTED_PERSONAL}, pin eslint@9.1.0`,
    );
    expect(count).toBe(1);
  });
});

describe("redactReplayFrames", () => {
  it("withholds a protected call and the result that answers it, and masks secrets elsewhere", () => {
    const frames = [
      { seq: 0, kind: "user", body: { text: `use ${GITHUB}`, truncated: false, images: 0 } },
      {
        seq: 1,
        kind: "assistant",
        body: {
          parts: [
            { type: "text", text: "reading" },
            { type: "tool_call", id: "a", name: "file_read", text: '{"path":".env"}' },
            { type: "tool_call", id: "b", name: "file_read", text: '{"path":"src/a.ts"}' },
            {
              type: "tool_call",
              id: "c",
              name: "file_read",
              text: '{"path":"src/c.ts',
              truncated: true,
            },
          ],
        },
      },
      { seq: 2, kind: "tool_result", body: { toolName: "file_read", text: "DB_PASS=x" } },
      {
        seq: 3,
        kind: "tool_result",
        body: { toolName: "file_read", text: `const k = "${OPENAI}"` },
      },
      { seq: 4, kind: "tool_result", body: { toolName: "file_read", text: "truncated answer" } },
    ];
    const { frames: out, summary } = redactReplayFrames(frames);
    expect(summary).toEqual({ secrets: 2, protectedCalls: 2 });
    expect(JSON.stringify(out)).not.toContain(GITHUB);
    expect(JSON.stringify(out)).not.toContain("DB_PASS");
    expect(JSON.stringify(out)).not.toContain(OPENAI);
    const result = out[2]?.body as { text: string } | undefined;
    const call = out[1]?.body as { parts: { text: string }[] } | undefined;
    expect(result?.text).toBe(WITHHELD);
    expect(call?.parts[1]?.text).toBe(WITHHELD);
    expect(call?.parts[2]?.text).toBe('{"path":"src/a.ts"}');
    expect(call?.parts[3]?.text).toBe(WITHHELD);
    expect((out[4]?.body as { text: string } | undefined)?.text).toBe(WITHHELD);
    // The input is left alone.
    expect((frames[2]?.body as { text: string } | undefined)?.text).toBe("DB_PASS=x");
  });

  it("pairs explicit results with their own calls even when they complete out of order", () => {
    const frames = [
      {
        seq: 0,
        kind: "assistant",
        body: {
          parts: [
            { type: "tool_call", id: "secret", name: "file_read", text: '{"path":".env"}' },
            { type: "tool_call", id: "safe", name: "file_read", text: '{"path":"src/a.ts"}' },
          ],
        },
      },
      { seq: 1, kind: "tool_result", body: { toolCallId: "safe", text: "safe answer" } },
      { seq: 2, kind: "tool_result", body: { toolCallId: "secret", text: "protected answer" } },
      { seq: 3, kind: "tool_result", body: { toolCallId: "missing", text: "orphan answer" } },
    ];
    const { frames: out, summary } = redactReplayFrames(frames);
    expect(summary.protectedCalls).toBe(1);
    expect((out[1]?.body as { text: string } | undefined)?.text).toBe("safe answer");
    expect((out[2]?.body as { text: string } | undefined)?.text).toBe(WITHHELD);
    expect((out[3]?.body as { text: string } | undefined)?.text).toBe(WITHHELD);
  });
});

describe("the secrets scope", () => {
  it("masks only credential shapes, named secrets and organization names", () => {
    const text = `key ${GITHUB}; phone 13912345678; mail a.b@example.com; host 10.1.2.3; svc api.corp.internal`;
    const masked = redactOutbound(text, ["corp.internal"], { scope: "secrets" });
    expect(masked.text).toContain(REDACTED); // the token shape
    expect(masked.text).toContain("13912345678"); // personal tiers stay
    expect(masked.text).toContain("a.b@example.com");
    expect(masked.text).toContain("10.1.2.3");
    expect(masked.text).toContain(REDACTED_ADDRESS); // org names still masked
    expect(masked.text).not.toContain("api.corp.internal");
  });
});

describe("the off scope", () => {
  it("masks nothing at all, custom rules included", () => {
    const text = `key ${GITHUB}; phone 13912345678; host 10.1.2.3`;
    expect(redactOutbound(text, ["corp.internal"], { scope: "off" }).text).toBe(text);
    expect(
      redactOutbound(text, [], {
        scope: "off",
        rules: { custom: [{ name: "x", pattern: "key" }] },
      }).count,
    ).toBe(0);
  });
});

describe("rule switches and custom rules", () => {
  it("switches built-in rules off individually without losing the rest", () => {
    const text = `keys ${GITHUB} ${OPENAI}; phone 13912345678; host 10.1.2.3`;
    const masked = redactOutbound(text, [], {
      rules: { disabled: ["personal:phone", "token:generic"] },
    });
    // sk- is generic's shape — that rule is off; github's shape still masks.
    expect(masked.text).toContain(OPENAI);
    expect(masked.text).toContain(REDACTED);
    expect(masked.text).toContain("13912345678");
    expect(masked.text).toContain(REDACTED_ADDRESS);
    expect(masked.spans.map((span) => span.rule)).toEqual(["token:github", "net:private-ip"]);
  });

  it("applies custom patterns, masks the named capture group, and reports every span", () => {
    const masked = redactOutbound('conn "DSN=db01;uid=sa;pwd=Str0ng!Pass" end', [], {
      rules: {
        custom: [
          { name: "dsn-password", pattern: 'pwd=([^;"]+)', group: 1 },
          { name: "project-code", pattern: "ERP-\\d{4}", insensitive: true },
        ],
      },
    });
    expect(masked.text).toBe('conn "DSN=db01;uid=sa;pwd=[已隐去：自定义规则]" end');
    expect(masked.count).toBe(1);
    expect(masked.spans[0]).toMatchObject({
      kind: "custom",
      rule: "dsn-password",
      original: "Str0ng!Pass",
    });
    const codes = redactOutbound("ticket erp-0042 and ERP-0099", [], {
      rules: { custom: [{ name: "project-code", pattern: "ERP-\\d{4}", insensitive: true }] },
    });
    expect(codes.count).toBe(2);
    expect(codes.spans.map((span) => span.original)).toEqual(["erp-0042", "ERP-0099"]);
  });

  it("skips a pattern that does not compile and reports spans with their rules", () => {
    const masked = redactOutbound(`key ${GITHUB} done`, [], {
      rules: { custom: [{ name: "broken", pattern: "([unclosed" }] },
    });
    expect(masked.text).toBe(`key ${REDACTED} done`);
    expect(masked.spans).toEqual([{ kind: "secret", rule: "token:github", original: GITHUB }]);
  });
});

describe("Redactor", () => {
  it("mints stable placeholders and restores them", () => {
    const redactor = new Redactor({ restore: true });
    const masked = redactor.mask(`a ${GITHUB} and b ${GITHUB}`);
    const [token] = masked.text.match(/\[已隐去：疑似密钥·[^\]]+\]/) ?? [];
    expect(token).toBeDefined();
    expect(masked.text).toBe(`a ${token} and b ${token}`);
    expect(masked.count).toBe(2);
    expect(redactor.restore(masked.text)).toBe(`a ${GITHUB} and b ${GITHUB}`);
  });

  it("uses fixed labels when restore is off, leaving nothing to put back", () => {
    const redactor = new Redactor({ restore: false });
    const masked = redactor.mask(`key ${GITHUB}`);
    expect(masked.text).toContain(REDACTED);
    expect(redactor.restore(masked.text)).toBe(masked.text);
  });

  it("honours the secrets scope and leaves unknown placeholders alone", () => {
    const redactor = new Redactor({ scope: "secrets", restore: true });
    const masked = redactor.mask("phone 13912345678");
    expect(masked.text).toBe("phone 13912345678");
    expect(redactor.restore("[已隐去：疑似密钥·zzz·1]")).toBe("[已隐去：疑似密钥·zzz·1]");
  });
});

describe("parsePolicyDlp", () => {
  const valid = {
    scope: "full",
    restore: true,
    rules: {
      combine: "merge",
      disabled: ["token:generic"],
      domains: ["*.corp.example", "internal:8443"],
      custom: [{ name: "ticket", pattern: "TCK-d+", insensitive: true }],
    },
  };

  it("takes a well-formed rule and refuses malformed ones", () => {
    expect(parsePolicyDlp(valid)).toEqual(valid);
    expect(parsePolicyDlp({ scope: "loud" })).toEqual(expect.stringContaining("scope"));
    expect(parsePolicyDlp({ ...valid, extra: 1 })).toEqual(expect.stringContaining("extra"));
    expect(parsePolicyDlp({ ...valid, rules: { disabled: ["no-such-rule"] } })).toEqual(
      expect.stringContaining("disabled"),
    );
    expect(parsePolicyDlp({ ...valid, rules: { domains: ["not a host!"] } })).toEqual(
      expect.stringContaining("domains"),
    );
    expect(parsePolicyDlp({ ...valid, rules: { custom: [{ name: "x", pattern: "(" }] } })).toEqual(
      expect.stringContaining("compile"),
    );
  });

  it("refuses quantifiers nested in a quantified group, the catastrophic shape", () => {
    const custom = (pattern: string) => ({
      ...valid,
      rules: { custom: [{ name: "x", pattern }] },
    });
    expect(parsePolicyDlp(custom("(a+)+$"))).toEqual(expect.stringContaining("exponential"));
    expect(parsePolicyDlp(custom("(a?)*b"))).toEqual(expect.stringContaining("exponential"));
    expect(parsePolicyDlp(custom("((aa)+)+"))).toEqual(expect.stringContaining("exponential"));
    // Ordinary quantifiers, even inside groups, are fine.
    expect(parsePolicyDlp(custom("(d{2,4})-foo"))).not.toEqual(
      expect.stringContaining("exponential"),
    );
    expect(parsePolicyDlp(custom("x(yz)*w"))).not.toEqual(expect.stringContaining("exponential"));
    expect(parsePolicyDlp(custom("a+b+"))).not.toEqual(expect.stringContaining("exponential"));
  });
});
