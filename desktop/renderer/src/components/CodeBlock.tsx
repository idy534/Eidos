import { memo, useEffect, useState, type ReactNode } from "react";
import { DiffViewer } from "./DiffViewer.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { CopyIcon, CheckmarkIcon } from "./MenuIcons.js";
import { Tooltip } from "./Tooltip.js";
import { t } from "../../../shared/i18n/index.js";
import { useLanguage } from "../i18n.js";

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  py: "Python",
  python: "Python",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  sh: "Bash",
  bash: "Bash",
  zsh: "Bash",
  shell: "Bash",
  rust: "Rust",
  rs: "Rust",
  go: "Go",
  sql: "SQL",
  yaml: "YAML",
  yml: "YAML",
  md: "Markdown",
  markdown: "Markdown",
  diff: "Diff",
  mermaid: "Mermaid",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  csharp: "C#",
  "c#": "C#",
  cs: "C#",
  fsharp: "F#",
  "f#": "F#",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  swift: "Swift",
  php: "PHP",
  ruby: "Ruby",
  rb: "Ruby",
  lua: "Lua",
  golang: "Go",
  docker: "Dockerfile",
  dockerfile: "Dockerfile",
  xml: "XML",
  toml: "TOML",
  ini: "INI",
  graphql: "GraphQL",
  proto: "Protobuf",
  protobuf: "Protobuf",
};

const LANGUAGE_ALIASES: Record<string, string> = {
  golang: "go",
  rs: "rust",
  py: "python",
  js: "javascript",
  ts: "typescript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  "f#": "fsharp",
  fs: "fsharp",
  docker: "dockerfile",
  rb: "ruby",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  text: "text",
  txt: "text",
  plaintext: "text",
};

function formatLanguage(lang: string): string {
  const normalized = lang.toLowerCase();
  if (LANGUAGE_LABELS[normalized]) {
    return LANGUAGE_LABELS[normalized]!;
  }
  if (!lang) return "Text";
  return lang.charAt(0).toUpperCase() + lang.slice(1).toLowerCase();
}

export const CodeBlock = memo(function CodeBlock({
  className,
  title,
  children,
  isStreaming = false,
}: {
  className?: string | undefined;
  title?: string | undefined;
  children?: ReactNode;
  isStreaming?: boolean | undefined;
}) {
  useLanguage();
  const match = /language-([a-zA-Z0-9_+#.-]+)/.exec(className || "");
  const lang = match ? match[1]! : "";
  const rawCode = String(children ?? "").replace(/\n$/, "");
  const [shikiHtml, setShikiHtml] = useState<string>();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    if (!rawCode || isStreaming || !lang || lang === "mermaid" || lang === "diff") {
      return;
    }
    const normalizedLang = lang.toLowerCase();
    const targetLang = LANGUAGE_ALIASES[normalizedLang] ?? normalizedLang;
    void import("shiki")
      .then(async ({ codeToHtml }) => {
        try {
          const rendered = await codeToHtml(rawCode, {
            lang: targetLang,
            themes: { light: "github-light-default", dark: "github-dark-default" },
          });
          if (active) setShikiHtml(rendered);
        } catch {
          try {
            const fallback = await codeToHtml(rawCode, {
              lang: "text",
              themes: { light: "github-light-default", dark: "github-dark-default" },
            });
            if (active) setShikiHtml(fallback);
          } catch {}
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [rawCode, lang, isStreaming]);

  if (lang.toLowerCase() === "mermaid") {
    return <MermaidBlock code={rawCode} />;
  }

  if (lang.toLowerCase() === "diff") {
    return <DiffViewer diff={rawCode} title={t("代码差异")} />;
  }

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(rawCode).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      });
    }
  };

  return (
    <div className="code-block-card" role="region" aria-label={t("{{lang}}片段", { lang: lang || t("代码") })}>
      <div className="code-block-header">
        <span className="code-block-language">{title ?? formatLanguage(lang || "text")}</span>
        <Tooltip content={copied ? t("已复制代码") : t("复制代码")}>
          <button
            type="button"
            className="code-copy-btn"
            onClick={handleCopy}
            aria-label={copied ? t("已复制代码") : t("复制代码")}
            title={copied ? t("已复制代码") : t("复制代码")}
          >
            {copied ? (
              <CheckmarkIcon className="copy-icon-svg copy-icon-svg--copied" />
            ) : (
              <CopyIcon className="copy-icon-svg" />
            )}
          </button>
        </Tooltip>
      </div>
      <div className="code-block-content">
        {shikiHtml ? (
          <div className="shiki-code-body" dangerouslySetInnerHTML={{ __html: shikiHtml }} />
        ) : (
          <pre>
            <code className={className}>{rawCode}</code>
          </pre>
        )}
      </div>
    </div>
  );
});
