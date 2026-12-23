import { memo, useMemo, type ComponentProps } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { ArtifactImage, ArtifactLink, resolveImageTarget, useArtifacts } from "./ArtifactContext.js";
import { Tooltip } from "./Tooltip.js";
import { CodeBlock } from "./CodeBlock.js";
import { t } from "../../../shared/i18n/index.js";
import { useLanguage } from "../i18n.js";

interface HastTextNode {
  type: "text";
  value: string;
}

interface HastElementNode {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
  position?: { start: { line: number }; end: { line: number } };
}

type HastNode = HastTextNode | HastElementNode | { type: string; [key: string]: unknown };

function rehypeSourceLines() {
  return (tree: { children?: HastNode[] }) => {
    function visit(node: HastNode): void {
      if (node.type === "element") {
        const element = node as HastElementNode;
        if (element.position) {
          element.properties = {
            ...element.properties,
            "data-source-line": element.position.start.line,
            "data-source-end-line": element.position.end.line,
          };
        }
      }
      if ("children" in node && Array.isArray(node.children)) node.children.forEach(visit);
    }
    tree.children?.forEach(visit);
  };
}

function isMathElement(node: HastElementNode): boolean {
  if (node.tagName === "math" || node.tagName === "annotation") return true;
  const className = node.properties?.className;
  if (Array.isArray(className)) {
    return className.some((name) => typeof name === "string" && name.startsWith("katex"));
  }
  if (typeof className === "string") {
    return className.includes("katex");
  }
  return false;
}

const TOKEN_SPLIT_REGEX = /(\s+|[a-zA-Z0-9_-]+|[^\s\w])/gu;

function splitTokens(text: string): HastNode[] {
  if (!text) return [];
  const parts = text.match(TOKEN_SPLIT_REGEX);
  if (!parts) return [{ type: "text", value: text }];

  const nodes: HastNode[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (!part.trim()) {
      nodes.push({ type: "text", value: part });
    } else {
      nodes.push({
        type: "element",
        tagName: "span",
        properties: { className: ["streaming-token-fade"] },
        children: [{ type: "text", value: part }],
      });
    }
  }
  return nodes;
}

function rehypeStreamingFade() {
  return (tree: { children?: HastNode[] }) => {
    let lastTextNode: HastTextNode | null = null;
    function findLastText(node: HastNode): void {
      if (!("children" in node) || !Array.isArray(node.children)) return;
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (
          child
          && child.type === "text"
          && typeof (child as HastTextNode).value === "string"
          && (child as HastTextNode).value.trim().length > 0
        ) {
          lastTextNode = child as HastTextNode;
          return;
        }
        if (child && child.type === "element" && "tagName" in child) {
          const element = child as HastElementNode;
          if (
            element.tagName !== "pre"
            && element.tagName !== "code"
            && element.tagName !== "svg"
            && !isMathElement(element)
          ) {
            findLastText(child);
            if (lastTextNode) return;
          }
        }
      }
    }
    findLastText(tree as HastNode);

    if (lastTextNode && (lastTextNode as HastTextNode).value) {
      const tokens = splitTokens((lastTextNode as HastTextNode).value);
      const target = lastTextNode as unknown as HastElementNode;
      target.type = "element";
      target.tagName = "span";
      target.properties = {};
      target.children = tokens;
    }
  };
}

type MarkdownRehypePlugins = NonNullable<ComponentProps<typeof Markdown>["rehypePlugins"]>;
type MarkdownRemarkPlugins = NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]>;
const KATEX_REHYPE_OPTIONS = { throwOnError: false, strict: false };
const BASE_REHYPE_PLUGINS: MarkdownRehypePlugins = [
  [rehypeKatex, KATEX_REHYPE_OPTIONS] as unknown as MarkdownRehypePlugins[number],
];
const STREAMING_REHYPE_PLUGINS: MarkdownRehypePlugins = [
  [rehypeKatex, KATEX_REHYPE_OPTIONS] as unknown as MarkdownRehypePlugins[number],
  rehypeStreamingFade as unknown as MarkdownRehypePlugins[number],
];
const REMARK_PLUGINS: MarkdownRemarkPlugins = [
  [remarkGfm, { singleTilde: false }] as unknown as MarkdownRemarkPlugins[number],
  remarkMath,
];

/** Remote images never load automatically: a fetch would expose the URL to that host. */
function RemoteImage({ src, alt }: { src: string; alt: string }) {
  const actions = useArtifacts();
  let host = src;
  try { host = new URL(src).host; } catch { /* keep the literal source */ }
  const content = <>
    <span className="markdown-remote-image-label">{alt}</span>
    <span className="markdown-remote-image-host">{host}</span>
  </>;
  if (!actions) return <span className="markdown-remote-image">{content}</span>;
  return (
    <Tooltip content={src} className="eidos-link-tooltip">
      <button
        type="button"
        className="markdown-remote-image"
        aria-label={t("在浏览器中打开远程图片 {{alt}}（{{host}}）", { alt, host })}
        onClick={() => actions.openBrowser(src)}
      >
        {content}
      </button>
    </Tooltip>
  );
}

function MarkdownImage({ src, alt, documentPath }: ComponentProps<"img"> & { documentPath?: string }) {
  const actions = useArtifacts();
  const label = alt || t("图片");
  if (typeof src === "string" && /^https?:\/\/[^/]/i.test(src)) return <RemoteImage src={src} alt={label} />;
  const target = actions && typeof src === "string" ? resolveImageTarget(src, actions, documentPath) : undefined;
  if (target) {
    return <ArtifactImage path={target.path} alt={label} root={target.root} {...(target.rootId === undefined || target.root === actions?.executionRoot ? {} : { rootId: target.rootId })} />;
  }
  return <span className="markdown-image-alt" {...(typeof src === "string" && src ? { title: src } : {})}>{actions && !documentPath && src ? t("{{label}}（不在当前工作区，无法显示）", { label }) : label}</span>;
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
  documentPath,
  onNoteLink,
  isStreaming = false,
}: {
  content: string;
  className?: string;
  documentPath?: string;
  onNoteLink?: ((path: string) => void) | undefined;
  isStreaming?: boolean;
}) {
  useLanguage();
  const remarkPlugins = useMemo(() => REMARK_PLUGINS, []);
  const rehypePlugins = useMemo(
    () => {
      const plugins = isStreaming ? STREAMING_REHYPE_PLUGINS : BASE_REHYPE_PLUGINS;
      return documentPath ? [...plugins, rehypeSourceLines] : plugins;
    },
    [documentPath, isStreaming],
  );

  const components = useMemo<ComponentProps<typeof Markdown>["components"]>(() => ({
    a: ({ children, href }) => {
      if (onNoteLink && href && !/[:?#\\]/.test(href) && !href.startsWith("/") && href.endsWith(".md")) {
        let path: string;
        try { path = decodeURIComponent(href); } catch { return <span>{children}</span>; }
        if (path.split("/").some((part) => !part || part === "." || part === "..")) return <span>{children}</span>;
        return <a href={href} onClick={(event) => { event.preventDefault(); onNoteLink(path); }}>{children}</a>;
      }
      return <ArtifactLink {...(href ? { href } : {})} {...(documentPath ? { documentPath } : {})}>{children}</ArtifactLink>;
    },
    img: ({ alt, src }) => <MarkdownImage alt={alt} src={src} {...(documentPath ? { documentPath } : {})} />,
    pre: ({ children, node }) => documentPath
      ? <div data-source-line={node?.position?.start.line} data-source-end-line={node?.position?.end.line}>{children}</div>
      : <>{children}</>,
    code: ({ className, children }) => {
      const isBlock = Boolean(className) || String(children ?? "").includes("\n");
      if (isBlock) {
        return (
          <CodeBlock className={className} isStreaming={isStreaming}>
            {children}
          </CodeBlock>
        );
      }
      return <code className={className}>{children}</code>;
    },
  }), [documentPath, isStreaming, onNoteLink]);

  return (
    <div className={className ? `markdown-body ${className}` : "markdown-body"}>
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        skipHtml
        urlTransform={(url) => /^(?:javascript|vbscript|data):/i.test(url) ? "" : url}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
});
