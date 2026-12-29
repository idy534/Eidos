import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";


const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJsonPath = path.join(root, "package.json");
const builderConfigPath = path.join(root, "electron-builder.yml");
const packageScriptPath = path.join(root, "scripts", "package-macos.sh");
const runtimeBuilderPath = path.join(root, "scripts", "build-macos-runtime.sh");
const packagedSmokePath = path.join(root, "scripts", "packaged-electron-smoke.mjs");
const runtimeDependencyTestPath = path.join(
  root,
  "scripts",
  "runtime-dependency-packaging.test.mjs",
);
const macSignHookPath = path.join(root, "scripts", "macos-sign.mjs");


async function readPackagingFiles() {
  const [packageJson, builderConfig, packageScript, runtimeBuilder] = await Promise.all([
    readFile(packageJsonPath, "utf8"),
    readFile(builderConfigPath, "utf8"),
    readFile(packageScriptPath, "utf8"),
    readFile(runtimeBuilderPath, "utf8"),
  ]);
  return {
    packageJson: JSON.parse(packageJson),
    builderConfig,
    // A Windows checkout may rewrite the shell script with CRLF.
    packageScript: packageScript.replaceAll("\r\n", "\n"),
    runtimeBuilder,
  };
}


test("packaging commands and pinned electron-builder are declared", async () => {
  const { packageJson } = await readPackagingFiles();
  assert.equal(packageJson.devDependencies["@electron/osx-sign"], "1.3.3");
  assert.equal(packageJson.devDependencies["electron-builder"], "26.15.3");
  assert.equal(packageJson.dependencies["@xterm/xterm"], "6.0.0");
  assert.equal(packageJson.dependencies["@xterm/addon-fit"], "0.11.0");
  assert.equal(packageJson.dependencies["node-pty"], "1.1.0");
  assert.equal(packageJson.scripts.postinstall, "node scripts/prepare-node-pty.mjs");
  assert.equal(packageJson.scripts["package:mac"], "bash scripts/package-macos.sh local");
  assert.equal(
    packageJson.scripts["package:mac:selfsigned"],
    "bash scripts/package-macos.sh selfsigned",
  );
  assert.equal(
    packageJson.scripts["package:mac:release"],
    "bash scripts/package-macos.sh release",
  );
  assert.equal(
    packageJson.scripts["test:electron-packaged"],
    "node scripts/packaged-electron-smoke.mjs",
  );
});


test("packaging pins node-gyp to the locked Runtime Python", async () => {
  const { packageScript } = await readPackagingFiles();
  assert.match(
    packageScript,
    /export npm_config_python=\"\$\{npm_config_python:-\$ROOT_DIR\/\.venv\/bin\/python\}\"/,
  );
  assert.match(packageScript, /node-gyp Python is not executable/);
});


test("installed node-pty keeps its macOS arm64 spawn helper executable", async (context) => {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    context.skip("node-pty packaging is currently macOS arm64 only");
    return;
  }
  const require = createRequire(import.meta.url);
  const packageRoot = path.dirname(require.resolve("node-pty/package.json"));
  await access(
    path.join(packageRoot, "prebuilds", "darwin-arm64", "spawn-helper"),
    fsConstants.X_OK,
  );
});


test("layered test commands keep Fast, Integration, Full, Scale, and Release separate", async () => {
  const { packageJson } = await readPackagingFiles();
  assert.equal(packageJson.scripts["test"], "pnpm test:full");
  assert.equal(packageJson.scripts["test:affected"], "node scripts/test-affected.mjs");
  assert.equal(
    packageJson.scripts["test:runtime:fast"],
    'uv run --locked pytest -m "not integration and not slow and not platform and not large_repository"',
  );
  assert.equal(
    packageJson.scripts["test:runtime:full"],
    'uv run --locked pytest -m "not large_repository"',
  );
  assert.equal(
    packageJson.scripts["test:runtime:scale"],
    'uv run --locked pytest -m "large_repository"',
  );
  assert.equal(
    packageJson.scripts["test:integration"],
    'uv run --locked pytest -m "(integration or slow or platform) and not large_repository"',
  );
  assert.equal(packageJson.scripts["test:release"], "pnpm package:mac:release");
  assert.equal(packageJson.scripts["check:python"], "pnpm check:python:static");
  assert.equal(
    packageJson.scripts["check:python:full"],
    "pnpm check:python:static && pnpm test:runtime:full",
  );
});


test("electron-builder keeps Runtime outside ASAR and targets only arm64 DMG", async () => {
  const { builderConfig } = await readPackagingFiles();
  assert.match(builderConfig, /^appId:\s+com\.idy\.eidos\s*$/m);
  assert.match(builderConfig, /^productName:\s+Eidos\s*$/m);
  assert.match(builderConfig, /^asar:\s+true\s*$/m);
  assert.match(builderConfig, /^asarUnpack:\s*\n\s*- node_modules\/node-pty\/\*\*\/\*\s*$/m);
  assert.match(builderConfig, /^\s*- from: build\/macos-runtime\s*$/m);
  assert.match(builderConfig, /^\s*to: runtime\s*$/m);
  assert.match(builderConfig, /^\s*- from: assets\/branding\/eidos-logo\/tray\s*$/m);
  assert.match(builderConfig, /^\s*to: tray\s*$/m);
  assert.match(builderConfig, /^\s*- "eidos-trayTemplate\*\.png"\s*$/m);
  await access(path.join(root, "assets", "branding", "eidos-logo", "tray", "eidos-trayTemplate.png"));
  await access(path.join(root, "assets", "branding", "eidos-logo", "tray", "eidos-trayTemplate@2x.png"));
  assert.match(builderConfig, /target:\s+dmg/);
  assert.match(builderConfig, /^\s*arch:\s*\n\s*- arm64\s*$/m);
  assert.match(builderConfig, /dist\/main\/\*\*/);
  assert.match(builderConfig, /dist\/shared\/\*\*/);
  assert.match(builderConfig, /dist\/renderer\/\*\*/);
  assert.match(builderConfig, /!dist\/renderer-test\/\*\*/);
  assert.doesNotMatch(builderConfig, /runtime\/eidos_runtime/);
  assert.match(builderConfig, /^mac:[\s\S]*^  sign:\s+scripts\/macos-sign\.mjs\s*$/m);
});


test("in-app updates read the same GitHub feed the build publishes, from a zip", async () => {
  const { packageJson, builderConfig } = await readPackagingFiles();
  const updaterSource = await readFile(path.join(root, "desktop", "main", "app-update.ts"), "utf8");
  const repository = updaterSource.match(/APP_UPDATE_REPOSITORY = \{ owner: "([^"]+)", repo: "([^"]+)" \}/);
  assert.ok(repository, "APP_UPDATE_REPOSITORY must stay a literal owner/repo pair");
  const [, owner, repo] = repository;
  assert.match(builderConfig, new RegExp(`^publish:\\s*\\n\\s+provider: github\\s*\\n\\s+owner: ${owner}\\s*\\n\\s+repo: ${repo}\\s*\\n\\s+releaseType: release\\s*$`, "m"));
  assert.match(builderConfig, /^artifactName:\s+Eidos-\$\{version\}-mac-\$\{arch\}\.\$\{ext\}\s*$/m);
  assert.match(builderConfig, /^\s+- target: zip\s*\n\s+arch:\s*\n\s+- arm64\s*$/m);

  // electron-updater must share builder-util-runtime with the pinned electron-builder.
  assert.equal(packageJson.dependencies["electron-updater"], "6.8.11");
  const require = createRequire(import.meta.url);
  const updaterRuntime = JSON.parse(await readFile(
    require.resolve("builder-util-runtime/package.json", { paths: [path.dirname(require.resolve("electron-updater/package.json"))] }),
    "utf8",
  ));
  const builderRuntime = JSON.parse(await readFile(
    require.resolve("builder-util-runtime/package.json", { paths: [path.dirname(require.resolve("app-builder-lib/package.json", { paths: [path.dirname(require.resolve("electron-builder/package.json"))] }))] }),
    "utf8",
  ));
  assert.equal(updaterRuntime.version, builderRuntime.version);
});


test("only self-signed and Developer ID packages produce update artifacts", async () => {
  const { packageScript } = await readPackagingFiles();
  const localBuild = packageScript.match(/if \[\[ "\$MODE" == "local" \]\]; then[\s\S]*?\nelif /)?.[0] ?? "";
  assert.match(localBuild, /--mac dmg \\\n/);
  assert.match(localBuild, /--config\.mac\.identity=null/);
  const selfSignedBuild = packageScript.match(/elif \[\[ "\$MODE" == "selfsigned" \]\]; then[\s\S]*?\nelse/)?.[0] ?? "";
  assert.match(selfSignedBuild, /CSC_NAME="\$SIGN_IDENTITY"/);
  assert.match(selfSignedBuild, /--mac dmg zip \\\n/);
  assert.match(selfSignedBuild, /--config\.forceCodeSigning=true/);
  // A self-signed build has no trusted timestamp to gain; skip one Apple TSA request per signed file.
  assert.match(selfSignedBuild, /--config\.mac\.timestamp=none/);
  assert.match(packageScript, /verify_designated_requirement "\$APP_PATH"\n\s+verify_update_feed/);
  assert.match(packageScript, /verify_designated_requirement "\$ZIP_CHECK\/Eidos\.app"/);
  assert.match(packageScript, /certificate leaf = H\\"\$SIGN_REQUIREMENT_LEAF\\"/);
});


test("packaging scripts are executable shell entrypoints with a pinned Runtime Python", async () => {
  const { packageScript, runtimeBuilder } = await readPackagingFiles();
  await access(packageScriptPath);
  assert.match(packageScript, /^set -euo pipefail$/m);
  assert.match(packageScript, /Darwin/);
  assert.match(packageScript, /arm64/);
  assert.match(packageScript, /invalid mode|unsupported mode/i);
  assert.match(packageScript, /CSC_LINK|Developer ID/);
  assert.match(runtimeBuilder, /DEFAULT_PYTHON_VERSION="3\.12\.13"/);
});


test("packaging suite includes the isolated runtime dependency contract tests", async () => {
  const { packageJson } = await readPackagingFiles();
  assert.match(
    packageJson.scripts["test:packaging"],
    /scripts\/runtime-dependency-packaging\.test\.mjs/,
  );
  await access(runtimeDependencyTestPath);
  await access(macSignHookPath);
  assert.match(
    packageJson.scripts["test:packaging"],
    /scripts\/macos-sign\.test\.mjs/,
  );
});


test("packaged Runtime smoke allows cold startup and clears its exit timer", async () => {
  const smoke = await readFile(packagedSmokePath, "utf8");
  assert.match(smoke, /const RUNTIME_PROTOCOL_TIMEOUT_MS = 30_000;/);
  assert.match(smoke, /clearTimeout\(exitTimer\)/);
});


test("macOS Hardened Runtime entitlements declare minimal required keys", async () => {
  const { builderConfig } = await readPackagingFiles();
  assert.match(builderConfig, /^mac:[\s\S]*^  entitlements:\s+packaging\/entitlements\.mac\.plist\s*$/m);
  assert.match(builderConfig, /^mac:[\s\S]*^  entitlementsInherit:\s+packaging\/entitlements\.mac\.inherit\.plist\s*$/m);

  const requiredKeys = [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "com.apple.security.cs.disable-library-validation",
  ];
  const forbiddenKeys = [
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.allow-dyld-environment-variables",
  ];

  for (const relativePlist of [
    path.join("packaging", "entitlements.mac.plist"),
    path.join("packaging", "entitlements.mac.inherit.plist"),
  ]) {
    const content = await readFile(path.join(root, relativePlist), "utf8");
    for (const key of requiredKeys) {
      assert.match(
        content,
        new RegExp(`<key>${key.replaceAll(".", "\\.")}</key>\\s*<true/>`),
        `${relativePlist} must enable ${key}`,
      );
    }
    for (const key of forbiddenKeys) {
      assert.doesNotMatch(
        content,
        new RegExp(key.replaceAll(".", "\\.")),
        `${relativePlist} must not enable ${key}`,
      );
    }
  }
});


test("macOS Runtime bundle script requires browser sandbox and plugin resources", async () => {
  const { runtimeBuilder } = await readPackagingFiles();
  for (const required of [
    "eidos_runtime/sandbox/mcp_browser.sbpl",
    "eidos_runtime/sandbox/mcp_browser_extension.sbpl",
    "eidos_runtime/resources/plugins/browser/plugin.json",
    "eidos_runtime/resources/plugins/browser/mcp.json",
    "eidos_runtime/resources/plugins/browser/skills/browser/SKILL.md",
  ]) {
    assert.ok(runtimeBuilder.includes(`"${required}"`), `missing required_resources entry: ${required}`);
  }
});
