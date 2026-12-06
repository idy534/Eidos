import { signAsync as defaultSignAsync } from "@electron/osx-sign";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { refreshManifestHashesSync } from "./generate-runtime-manifest.mjs";


function isOuterApplication(appPath, filePath) {
  return path.resolve(appPath) === path.resolve(filePath);
}


/**
 * Signing rewrites the bundled ripgrep binary, so the hash pinned in its own
 * manifest.json must follow before the Runtime inventory is refreshed.
 */
export function refreshRipgrepManifestSync({ bundleRoot }) {
  const ripgrepRoot = path.join(bundleRoot, "app", "eidos_runtime", "resources", "bin", "ripgrep");
  const manifestPath = path.join(ripgrepRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) return;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  for (const artifact of Object.values(manifest.artifacts ?? {})) {
    const binaryPath = path.join(ripgrepRoot, ...artifact.path.split("/"));
    artifact.sha256 = createHash("sha256").update(fs.readFileSync(binaryPath)).digest("hex");
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}


export function createMacSign({
  signAsync = defaultSignAsync,
  refreshManifest = refreshManifestHashesSync,
  refreshRipgrepManifest = refreshRipgrepManifestSync,
} = {}) {
  return async function macSign(options, packager) {
    const originalOptionsForFile = options?.optionsForFile;
    let manifestRefreshed = false;
    const wrappedOptions = {
      ...options,
      optionsForFile(filePath) {
        if (!manifestRefreshed && isOuterApplication(options.app, filePath)) {
          const bundleRoot = path.join(options.app, "Contents", "Resources", "runtime");
          refreshRipgrepManifest({ bundleRoot });
          refreshManifest({ bundleRoot });
          manifestRefreshed = true;
        }
        if (typeof originalOptionsForFile === "function") {
          return originalOptionsForFile(filePath);
        }
        return undefined;
      },
    };
    return signAsync(wrappedOptions, packager);
  };
}


export default createMacSign();
