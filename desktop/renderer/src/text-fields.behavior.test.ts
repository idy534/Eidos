import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Text fields get their well, border and focus ring only from styles/controls.css (and its tokens).
// Component stylesheets may size and pad a field, but never restyle how it looks or how it shows focus.

const sourceRoot = __dirname;
const files = (readdirSync(sourceRoot, { recursive: true }) as string[]).map((file) => file.split(path.sep).join("/"));
const shared = new Set(["styles/controls.css", "styles/tokens.css"]);
const nonText = /\[type="(checkbox|radio|range|color|file|hidden|button|submit|reset|image)"\]/;

function classesOnTextFields(): Set<string> {
  const classes = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".tsx") && !name.includes(".test."))) {
    const source = readFileSync(path.join(sourceRoot, file), "utf8");
    for (const [, , attributes = ""] of source.matchAll(/<(input|textarea)\b((?:=>|[^>])*)>/g)) {
      if (/\btype="(checkbox|radio|range|color|file|hidden|button|submit|reset|image)"/.test(attributes)) continue;
      const className = /className=(?:"([^"]*)"|\{`([^`]*)`\}|\{"([^"]*)"\})/.exec(attributes);
      const value = className?.slice(1).find((part) => part !== undefined) ?? "";
      for (const name of value.replace(/\$\{[^}]*\}/g, " ").split(/\s+/)) if (/^[\w-]+$/.test(name)) classes.add(name);
    }
  }
  return classes;
}

// The last compound selector: the element the rule styles.
function subjectOf(selector: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index++) {
    const character = selector[index];
    if (character === "(") depth++;
    else if (character === ")") depth--;
    else if (depth === 0 && /[\s>+~]/.test(character!)) start = index + 1;
  }
  return selector.slice(start);
}

function declarations(body: string): Array<[string, string]> {
  return body.split(";").map((declaration) => declaration.trim()).filter(Boolean).map((declaration) => {
    const colon = declaration.indexOf(":");
    return [declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim()] as [string, string];
  });
}

function fieldLookViolations(): string[] {
  const fieldClasses = classesOnTextFields();
  const violations: string[] = [];
  for (const file of files.filter((name) => name.endsWith(".css") && !shared.has(name))) {
    const css = readFileSync(path.join(sourceRoot, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selectorList = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const selector of selectorList.split(",").map((part) => part.trim())) {
        const subject = subjectOf(selector);
        if (subject.includes("::") || nonText.test(subject)) continue;
        const element = /^(input|textarea)\b/.test(subject);
        const classes = [...subject.matchAll(/\.([\w-]+)/g)].map(([, name]) => name!);
        if (!element && !classes.some((name) => fieldClasses.has(name))) continue;
        for (const [property, value] of declarations(body)) {
          const usesFieldToken = value.includes("var(--field-");
          const cleared = /^(0|none|transparent)$/.test(value);
          const look = ["background", "background-color", "box-shadow", "border", "border-color", "border-width", "outline"].includes(property);
          if (look && !usesFieldToken && !cleared) violations.push(`${file}: ${selector} { ${property}: ${value} }`);
          if (/:focus/.test(subject) && property === "box-shadow" && value === "none") violations.push(`${file}: ${selector} removes the focus ring`);
        }
      }
    }
  }
  return violations;
}

describe("text fields", () => {
  it("take their well, border and focus ring only from the shared field styles", () => {
    expect(fieldLookViolations()).toEqual([]);
  });

  it("finds the classes put on text fields, so the guard above has something to check", () => {
    const classes = classesOnTextFields();
    for (const name of ["clarification-textarea", "approval-feedback-input", "agent-editor__text-input", "field-bare"]) {
      expect(classes).toContain(name);
    }
  });
});
