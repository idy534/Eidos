// @vitest-environment node
// Chinese text the desktop shows must go through t() or msg(), or the English UI shows Chinese.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = path.resolve(__dirname, "../../..");
const CHINESE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

// Chinese that is matched or stored rather than shown.
const ALLOWED: Record<string, readonly string[]> = {
  // Search words, so `/` finds a command in either language.
  "desktop/renderer/src/components/slash-commands.ts": ["计划", "目标", "团队", "压缩", "上下文", "分叉", "审阅", "状态", "用量", "模型", "插件"],
  // Compared with an error message an older Runtime sends.
  "desktop/renderer/src/session-state.ts": ["这个审批已经失效。"],
  // Brackets that mark an inline reference inside the message text.
  "desktop/shared/inline-references.ts": ["［", "］"],
};

function sources(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "desktop"], { cwd: root })
    .toString()
    .split("\0")
    .filter((file) => /\.(ts|tsx|cts)$/.test(file) && !/\.test\.|\/test\//.test(file) && !file.startsWith("desktop/shared/i18n/"));
}

/** Whether the node is (a branch of) the message argument of t() or msg(). */
function isMessage(node: ts.Node): boolean {
  let child = node;
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)
    || (ts.isConditionalExpression(parent) && child !== parent.condition)
    || (ts.isBinaryExpression(parent)
      && (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken || parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)))) {
    child = parent;
    parent = parent.parent;
  }
  return !!parent && ts.isCallExpression(parent) && parent.arguments[0] === child
    && ts.isIdentifier(parent.expression) && ["t", "msg"].includes(parent.expression.text);
}

function untranslated(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const text = ts.isStringLiteralLike(node) || ts.isJsxText(node) ? node.text
      : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("…")
        : undefined;
    if (text !== undefined && CHINESE.test(text) && !isMessage(node) && !ALLOWED[file]?.includes(text.trim())) {
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${text.trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("shows no Chinese that bypasses translation", () => {
  expect(sources().flatMap(untranslated)).toEqual([]);
});
