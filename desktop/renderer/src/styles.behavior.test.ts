import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readRendererStyleModules, readRendererStyles } from "../test/read-styles.js";

const styles = readRendererStyles();
const dockStyles = readFileSync(
  path.resolve(process.cwd(), "desktop/renderer/src/components/WorkspaceDock.css"),
  "utf8",
);

describe("renderer style ownership", () => {
  it("loads every local module once through the ordered CSS entry", () => {
    const modules = readRendererStyleModules();
    const rendererRoot = path.resolve(process.cwd(), "desktop/renderer/src");
    const localFiles = readdirSync(rendererRoot, { recursive: true })
      .filter((file) => typeof file === "string" && file.endsWith(".css") && file !== "styles.css")
      .map((file) => path.join(rendererRoot, file as string));
    expect(new Set(modules.map(({ file }) => file)).size).toBe(modules.length);
    expect(modules.map(({ file }) => file).sort()).toEqual(localFiles.sort());
    expect(modules[0]?.file).toBe(path.join(rendererRoot, "styles/tokens.css"));
    expect(modules[1]?.file).toBe(path.join(rendererRoot, "styles/base.css"));
    for (const { styles: moduleStyles } of modules) expect(moduleStyles).not.toMatch(/^@import/m);
  });
});

describe("workspace file preview scrolling", () => {
  it("pins the horizontal scrollbar to the preview pane instead of the end of the file", () => {
    expect(styles).toMatch(/\.workspace-preview-pane\s*\{[^}]*overflow:\s*auto;/s);
    expect(styles).toMatch(/\.workspace-text-preview,\s*\.workspace-code-preview pre\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*100%;[^}]*overflow:\s*visible;/s);
    expect(styles).toMatch(/\.workspace-preview-bar\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s);
  });

  it("keeps line numbers pinned while scrolling sideways, with an opaque gutter that carries the row tint", () => {
    expect(styles).toMatch(/\.workspace-code-preview \.line::before\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;[^}]*box-sizing:\s*border-box;[^}]*background:\s*var\(--preview-gutter-bg\);/s);
    expect(styles).toMatch(/\.preview-line-number,\s*\.preview-line-sign\s*\{[^}]*position:\s*sticky;[^}]*background:\s*linear-gradient\(var\(--preview-row-tint\)/s);
    // 行号列占用左内边距，钉住前后代码相对位置不变
    expect(styles).toMatch(/\.workspace-text-preview,\s*\.workspace-code-preview pre\s*\{[^}]*padding:\s*1rem 1\.25rem 4rem 0;/s);
  });

  it("floats transient preview notices so loading changes never push the code down", () => {
    expect(styles).toMatch(/\.workspace-preview-toast-anchor\s*\{[^}]*position:\s*sticky;[^}]*height:\s*0;/s);
    expect(styles).toMatch(/\.workspace-preview-toast-anchor \.workspace-preview-notice\s*\{[^}]*position:\s*static;/s);
  });
});

describe("focus ring and dark theme", () => {
  it("provides a visible keyboard focus ring and dark theme tokens", () => {
    expect(styles).not.toMatch(/--focus-ring:\s*none;/);
    expect(styles).toMatch(/--focus-ring:\s*2px\s+solid/);
    expect(styles).toContain(':root[data-theme="dark"]');
    expect(styles).toContain("@media (prefers-color-scheme: dark)");
    expect(styles).toMatch(/\[type="file"\]\):focus-visible,\s*select:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\);/s);
    // Text fields show focus only as an accent edge on the well: no halo, no second outline.
    expect(styles.match(/--field-focus-ring:[^;]*;/g)).toEqual(["--field-focus-ring: 0 0 0 1px rgb(var(--accent-rgb));"]);
    expect(styles).toMatch(/--field-invalid-ring:\s*0 0 0 1px var\(--danger\);/);
    expect(styles).not.toMatch(/var\(--control-edge\),\s*var\(--field-focus-ring\)/);
    expect(styles).not.toMatch(/^(input|textarea):focus-visible/m);
  });

  it("themes app headers, Shiki dual-theme blocks, and Windows dark sidebar", () => {
    expect(styles).toMatch(/\.workspace-header\s*\{[^}]*background:\s*rgb\(var\(--surface-rgb\)\s*\/\s*0\.90\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock__header\s*\{[^}]*background:\s*rgb\(var\(--dock-bg-rgb\)\s*\/\s*0\.90\);/s);
    expect(styles).toMatch(/:root\[data-theme="dark"\]\s+\.shiki[^}]*color:\s*var\(--shiki-dark\)\s*!important;/s);
    expect(styles).toMatch(/:root\[data-platform="windows"\]\[data-theme="dark"\]\s*\{[^}]*--sidebar:\s*var\(--sidebar-solid\);/s);
    expect(styles).toMatch(/:root\[data-platform="windows"\]:not\(\[data-theme="light"\]\)\s*\{[^}]*--sidebar:\s*var\(--sidebar-solid\);/s);
  });
});

describe("interactive color tokens", () => {
  it("does not use the dark green hover token", () => {
    expect(styles).not.toContain("--accent-hover");
    expect(styles).not.toContain("#244b39");
    expect(styles).toMatch(/button:hover:not\(:disabled\)\s*\{[^}]*background: var\(--surface-hover\);/);
  });

  it("keeps unified primary and danger buttons legible through pointer interaction", () => {
    // Action variants retain their contrast throughout pointer interaction.
    expect(styles).not.toMatch(/\.btn--primary:hover[^{]*\{[^}]*background:\s*var\(--primary-action-bg-hover\);/s);
    // Hover lightens and press darkens whichever accent the user picked.
    expect(styles).toMatch(/--action-primary-hover:\s*color-mix\(in srgb, var\(--accent\) 92%, #fff\);/);
    expect(styles).toMatch(/--action-primary-active:\s*color-mix\(in srgb, var\(--accent\) 92%, #000\);/);
    // Text on an accent fill follows the accent, so a light accent such as lime gets dark text.
    expect(styles).toMatch(/\.btn--primary\s*\{[^}]*color:\s*var\(--accent-on\);[^}]*background-color:\s*var\(--accent\);/s);
    expect(styles).toMatch(/\.btn--primary:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--accent-on\);[^}]*background-color:\s*var\(--action-primary-hover\);/s);
    expect(styles).toMatch(/\.btn--primary:active:not\(:disabled\)\s*\{[^}]*color:\s*var\(--accent-on\);[^}]*background-color:\s*var\(--action-primary-active\);/s);
    expect(styles).toMatch(/\.composer-submit-btn\s*\{[^}]*background-color:\s*var\(--accent\) !important;[^}]*color:\s*var\(--accent-on\) !important;/s);

    // Danger is a red tint with red text in every state, a step below the primary action.
    expect(styles).toMatch(/--action-danger:\s*color-mix\(in srgb, var\(--danger\) 12%, transparent\);/);
    expect(styles).toMatch(/--action-danger-text:\s*#b3262b;/);
    expect(styles).toMatch(/\.btn--danger\s*\{[^}]*color:\s*var\(--action-danger-text\);[^}]*background-color:\s*var\(--action-danger\);/s);
    expect(styles).toMatch(/\.btn--danger:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--action-danger-text\);[^}]*background-color:\s*var\(--action-danger-hover\);/s);
    expect(styles).toMatch(/\.btn--danger:active:not\(:disabled\)\s*\{[^}]*color:\s*var\(--action-danger-text\);[^}]*background-color:\s*var\(--action-danger-active\);/s);
  });

  it("draws filled buttons flat, with no gradient, inner highlight or glow", () => {
    for (const selector of ["btn--primary", "btn--secondary", "btn--danger", "composer-submit-btn", "primary-action-btn"]) {
      const rules = Array.from(styles.matchAll(new RegExp(`\\.${selector}(?![\\w-])[^{}]*\\{([^}]*)\\}`, "g"))).map((match) => match[1] ?? "");
      expect(rules.length).toBeGreaterThan(0);
      for (const body of rules) {
        expect(body).not.toMatch(/linear-gradient\(180deg, rgb\(255 255 255/);
        expect(body).not.toMatch(/box-shadow:[^;]*inset/);
        expect(body).not.toMatch(/box-shadow:[^;]*rgb\(var\(--accent-rgb\)/);
      }
    }
    expect(styles).toMatch(/--primary-action-shadow:\s*none;/);
  });

  it("greys out a disabled filled button instead of fading its colour", () => {
    expect(styles).toMatch(/\.btn--primary:disabled:not\(\.btn--loading\),[^{]*\.btn--danger:disabled:not\(\.btn--loading\),[^{]*\{[^}]*opacity:\s*1;[^}]*color:\s*var\(--text-tertiary\);[^}]*background:\s*var\(--control-fill-disabled\);/s);
    expect(styles).toMatch(/\.btn--loading:disabled\s*\{[^}]*opacity:\s*1;/s);
  });

  it("does not wash out the selected session item on hover and keeps it borderless matching hover surface", () => {
    expect(styles).toMatch(
      /\.session-list\s*>\s*\.session-item\s*>\s*button:not\(\.selected\):hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--sidebar-item-hover\);/s,
    );
    expect(styles).toMatch(
      /\.session-list\s*>\s*\.session-item\s*>\s*button\.selected:hover[^{]*\{[^}]*background:\s*var\(--sidebar-item-hover\);/s,
    );
    expect(styles).not.toMatch(
      /\.session-list\s*>\s*\.session-item\s*>\s*button\.selected\s*\{[^}]*border-color:/s,
    );
  });

  it("unifies project row hover background and avoids dual hover backgrounds on toggle and add button", () => {
    expect(styles).toMatch(
      /\.workspace-title-row:not\(\.workspace-title-row--recent\):hover,\s*\.workspace-title-row:not\(\.workspace-title-row--recent\):focus-within\s*\{[^}]*background:\s*var\(--sidebar-item-hover\);/s,
    );
    expect(styles).toMatch(
      /\.workspace-toggle:not\(\.workspace-toggle--recent\):hover:not\(:disabled\),\s*\.workspace-toggle:not\(\.workspace-toggle--recent\):active:not\(:disabled\)\s*\{[^}]*background:\s*transparent;/s,
    );
    expect(styles).toMatch(
      /\.workspace-add:hover:not\(:disabled\),\s*\.workspace-add:focus-visible\s*\{[^}]*background:\s*rgb\(var\(--ink-rgb\)\s*\/\s*0\.08\);/s,
    );
  });

  it("keeps session content centered and reserves one shared action rail", () => {
    expect(dockStyles).toMatch(/\.workspace-body--session-centered\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\);/s);
    expect(dockStyles).toMatch(/\.workspace-body--session-centered \.workspace-main-column\s*\{[^}]*grid-column: 1;[^}]*width: 100%;[^}]*margin: 0;/s);
    expect(dockStyles).toMatch(/\.workspace-main\s*\{[^}]*flex: 1 1 auto;/s);
    expect(dockStyles).toMatch(/\.workspace-body--session-centered \.workspace-main-column > \.session-header\s*\{[^}]*padding-right: 0\.75rem;/s);
  });

  it("keeps the feed and composer on one fixed centered content frame", () => {
      expect(dockStyles).toMatch(/\.workspace-main\s*\{[^}]*--session-content-width: 49rem;/s);
    expect(styles).toMatch(/\.feed\s*\{[^}]*padding: 1\.25rem max\(1\.75rem, calc\(\(100% - var\(--session-content-width\)\) \/ 2\)\);/s);
    expect(styles).toMatch(/\.feed-item--assistant\s*\{[^}]*width: min\(100%, var\(--session-content-width\)\);[^}]*max-width: var\(--session-content-width\);[^}]*margin-inline: auto;[^}]*padding-left: 0\.75rem;/s);
    expect(styles).toMatch(/\.composer\s*\{[^}]*width: min\(calc\(100% - 3\.5rem\), var\(--session-content-width\)\);/s);
    expect(styles).toMatch(/\.composer\s*\{[^}]*border:\s*1px solid rgb\(var\(--ink-rgb\)\s*\/\s*0\.09\);/s);
    expect(styles).not.toMatch(/\.composer:focus-within/);
  });

  it("keeps a narrow dock beside the session and aligns its header controls", () => {
    expect(dockStyles).toMatch(/\.workspace-body--with-dock\s*\{[^}]*--workspace-dock-width: clamp\(20rem, 32vw, 28rem\);/s);
    expect(dockStyles).toMatch(/\.workspace-body--with-dock\s*\{[^}]*grid-template-columns: minmax\(16rem, 1fr\) 0\.5rem var\(--workspace-dock-width\);/s);
    expect(dockStyles).not.toMatch(/\.workspace-body--with-dock:not\(\.workspace-body--expanded\)\s*\.workspace-dock\s*\{[^}]*position: absolute;/s);
    expect(dockStyles).toMatch(/\.workspace-dock__add \.dropdown-trigger,\s*\.workspace-dock__actions \.icon-button\s*\{[^}]*width: 32px;[^}]*height: 28px;[^}]*min-height: 28px;[^}]*border-radius: 14px;/s);
    expect(dockStyles).toMatch(/\.workspace-dock__add \.dropdown-trigger > span\[aria-hidden\]\s*\{[^}]*font-size: 1\.25rem;[^}]*line-height: 1;/s);
  });

  it("flows open dock controls in one fixed-size header group", () => {
    expect(dockStyles).toMatch(/\.workspace-dock__header\s*\{[^}]*padding: 0\.25rem 0\.75rem 0\.25rem 0\.65rem;/s);
    expect(dockStyles).toMatch(/\.workspace-dock__actions\s*\{[^}]*flex: none;[^}]*gap: 2px;/s);
    // The dock's own tools share one glass capsule.
    expect(dockStyles).toMatch(/\.workspace-dock__actions::after\s*\{[^}]*z-index: -1;[^}]*backdrop-filter: var\(--glass-filter\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock-toggle svg,\s*\.workspace-header-tools svg,\s*\.workspace-dock__actions svg,\s*\.workspace-dock__add svg\s*\{[^}]*width: 1\.125rem;[^}]*height: 1\.125rem;/s);
    expect(dockStyles).toMatch(/\.workspace-dock__add \.dropdown-trigger:hover,[^}]*\.workspace-dock__actions \.icon-button:hover\s*\{[^}]*background: var\(--hover-fill\);/s);
    expect(dockStyles).toMatch(/\.workspace-body \.session-header,\s*\.workspace-dock__header\s*\{[^}]*height:\s*2\.75rem;[^}]*min-height:\s*2\.75rem;/s);
  });

  it("styles workspace dock empty state as elevated two-line action cards with expanded grid layout", () => {
    expect(dockStyles).not.toContain(".workspace-dock__empty-hero");
    expect(dockStyles).toMatch(/\.workspace-dock__empty-option\s*\{[^}]*border:\s*1px solid var\(--line\);[^}]*background:\s*var\(--surface-raised\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock__empty-option-label\s*\{[^}]*font-size:\s*var\(--font-size-sidebar\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock--expanded\s+\.workspace-dock__empty-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock--expanded\s+\.workspace-dock__empty-list--single[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  });

  it("renders compact single-column diffs in the prototype's red and green", () => {
    expect(styles).toMatch(/\.git-diff-unified:not\(\.git-diff-unified--dual\) col\.diff-gutter-col:nth-of-type\(2\)/);
    expect(styles).toMatch(/--diff-code-insert-background-color:\s*rgba\(36,\s*150,\s*86,\s*0\.1\);/);
    expect(styles).toMatch(/--diff-code-insert-text-color:\s*var\(--text\);/);
    expect(styles).toMatch(/--diff-code-delete-background-color:\s*rgba\(215,\s*58,\s*48,\s*0\.09\);/);
    expect(styles).toMatch(/--diff-code-delete-text-color:\s*var\(--text\);/);
  });

  it("adapts Git review controls to the dock width instead of the window width", () => {
    expect(styles).toMatch(/\.git-changes-panel\s*\{[^}]*container-type: inline-size;[^}]*container-name: git-review;/s);
    expect(styles).toMatch(/@container git-review \(max-width: 30rem\)\s*\{[\s\S]*\.git-changes-toolbar\s*\{[^}]*display: flex;/s);
    expect(styles).toMatch(/\.git-changes-panel \.git-changes-toolbar \.git-scope-tabs,\s*\.git-diff-view-toggle\s*\{[^}]*display:\s*inline-flex;/s);
    expect(styles).toMatch(/\.git-scope-tab\s*\{[^}]*white-space: nowrap;/s);
    expect(styles).toMatch(/\.git-scope-dropdown-label\s*\{[^}]*text-overflow:\s*ellipsis;/s);
    expect(styles).toMatch(/\.git-scope-dropdown-label\s*\{[^}]*max-width:\s*clamp\(/s);
  });

  it("supports collapsible sidebar and top-level navigation controls", () => {
    expect(styles).toMatch(/\.workbench--sidebar-collapsed\s*\{[^}]*grid-template-columns:\s*0rem\s*minmax\(0,\s*1fr\);/s);
    expect(styles).toMatch(/\.workbench--sidebar-collapsed\s*\.sidebar\s*\{[^}]*transform:\s*translateX\(-100%\);[^}]*visibility:\s*hidden;/s);
    expect(styles).toMatch(/\.sidebar-top-bar\s*\{[^}]*height:\s*2\.75rem;/s);
    expect(styles).toMatch(/\.collapsed-navigation-bar\s*\{[^}]*position:\s*absolute;/s);
    expect(styles).toMatch(/\.window-traffic-spacer\s*\{[^}]*width:\s*86px;/s);
    expect(styles).toMatch(/\.nav-icon-btn\s*\{[^}]*-webkit-app-region:\s*no-drag\s*!important;/s);
    expect(styles).toMatch(/\.workbench--sidebar-collapsed\s*\.workspace-header::before\s*\{[^}]*-webkit-app-region:\s*no-drag\s*!important;/s);
    expect(dockStyles).toMatch(/\.workspace-body--session-centered\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
    expect(styles).toMatch(/\.workspace-header--empty\s*\{[^}]*position:\s*absolute;[^}]*-webkit-app-region:\s*drag;/s);
    expect(styles).toMatch(/\.settings-page-header\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(dockStyles).toMatch(/\.workbench--sidebar-collapsed\s+\.workspace-dock--expanded\s+\.workspace-dock__header,\s*\.workbench--sidebar-collapsed\s+\.workspace-body--expanded\s+\.workspace-dock__header\s*\{[^}]*padding-left:\s*calc\(86px\s*\+\s*8rem\);/s);
  });

  it("keeps the workspace dock header draggable while keeping tabs clickable", () => {
    expect(dockStyles).toMatch(/\.workspace-dock__header\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(dockStyles).toMatch(/\.workspace-dock__header button,/s);
    expect(dockStyles).toMatch(/\.workspace-dock__header \[role="tab"\]/s);
  });

  it("keeps the startup gate draggable while keeping its button clickable", () => {
    expect(styles).toMatch(/\.runtime-gate\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(styles).toMatch(/\.runtime-gate button,/s);
  });
  it("places the sidebar scrollbar against the divider and hides it when idle", () => {
    expect(styles).toMatch(/\.sidebar nav\s*\{[^}]*margin-right:\s*-0\.875rem;[^}]*padding-right:\s*0\.875rem;[^}]*transition:\s*--scrollbar-thumb 180ms ease;/s);
    expect(styles).toMatch(/\.sidebar nav:not\(\.is-scrolling\)\s*\{[^}]*--scrollbar-thumb:\s*transparent;/s);
    expect(styles).toMatch(/\.sidebar nav:not\(\.is-scrolling\)::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*transparent;/s);
  });

  it("styles the sidebar resize handle and disables workbench transitions while dragging", () => {
    expect(styles).toMatch(/\.workbench--sidebar-resizing,\s*\.workbench--sidebar-resizing \.sidebar\s*\{[^}]*transition:\s*none;/s);
    expect(styles).toMatch(/\.sidebar-resize-handle\s*\{[^}]*cursor:\s*col-resize;[^}]*-webkit-app-region:\s*no-drag\s*!important;/s);
  });

  it("keeps the commit-or-push control's original glyph and bordered split button", () => {
    // A line that stops at a hollow ring, drawn with a gap so it reads the same on any background.
    expect(styles).toMatch(/\.git-workflow-commit-glyph::before\s*\{[^}]*background:\s*linear-gradient\(90deg, currentColor 3px, transparent 3px 10px, currentColor 10px\);/s);
    expect(styles).toMatch(/\.git-workflow-pill-group\s*\{[^}]*border:\s*1px solid var\(--primary-action-border\);[^}]*border-radius:\s*7px;/s);
    expect(styles).toMatch(/\.git-workflow-branch-dropdown\s*\{[^}]*border-left:\s*1px solid var\(--primary-action-border\);/s);
  });

  it("lays settings out as a glass sidebar beside a centred content column", () => {
    // Nothing behind the settings sidebar is opaque, so the window's native glass shows through its tint.
    expect(styles).toMatch(/\.workspace:has\(\.settings-page-wrapper\)\s*\{[^}]*background:\s*transparent;/s);
    expect(styles).toMatch(/\.settings-page-wrapper\s*\{[^}]*grid-template-columns:\s*var\(--sidebar-width\) minmax\(0, 1fr\);[^}]*background:\s*transparent;/s);
    expect(styles).toMatch(/\.settings-sidebar\s*\{[^}]*background:\s*var\(--sidebar\);/s);
    expect(styles).toMatch(/\.settings-main\s*\{[^}]*background:\s*var\(--surface\);/s);
    // The window controls sit in the sidebar's top row; the title is centred over the main area.
    expect(styles).toMatch(/\.settings-sidebar-top\s*\{[^}]*padding-left:\s*86px;[^}]*-webkit-app-region:\s*drag;/s);
    expect(styles).toMatch(/\.workbench\.workbench--settings \.settings-page-header \{ padding: 0 16px; \}/);
    expect(styles).toMatch(/\.settings-content-col\s*\{[^}]*--settings-content-width:\s*688px;[^}]*padding:\s*3\.75rem max\(36px, calc\(\(100% - var\(--settings-content-width\)\) \/ 2\)\) 3\.5rem;/s);
  });

  it("lets the window glass show through the sidebar at the prototype's tint", () => {
    expect(styles).toMatch(/^\s*--sidebar:\s*rgba\(238, 240, 245, 0\.58\);/m);
    expect(styles.match(/--sidebar:\s*rgba\(26, 28, 34, 0\.68\);/g)).toHaveLength(2);
  });

  it("makes 降低透明度 do everything the system's Reduce Transparency does", () => {
    expect(styles).toMatch(/:root:root\[data-glass="reduced"\]\s*\{[^}]*--glass-filter:\s*none;[^}]*--sidebar:\s*var\(--sidebar-solid\);/s);
    expect(styles).toMatch(/@media \(prefers-reduced-transparency: reduce\)\s*\{\s*\/\*[^*]*\*\/\s*:root:root\s*\{[^}]*--sidebar:\s*var\(--sidebar-solid\);/s);
    // Every surface a component turns solid for the system setting is turned solid for the in-app one too.
    // (.sidebar needs no rule of its own: its fill is the --sidebar token.)
    const blocks = [...styles.matchAll(/@media \(prefers-reduced-transparency: reduce\)\s*\{((?:[^{}]*\{[^{}]*\})+)\s*\}/g)].map((match) => match[1]!.replace(/\/\*[\s\S]*?\*\//g, ""));
    const selectors = blocks.flatMap((block) => [...block.matchAll(/([^{}]+)\{/g)].flatMap((match) => match[1]!.split(",").map((part) => part.trim())))
      .filter((selector) => !selector.startsWith(":root") && selector !== ".sidebar");
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(styles, selector).toMatch(new RegExp(`:root\\[data-glass="reduced"\\] ${escaped}\\s*\\{[^}]*backdrop-filter:\\s*none;`));
    }
  });

  it("ships the CSS unminified so the glass blur survives the build", () => {
    // Lightning CSS keeps only the later of `backdrop-filter` and `-webkit-backdrop-filter`, and Electron's
    // Chromium ignores the prefixed one: minified, those surfaces lost their blur in the packaged app.
    const viteConfig = readFileSync(path.resolve(process.cwd(), "vite.config.ts"), "utf8");
    expect(viteConfig).toMatch(/cssMinify:\s*false,/);
  });

  it("maintains typography consistency between session and workspace", () => {
    expect(styles).toMatch(/--font-code:[^;]*"PingFang SC"[^;]*monospace;/);
    expect(styles).toMatch(/--diff-font-family:\s*var\(--font-code\);/);
    expect(styles).toMatch(/code,\s*kbd,\s*samp,\s*pre\s*\{[^}]*font-family:\s*var\(--font-code\);/s);
    expect(styles).toMatch(/\.workspace-text-preview,\s*\.workspace-code-preview pre\s*\{[^}]*font-family:\s*var\(--font-code\);/s);
    expect(dockStyles).toMatch(/\.workspace-dock\s*\{[^}]*font-family:\s*var\(--font-ui\);/s);
    expect(styles).toMatch(/\.git-file-button code\s*\{[^}]*font-family:\s*var\(--font-ui\);/s);
    expect(styles).toMatch(/\.git-file-diff-scroll \.diff-gutter\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/s);
    expect(styles).toMatch(/\.git-file-diff-scroll \.diff-code\s*\{[^}]*tab-size:\s*2;/s);
    expect(styles).toMatch(/\.git-review-stat\s*\{[^}]*font-size:\s*var\(--font-size-sidebar\);[^}]*font-variant-numeric:\s*tabular-nums;/s);
  });

  it("aligns sidebar project and session name typography with prose font while preserving sizes and weights", () => {
    expect(styles).toMatch(/--font-prose:\s*-apple-system,\s*BlinkMacSystemFont,\s*"Segoe UI",\s*"PingFang SC",\s*"Microsoft YaHei"/);
    expect(styles).toMatch(/\.workspace-name\s*\{[^}]*font-family:\s*var\(--font-prose\);[^}]*font-size:\s*var\(--font-size-body\);[^}]*font-weight:\s*500;/s);
    expect(styles).toMatch(/\.session-title\s*\{[^}]*font-family:\s*var\(--font-prose\);[^}]*font-size:\s*var\(--font-size-body\);[^}]*font-weight:\s*400;/s);
    expect(styles).toMatch(/\.sidebar-hover-card__title\s*\{[^}]*font-family:\s*var\(--font-prose\);/s);
  });

  it("anchors streaming scroll to avoid viewport jumps", () => {
    expect(styles).toMatch(/\.feed\s*\{[^}]*overflow-anchor:\s*auto;[^}]*scrollbar-gutter:\s*stable;/s);
    expect(styles).toMatch(/\.feed-item--assistant\s*\{[^}]*overflow-anchor:\s*none;/s);
  });

  it("frames run_shell command input with a minimalist border while keeping output open and scrollbar flush", () => {
    expect(styles).toMatch(/\.markdown-body pre\s*\{[^}]*background:\s*var\(--surface-muted\);/s);
    expect(styles).toMatch(/\.shell-result\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;/s);
    expect(styles).toMatch(/\.shell-command-zone\s*\{[^}]*padding:\s*0;[^}]*overflow:\s*hidden;[^}]*border:\s*0\.5px solid var\(--line\);[^}]*border-radius:\s*12px;[^}]*background:\s*var\(--surface-muted\);/s);
    expect(styles).toMatch(/\.shell-command\s*\{[^}]*padding:\s*0\.5rem 2\.25rem 0\.5rem 0\.65rem;/s);
  });

  it("centers git review toolbar icon buttons and keeps file row open icons permanently visible", () => {
    expect(styles).toMatch(/\.git-more-dropdown \.dropdown-trigger\s*\{[^}]*width:\s*1\.75rem;[^}]*height:\s*1\.75rem;[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
    expect(styles).toMatch(/\.git-more-dropdown \.dropdown-trigger:hover:not\(:disabled\)[^}]*background:\s*var\(--surface-hover\);/s);
    expect(styles).toMatch(/\.git-changes-toolbar-right \.git-icon-button\s*\{[^}]*width:\s*1\.75rem;[^}]*height:\s*1\.75rem;[^}]*gap:\s*0;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
    expect(styles).toMatch(/\.git-changes-toolbar-right \.git-icon-button \.btn-label\s*\{[^}]*display:\s*contents;/s);
    expect(styles).toMatch(/\.btn-label:has\(>\s*\.sr-only:only-child\)\s*\{[^}]*display:\s*contents;/s);
    expect(styles).toMatch(/\.git-review-file-header \.git-icon-button\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s);
  });

  it("isolates single diff scrolling and provides group scrolling for multi-file patches", () => {
    expect(styles).toMatch(/\.diff-viewer-group\s*\{[^}]*--diff-single-max-height:\s*16rem;[^}]*max-height:\s*calc\(var\(--diff-single-max-height\)\s*\*\s*1\.5\);[^}]*overflow-y:\s*auto;/s);
    expect(styles).toMatch(/\.diff-file-card\s*\{[^}]*overflow:\s*hidden;[^}]*flex-shrink:\s*0;[^}]*max-height:\s*var\(--diff-single-max-height,\s*16rem\);/s);
    expect(styles).toMatch(/\.diff-file-body\s*\{[^}]*max-height:\s*calc\(var\(--diff-single-max-height,\s*16rem\)\s*-\s*2\.1rem\);[^}]*overflow:\s*auto;/s);
    expect(styles).toMatch(/\.diff-file-card\.diff-view\s*\{[^}]*max-height:\s*var\(--diff-single-max-height,\s*16rem\);[^}]*overflow:\s*hidden;/s);
    expect(styles).toMatch(/\.diff-file-header\s*\{[^}]*border-bottom:\s*1px solid var\(--line\);/s);
    expect(styles).toMatch(/\.diff-file-card pre\.diff-file-body,\s*\.diff-file-body\s*\{[^}]*padding:\s*0 0 0\.35rem 0;/s);
    expect(styles).toMatch(/\.diff-file-card pre\.diff-file-body code,\s*\.diff-file-body code\s*\{[^}]*display:\s*block;[^}]*width:\s*max-content;[^}]*min-width:\s*100%;/s);
    expect(styles).toMatch(/\.diff-row\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*100%;/s);
  });

  it("applies low-saturation links and distinct inline code pill background in markdown", () => {
    expect(styles).toMatch(/--link-color:\s*#2b5da7;/);
    expect(styles).toMatch(/--code-inline-bg:\s*#eef0f2;/);
    expect(styles).not.toMatch(/--code-inline-border/);
    expect(styles).toMatch(/\.markdown-body code\s*\{[^}]*background:\s*var\(--code-inline-bg/s);
    expect(styles).not.toMatch(/\.markdown-body code\s*\{[^}]*border:/s);
    expect(styles).toMatch(/\.markdown-file-link\s*\{[^}]*color:\s*var\(--link-color/s);
    expect(styles).not.toMatch(/\.markdown-file-link\s*\{[^}]*color:\s*#1d4ed8;/s);
    expect(styles).toMatch(/\.markdown-file-link\s*\{[^}]*vertical-align:\s*-0\.15em;/s);
    expect(styles).toMatch(/\.markdown-body a\s*\{[^}]*text-decoration:\s*none;/s);
    expect(styles).toMatch(/\.markdown-body a:hover[^{]*\{[^}]*text-decoration:\s*underline;/s);
    expect(styles).toMatch(/\.markdown-body a\.markdown-file-link[^{]*\{[^}]*text-decoration:\s*none !important;/s);
    expect(styles).not.toMatch(/\.input-reference--kind-history\s*\{[^}]*--inline-ref-color:\s*#1d4ed8;/s);
    expect(styles).toMatch(/\.input-reference--kind-history\s*\{[^}]*--inline-ref-color:\s*var\(--link-color/s);
    expect(styles).toMatch(/\.input-reference__icon--history\s*\{[^}]*color:\s*var\(--link-color/s);
  });

  it("scales code block fonts appropriately to match body text proportions", () => {
    expect(styles).toMatch(/--font-size-code:\s*12\.5px;/);
    expect(styles).toMatch(/\.code-block-card pre\s*\{[^}]*font:\s*var\(--font-size-code/s);
    expect(styles).toMatch(/\.shiki-code-body\s*\{[^}]*font:\s*var\(--font-size-code/s);
    expect(styles).toMatch(/\.code-block-card pre \.line\s*\{[^}]*display:\s*inline;/s);
    expect(styles).toMatch(/\.shiki-code-body pre \.line\s*\{[^}]*display:\s*inline;/s);
  });

  it("locks root viewport to prevent unexpected window scroll", () => {
    expect(styles).toMatch(/html,\s*body,\s*#root\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none;/s);
    expect(styles).toMatch(/body\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none;/s);
    expect(styles).toMatch(/\.workbench\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none;/s);
    expect(styles).toMatch(/\.workspace\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none;/s);
    expect(dockStyles).toMatch(/\.workspace-dock\s*\{[^}]*overflow:\s*hidden;[^}]*overflow:\s*clip;/s);
    expect(styles).toMatch(/\.workspace-explorer\s*\{[^}]*overflow:\s*hidden;[^}]*overflow:\s*clip;/s);
  });

  it("keeps toast notifications interactive and non-draggable over window header drag regions", () => {
    expect(styles).toMatch(/\.app-toast\s*\{[^}]*-webkit-app-region:\s*no-drag\s*!important;/s);
    expect(styles).toMatch(/\.app-toast-close\s*\{[^}]*-webkit-app-region:\s*no-drag\s*!important;/s);
  });

  it("positions toast notifications below the 2.75rem title bar and keeps success toast text on neutral foreground", () => {
    expect(styles).toMatch(/\.app-toast-container\s*\{[^}]*top:\s*3\.5rem;/s);
    expect(styles).toMatch(/\.app-toast\s*\{[^}]*color:\s*var\(--text\);/s);
    expect(styles).not.toMatch(/\.app-toast--success\s*\{[^}]*color:\s*var\(--accent-text\)/s);
    expect(styles).toMatch(/\.app-toast--success\s+\.app-toast-icon\s*\{[^}]*color:\s*var\(--status-success\);/s);
  });

  it("isolates Mermaid nodes from markdown prose styles and preserves natural fixed dimensions", () => {
    expect(styles).toMatch(/\.mermaid-svg-wrapper foreignObject p,\s*\.mermaid-modal-svg-wrapper foreignObject p\s*\{[^}]*margin:\s*0\s*!important;[^}]*line-height:\s*1\.5\s*!important;/s);
    expect(styles).toMatch(/\.mermaid-svg-wrapper svg\s*\{[^}]*max-width:\s*none;/s);
    expect(styles).not.toMatch(/\.mermaid-svg-wrapper svg\s*\{[^}]*max-width:\s*100%\s*!important;/s);
  });

  it("hides code block and diff viewer scrollbar thumbs at rest and smoothly transitions them on hover", () => {
    expect(styles).toMatch(
      /@property\s+--scrollbar-thumb\s*\{[^}]*syntax:\s*"<color>";[^}]*inherits:\s*true;/s,
    );
    expect(styles).toMatch(
      /\.code-block-content,\s*\.diff-viewer-group,\s*\.diff-file-body\s*\{[^}]*--scrollbar-thumb:\s*transparent;[^}]*transition:\s*--scrollbar-thumb 180ms ease;/s,
    );
    expect(styles).toMatch(
      /\.code-block-card:hover \.code-block-content,\s*\.code-block-content:hover,\s*\.diff-viewer-group:hover,\s*\.diff-file-card:hover \.diff-file-body,\s*\.diff-file-body:hover\s*\{[^}]*--scrollbar-thumb:\s*rgba\(106,\s*111,\s*103,\s*0\.38\);/s,
    );
    expect(styles).toMatch(
      /\.code-block-content::-webkit-scrollbar-thumb,\s*\.diff-viewer-group::-webkit-scrollbar-thumb,\s*\.diff-file-body::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--scrollbar-thumb\);/s,
    );
    expect(styles).toMatch(
      /\.code-block-card:hover \.code-block-content::-webkit-scrollbar-thumb:hover,\s*\.code-block-content::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*rgba\(106,\s*111,\s*103,\s*0\.65\);/s,
    );
    expect(styles).toMatch(
      /\.code-block-card:hover \.code-block-content::-webkit-scrollbar-thumb:active,\s*\.code-block-content::-webkit-scrollbar-thumb:active\s*\{[^}]*background:\s*rgba\(106,\s*111,\s*103,\s*0\.85\);/s,
    );
    expect(styles).toMatch(
      /\.approval-command::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*var\(--scrollbar-thumb-hover\);/s,
    );
    expect(styles).toMatch(
      /\.environment-popover__body::-webkit-scrollbar-thumb:hover\s*\{[^}]*background:\s*var\(--scrollbar-thumb-hover\);/s,
    );
  });

  it("provides an opaque light surface backing for image previews so transparent PNGs remain legible", () => {
    expect(styles).toMatch(
      /\.artifact-image-preview img\s*\{[^}]*background:\s*var\(--surface-raised\);/s,
    );
    expect(styles).toMatch(
      /\.tool-image-thumbnail-btn img\s*\{[^}]*background:\s*var\(--surface-raised\);/s,
    );
    expect(styles).toMatch(
      /\.artifact-image-button img,\s*\.artifact-preview-image\s*\{[^}]*background:\s*var\(--surface-raised\);/s,
    );
  });
});

describe("clarification option alignment", () => {
  it("keeps the recommended tag compact and aligns the option indicator with the label first line", () => {
    expect(styles).toMatch(
      /\.clarification-option-indicator\s*\{[^}]*height:\s*calc\(12\.5px \* 1\.35\);/s,
    );
    expect(styles).toMatch(
      /\.clarification-recommended-tag\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;[^}]*line-height:\s*1\.25;/s,
    );
  });

  it("scrolls inside .clarification-options and prevents options from shrinking and overlapping vertically", () => {
    expect(styles).toMatch(
      /\.clarification-options\s*\{[^}]*max-height:\s*min\(42vh,\s*22rem\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*container-type:\s*scroll-state;/s,
    );
    expect(styles).toMatch(
      /\.clarification-option\s*\{[^}]*flex:\s*0\s+0\s+auto;/s,
    );
    expect(styles).toMatch(
      /\.clarification-custom-input-wrap\s*\{[^}]*flex:\s*0\s+0\s+auto;/s,
    );
  });
});

describe("approval composer layout", () => {
  it("prevents flex children inside .approval-body from shrinking and clipping vertically", () => {
    expect(styles).toMatch(
      /\.approval-body\s*\{[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
    );
    expect(styles).toMatch(
      /\.approval-body\s*>\s*\*\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*min-width:\s*0;/s,
    );
    expect(styles).toMatch(
      /\.approval-detail-row\s*\{[^}]*grid-template-columns:\s*5\.5rem minmax\(0,\s*1fr\);/s,
    );
  });
});

describe("windows platform styles", () => {
  it("provides Windows font fallbacks and opaque, traffic-light-free overrides under data-platform=windows", () => {
    expect(styles).toMatch(/--font-ui:[^;]*"Segoe UI Variable Text"[^;]*"Microsoft YaHei UI"[^;]*sans-serif;/);
    expect(styles).toMatch(/--font-code:[^;]*"Cascadia Mono"[^;]*"Microsoft YaHei UI"[^;]*monospace;/);
    expect(styles).toMatch(/:root\[data-platform="windows"\]\s*\{[^}]*--sidebar:\s*#eef0f4;/s);
    expect(styles).toMatch(/:root\[data-platform="windows"\],\s*:root\[data-platform="windows"\] body,\s*:root\[data-platform="windows"\] #root\s*\{[^}]*background:\s*var\(--surface\)\s*!important;/s);
    expect(styles).toMatch(/:root\[data-platform="windows"\] \.sidebar\s*\{[^}]*background:\s*var\(--sidebar\);[^}]*backdrop-filter:\s*none;/s);
    expect(styles).toMatch(/:root\[data-platform="windows"\] \.sidebar-top-bar \.window-traffic-spacer\s*\{[^}]*width:\s*0\.5rem;/s);
    expect(dockStyles).toMatch(/:root\[data-platform="windows"\] \.workspace-dock__header\s*\{[^}]*-webkit-app-region:\s*no-drag;/s);
  });

  it("unifies customizable select triggers and popups across macOS and Windows with platform-appropriate backdrop translucency", () => {
    const controlsStyles = readFileSync(
      path.resolve(process.cwd(), "desktop/renderer/src/styles/controls.css"),
      "utf8",
    );
    const overlaysStyles = readFileSync(
      path.resolve(process.cwd(), "desktop/renderer/src/styles/overlays.css"),
      "utf8",
    );
    expect(controlsStyles).toMatch(/^\s*select,\s*\nselect::picker\(select\)\s*\{[^}]*appearance:\s*base-select;/m);
    expect(controlsStyles).toMatch(/^\s*select::picker-icon\s*\{[^}]*display:\s*none;/m);
    expect(controlsStyles).not.toContain(':root[data-platform="windows"]');
    expect(styles).not.toMatch(/(?:^|[\s>+~])select(?=\s|,|\{|::|:|\[)[^{};]*\{[^}]*appearance:\s*none;/);
    expect(styles).not.toMatch(/\.(?:shell-environment-select|chat-search-scope)[^{};]*\{[^}]*appearance:\s*none;/);
    // The picker is the same thick glass as every other menu.
    expect(overlaysStyles).toMatch(/^\s*select::picker\(select\)\s*\{[^}]*border-radius:\s*var\(--radius-menu\);[^}]*background:\s*var\(--glass-bg-thick\);[^}]*backdrop-filter:\s*var\(--glass-filter\);[^}]*box-shadow:\s*inset 0 0\.5px 0 var\(--glass-highlight\), var\(--glass-shadow\);/ms);
    expect(overlaysStyles).toMatch(/\.dropdown-menu\s*\{[^}]*background:\s*var\(--glass-bg-thick\);[^}]*backdrop-filter:\s*var\(--glass-filter\);/s);
    expect(overlaysStyles).toMatch(/:root\[data-platform="windows"\] select::picker\(select\)\s*\{[^}]*background:\s*rgb\(var\(--paper-rgb\)\s*\/\s*0\.94\);[^}]*backdrop-filter:\s*blur\(24px\)\s*saturate\(180%\);/s);
    expect(overlaysStyles).toMatch(/^\s*select option::checkmark\s*\{[^}]*background-color:\s*var\(--accent\);/m);
    expect(styles).toMatch(/\.composer-context-mode select,\s*\.composer-context-branch select\s*\{[^}]*width:\s*auto;/s);
    expect(styles).toMatch(/\.automation-form select\s*\{[^}]*background-image:\s*url\(/s);
    expect(styles).toMatch(/\.git-local-branch-control select,\s*\.git-advanced-controls select\s*\{[^}]*background-image:\s*url\(/s);
    expect(styles).toMatch(/\.mcp-create-body select\s*\{[^}]*background-image:\s*url\(/s);
    expect(styles).toMatch(/\.workspace-tree-root-header\s*\{[^}]*border-bottom:\s*1px solid var\(--line\);/s);
    expect(styles).toMatch(/\.workspace-tree-root-control select\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/s);
    expect(styles).toMatch(/\.workspace-tree-root-control:has\(select:open\)\s*\{[^}]*background:\s*var\(--surface-selected\);/s);
  });

  it("prevents workspace file tree horizontal scrollbar oscillation and vertical clipping", () => {
    expect(styles).toMatch(/\.workspace-tree-scroll\s*\{[^}]*padding:\s*0 0\.4rem;/s);
    expect(styles).toMatch(/\.workspace-tree-list\s*\{[^}]*overflow-x:\s*hidden !important;[^}]*overscroll-behavior:\s*contain;/s);
    expect(styles).toMatch(/\.workspace-tree-list \[role="treeitem"\]\s*\{[^}]*min-width:\s*0 !important;[^}]*max-width:\s*100%;/s);
  });

  it("defines unified global tab tokens, zero-jitter diff sign gutter, and clean selected tree rows", () => {
    expect(styles).toContain("--tab-chrome-active-bg:");
    expect(styles).toContain("--tab-seg-track:");
    expect(styles).toContain("--tab-seg-active-bg:");
    expect(styles).toContain("--tab-tree-selected-bg:");
    expect(styles).toMatch(/\.workspace-preview-pane\s*\{[^}]*scrollbar-gutter:\s*stable;/s);
    // 符号槽固定 22px（6px 间距 + 16px 符号），与 Shiki 行号列右侧的 22px 一致
    expect(styles).toMatch(/\.preview-line-sign\s*\{[^}]*width:\s*22px;[^}]*padding-left:\s*6px;/s);
    expect(styles).not.toMatch(/\.workspace-tree-row\.is-selected::before/);
    expect(dockStyles).not.toMatch(/\.workspace-dock__tab:has\(\[aria-selected="true"\]\)::after/);
    expect(styles).toMatch(/\.session-menu-popover,\s*\.task-context-menu,\s*\.dropdown-menu\s*\{[^}]*-webkit-app-region:\s*no-drag !important;/s);
    expect(styles).toMatch(/\.workspace-explorer--side\.workspace-explorer--unified \.workspace-tree-pane\s*\{[^}]*position:\s*absolute;[^}]*right:\s*0;[^}]*transform:\s*translateX\(0\);/s);
    expect(styles).toMatch(/\.workspace-explorer--side\.workspace-explorer--unified\.workspace-explorer--tree-collapsed \.workspace-tree-pane\s*\{[^}]*transform:\s*translateX\(100%\);/s);
    expect(styles).toMatch(/\.workspace-file-crumb\s*\{[^}]*justify-content:\s*flex-start;/s);
    expect(styles).toMatch(/\.workspace-tree-flat-item\s*\{[^}]*justify-content:\s*flex-start;/s);
  });
});

describe("Liquid Glass materials", () => {
  it("offers ChatGPT's accent colours and keeps blue as the attribute-free default", () => {
    for (const accent of ["purple", "pink", "orange", "lime", "green", "sky", "slate"]) {
      expect(styles).toMatch(new RegExp(`:root\\[data-accent="${accent}"\\]\\s*\\{[^}]*--accent-light:[^}]*--accent-dark:`, "s"));
      expect(styles).toMatch(new RegExp(`--swatch-${accent}:\\s*#[0-9a-f]{6};`));
    }
    expect(styles).not.toContain('[data-accent="blue"]');
    expect(styles).toMatch(/--accent-light:\s*#3a83f7;/);
    expect(styles).toMatch(/--accent:\s*var\(--accent-light\);/);
    // White text on accent fills, except lime, which is too light for it.
    expect(styles).toMatch(/--accent-on:\s*#ffffff;/);
    expect(styles).toMatch(/:root\[data-accent="lime"\]\s*\{[^}]*--accent-on:\s*#0d0d0d;/s);
  });

  it("turns every glass surface solid for 降低透明度 and the system setting", () => {
    expect(styles).toMatch(/:root\[data-glass="reduced"\]\s*\{[^}]*--glass-filter:\s*none;[^}]*--glass-bg:\s*var\(--surface-raised\);[^}]*--glass-bg-thick:\s*var\(--surface-raised\);/s);
    expect(styles).toMatch(/@media \(prefers-reduced-transparency: reduce\)\s*\{[^@]*--glass-filter:\s*none;/s);
    expect(styles).toMatch(/\.composer\s*\{[^}]*background:\s*var\(--glass-bg\);[^}]*isolation:\s*isolate;/s);
    // The blur lives on a layer behind each container, so fixed overlays inside still cover the window.
    for (const container of ["composer", "approval-composer", "clarification-composer", "queued-messages", "modal-dialog"]) {
      expect(styles).toMatch(new RegExp(`\\.${container}::after\\s*\\{[^}]*z-index:\\s*-1;[^}]*backdrop-filter:\\s*var\\(--glass-filter\\);`, "s"));
      expect(styles).not.toMatch(new RegExp(`\\.${container}\\s*\\{[^}]*backdrop-filter`, "s"));
    }
  });

  it("keeps accent text on the new-session button while hovered and pressed", () => {
    expect(styles).toMatch(/\.primary-action-btn:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--primary-action-text\);/s);
    expect(styles).toMatch(/\.primary-action-btn:active:not\(:disabled\)\s*\{[^}]*color:\s*var\(--primary-action-text\);/s);
  });

  it("draws secondary and dialog cancel buttons as grey-filled push buttons", () => {
    for (const selector of ["\\.btn--secondary", "\\.modal-footer \\.btn--ghost"]) {
      expect(styles).toMatch(new RegExp(`${selector}\\s*\\{[^}]*background:\\s*var\\(--control-fill\\);`, "s"));
      expect(styles).toMatch(new RegExp(`${selector}:hover:not\\(:disabled\\)\\s*\\{[^}]*background:\\s*var\\(--control-fill-hover\\);`, "s"));
      expect(styles).toMatch(new RegExp(`${selector}:active:not\\(:disabled\\)\\s*\\{[^}]*background:\\s*var\\(--control-fill-press\\);`, "s"));
    }
  });

  it("tints both session and personal user bubbles with the soft accent tokens", () => {
    expect(styles).toMatch(/--user-bubble-bg:\s*color-mix\(in srgb, var\(--accent\) 12%, var\(--surface-raised\)\);/);
    expect(styles).toMatch(/--user-bubble-bg:\s*color-mix\(in srgb, var\(--accent\) 18%, var\(--surface-raised\)\);/);
    expect(styles).toMatch(/--user-bubble-border:\s*rgb\(var\(--accent-rgb\) \/ 0\.18\);/);
    expect(styles).toMatch(/--user-bubble-border:\s*rgb\(var\(--accent-rgb\) \/ 0\.28\);/);
    expect(styles).toMatch(/\.user-message-bubble\s*\{[^}]*color:\s*var\(--text\);[^}]*background:\s*var\(--user-bubble-bg\);[^}]*box-shadow:\s*0 0 0 0\.5px var\(--user-bubble-border\);/s);
    expect(styles).toMatch(/\.personal-bubble--user\s*\{[^}]*background:\s*var\(--user-bubble-bg\);[^}]*color:\s*var\(--text\);[^}]*box-shadow:\s*0 0 0 0\.5px var\(--user-bubble-border\);/s);
    expect(styles).toMatch(/\.user-message-fade-mask\s*\{[^}]*var\(--user-bubble-bg\) 100%\);/s);
    expect(styles).toMatch(/\.user-message-bubble:has\(\.user-message-editor\)\s*\{[^}]*background:\s*var\(--surface-raised\);/s);
  });

  it("never shrinks a control while it is pressed", () => {
    const pressedRules = Array.from(styles.matchAll(/([^{}]*:active[^{}]*)\{([^{}]*)\}/g));
    const shrinking = pressedRules
      .filter(([, , body]) => Array.from((body ?? "").matchAll(/scale\(\s*([0-9.]+)/g)).some((match) => Number(match[1]) < 1))
      .map(([, selector]) => selector?.trim());
    expect(shrinking).toEqual([]);
  });
});
