import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import type { Components } from "react-markdown";
import { tNow, useT } from "./i18n.js";

for (const [name, language] of Object.entries({
  bash,
  cpp,
  csharp,
  css,
  diff,
  go,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
})) {
  hljs.registerLanguage(name, language);
}
hljs.registerAliases(["sh", "shell", "zsh", "powershell", "ps1"], { languageName: "bash" });
hljs.registerAliases(["ts", "tsx"], { languageName: "typescript" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["html", "vue"], { languageName: "xml" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["rs"], { languageName: "rust" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["cs"], { languageName: "csharp" });
hljs.registerAliases(["kt"], { languageName: "kotlin" });
hljs.registerAliases(["md"], { languageName: "markdown" });

const textOf = (node: ReactNode): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : node !== null && typeof node === "object" && "props" in node
        ? textOf((node.props as { children?: ReactNode }).children)
        : "";

/** Highlighted HTML for a code block; highlight.js escapes the code itself. Undefined when the language is unknown. */
export function highlighted(code: string, language: string | undefined): string | undefined {
  if (language === undefined || hljs.getLanguage(language) === undefined) return undefined;
  return hljs.highlight(code, { language, ignoreIllegals: true }).value;
}

/** `src/a.ts`, `src/a.ts:12` or `src/a.ts:12-20`: the path part, when it names a file. */
export function fileReference(text: string): { path: string; line?: string } | undefined {
  const match = /^((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]+)(?::(\d+(?:-\d+)?))?$/.exec(text.trim());
  if (match === null || match[1] === undefined) return undefined;
  return match[2] === undefined ? { path: match[1] } : { path: match[1], line: match[2] };
}

/**
 * Turns highlight.js output into React elements: only its spans and their
 * classes are kept, and every piece of code goes in as text, so nothing in a
 * reply can become markup.
 */
function spans(html: string): ReactNode[] {
  const root = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html").body.firstChild;
  let key = 0;
  const walk = (node: Node): ReactNode[] =>
    [...node.childNodes].map((child) => {
      if (child.nodeType === Node.TEXT_NODE) return child.textContent ?? "";
      if (child instanceof HTMLElement && child.tagName === "SPAN") {
        key += 1;
        return (
          <span key={key} className={child.className}>
            {walk(child)}
          </span>
        );
      }
      return child.textContent ?? "";
    });
  return root === null ? [] : walk(root);
}

export function CodeBlock({ code, language }: { code: string; language: string | undefined }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const html = highlighted(code, language);
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{language ?? t("md.text")}</span>
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            void window.kaelvik.copyText(code).then((done) => {
              if (!done) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? t("md.copied") : t("md.copy")}
        </button>
      </div>
      <pre>
        {html === undefined ? (
          <code>{code}</code>
        ) : (
          <code className={`hljs language-${language}`}>{spans(html)}</code>
        )}
      </pre>
    </div>
  );
}

export function replyComponents(
  files: ReadonlySet<string>,
  openBrowser?: (url: string) => void,
): Components {
  return {
    a: ({ node: _node, href, ...props }) => (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => {
          if (!href || !/^https?:\/\//i.test(href) || openBrowser === undefined) return;
          event.preventDefault();
          openBrowser(href);
        }}
      />
    ),
    pre: ({ children }) => {
      const child = Array.isArray(children) ? children[0] : children;
      const className =
        child !== null && typeof child === "object" && "props" in child
          ? ((child.props as { className?: string }).className ?? "")
          : "";
      const language = /language-([\w+-]+)/.exec(className)?.[1]?.toLowerCase();
      return <CodeBlock code={textOf(children).replace(/\n$/, "")} language={language} />;
    },
    code: ({ node: _node, children, className, ...props }) => {
      const text = textOf(children);
      const reference = className === undefined ? fileReference(text) : undefined;
      if (reference !== undefined && files.has(reference.path)) {
        return (
          <button
            type="button"
            className="file-link"
            title={tNow("md.reveal", { path: reference.path })}
            onClick={() => void window.kaelvik.revealFile(reference.path)}
          >
            {text}
          </button>
        );
      }
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    },
  };
}

export const ReplyContext = createContext<{
  files: ReadonlySet<string>;
  openBrowser?: (url: string) => void;
}>({ files: new Set() });

/** The reply components for the project in view. */
export function useReplyComponents(): Components {
  const { files, openBrowser } = useContext(ReplyContext);
  return useMemo(() => replyComponents(files, openBrowser), [files, openBrowser]);
}
