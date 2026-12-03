#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASE_DIR="$ROOT_DIR/release"
PACKAGE_TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/eidos-package.XXXXXX")"
DMG_MOUNT="$PACKAGE_TEMP_ROOT/dmg-mount"
MOUNTED=0

log() {
  printf '[package:mac] %s\n' "$*"
}

fail() {
  printf '[package:mac] ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ "$MOUNTED" == "1" ]]; then
    hdiutil detach "$DMG_MOUNT" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$PACKAGE_TEMP_ROOT"
}
trap cleanup EXIT

MODE="${1:-}"
case "$MODE" in
  local|selfsigned|release)
    ;;
  *)
    fail "invalid mode '$MODE'; expected local, selfsigned or release"
    ;;
esac

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  fail "macOS arm64 is required; packaging supports Darwin arm64 only"
fi

for command_name in node pnpm uv hdiutil ditto sips iconutil; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    fail "$command_name is required on the build machine"
  fi
done

if [[ "$MODE" == "release" ]]; then
  if [[ -z "${CSC_LINK:-}" ]] && [[ -z "${CSC_NAME:-}" ]]; then
    if ! command -v security >/dev/null 2>&1 \
      || ! security find-identity -v -p codesigning 2>/dev/null | grep -q "Developer ID Application"; then
      fail "release signing credentials are missing; set CSC_LINK (and CSC_KEY_PASSWORD), set CSC_NAME, or install a Developer ID Application certificate"
    fi
  fi

  if [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
    :
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    :
  elif [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
    :
  else
    fail "release notarization credentials are missing; set APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER (or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID)"
  fi

  if [[ "${EIDOS_PACKAGE_SKIP_TESTS:-0}" == "1" ]]; then
    fail "EIDOS_PACKAGE_SKIP_TESTS=1 is not allowed for release packaging"
  fi
fi

if [[ "$MODE" == "selfsigned" ]]; then
  # In-app updates only install a bundle signed by the same certificate as the
  # running App, so every published build must use one pinned identity.
  SIGN_IDENTITY="${EIDOS_MAC_SIGN_IDENTITY:-}"
  if [[ ! "$SIGN_IDENTITY" =~ ^[0-9A-Fa-f]{40}$ ]]; then
    fail "EIDOS_MAC_SIGN_IDENTITY must be the 40-character SHA-1 of the Eidos release code-signing certificate"
  fi
  SIGN_IDENTITY="$(printf '%s' "$SIGN_IDENTITY" | tr '[:lower:]' '[:upper:]')"
  if ! security find-identity -v -p codesigning 2>/dev/null | grep -q "$SIGN_IDENTITY"; then
    fail "code-signing identity $SIGN_IDENTITY is not a valid identity in the keychain; import it and set its trust to Always Trust for Code Signing"
  fi
  SIGN_REQUIREMENT_LEAF="$(printf '%s' "$SIGN_IDENTITY" | tr '[:upper:]' '[:lower:]')"
fi

VERSION="$(node -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync("package.json", "utf8")).version);')"
if [[ -z "$VERSION" ]]; then
  fail "package.json version is empty"
fi

log "mode=$MODE version=$VERSION architecture=arm64"
log "installing locked JavaScript and Python dependencies"
pnpm install --frozen-lockfile
uv sync --locked

# electron-builder rebuilds node-pty with node-gyp. Keep that rebuild on the
# same locked Python used by the source Runtime, even when the repo path has
# spaces.
export npm_config_python="${npm_config_python:-$ROOT_DIR/.venv/bin/python}"
if [[ ! -x "$npm_config_python" ]]; then
  fail "node-gyp Python is not executable: $npm_config_python"
fi

PACKAGE_SKIP_TESTS="${EIDOS_PACKAGE_SKIP_TESTS:-0}"
if [[ "$PACKAGE_SKIP_TESTS" == "1" ]]; then
  log "WARNING: package validation skipped because EIDOS_PACKAGE_SKIP_TESTS=1"
else
  log "running packaging configuration and project validation"
  pnpm test:packaging
  pnpm lint:python
  pnpm deps:python
  pnpm test:full
  pnpm test:seatbelt-native
  pnpm test:electron-smoke
fi

RUNTIME_BUNDLE_ROOT="$ROOT_DIR/build/macos-runtime"
log "building the self-contained Runtime bundle"
pnpm build:runtime:mac
if [[ "$PACKAGE_SKIP_TESTS" != "1" ]]; then
  log "testing the self-contained Runtime bundle"
  pnpm test:runtime:bundled
  pnpm test:runtime:bundled-seatbelt
fi

APP_BUILD_READY=0
if [[ "$PACKAGE_SKIP_TESTS" == "1" ]] \
  && [[ -f "$ROOT_DIR/dist/main/main.js" ]] \
  && [[ -f "$ROOT_DIR/dist/main/preload.cjs" ]] \
  && [[ -f "$ROOT_DIR/dist/renderer/index.html" ]] \
  && [[ -f "$ROOT_DIR/dist/shared/index.js" ]]; then
  APP_BUILD_READY=1
  log "reusing the Electron application assets produced by prior validation"
fi
if [[ "$APP_BUILD_READY" != "1" ]]; then
  log "building Electron application assets"
  pnpm build
fi

log "generating the native app icon from the repository Eidos logo"
bash "$ROOT_DIR/scripts/build-macos-icon.sh"

log "removing previous packaging artifacts from $RELEASE_DIR"
rm -rf -- "$RELEASE_DIR"
mkdir -p "$RELEASE_DIR" "$DMG_MOUNT"

if [[ "$MODE" == "local" ]]; then
  ARTIFACT_NAME="Eidos-${VERSION}-mac-arm64-local.dmg"
  log "building unsigned local DMG with electron-builder 26.15.3"
  CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder \
    --config electron-builder.yml \
    --mac dmg \
    --arm64 \
    --publish never \
    --config.mac.identity=null \
    --config.mac.hardenedRuntime=false \
    --config.mac.notarize=false \
    --config.forceCodeSigning=false \
    --config.artifactName="$ARTIFACT_NAME"
elif [[ "$MODE" == "selfsigned" ]]; then
  ARTIFACT_NAME="Eidos-${VERSION}-mac-arm64.dmg"
  log "building self-signed DMG and update zip with electron-builder 26.15.3"
  CSC_IDENTITY_AUTO_DISCOVERY=false CSC_NAME="$SIGN_IDENTITY" pnpm exec electron-builder \
    --config electron-builder.yml \
    --mac dmg zip \
    --arm64 \
    --publish never \
    --config.mac.hardenedRuntime=false \
    --config.mac.notarize=false \
    --config.mac.timestamp=none \
    --config.forceCodeSigning=true
else
  ARTIFACT_NAME="Eidos-${VERSION}-mac-arm64.dmg"
  log "building signed and notarized release DMG with electron-builder 26.15.3"
  CSC_IDENTITY_AUTO_DISCOVERY=true pnpm exec electron-builder \
    --config electron-builder.yml \
    --mac dmg zip \
    --arm64 \
    --publish never \
    --config.mac.hardenedRuntime=true \
    --config.mac.notarize=true \
    --config.forceCodeSigning=true
fi

DMG_PATH="$RELEASE_DIR/$ARTIFACT_NAME"
if [[ ! -s "$DMG_PATH" ]]; then
  fail "expected DMG was not created: $DMG_PATH"
fi
APP_PATH="$(find "$RELEASE_DIR" -type d -name 'Eidos.app' -print -quit)"
if [[ -z "$APP_PATH" || ! -d "$APP_PATH" ]]; then
  fail "electron-builder did not produce Eidos.app under $RELEASE_DIR"
fi

log "running packaged App and Runtime verification from the builder output"
node "$ROOT_DIR/scripts/packaged-electron-smoke.mjs" "$APP_PATH"

log "mounting the final DMG and testing a copied App outside the repository"
hdiutil attach -nobrowse -readonly -mountpoint "$DMG_MOUNT" "$DMG_PATH" >/dev/null
MOUNTED=1
if [[ ! -d "$DMG_MOUNT/Eidos.app" ]]; then
  fail "DMG does not contain Eidos.app"
fi
if [[ ! -L "$DMG_MOUNT/Applications" ]]; then
  fail "DMG does not contain the Applications symlink"
fi
COPIED_APP="$PACKAGE_TEMP_ROOT/copied/Eidos.app"
mkdir -p "$(dirname -- "$COPIED_APP")"
ditto "$DMG_MOUNT/Eidos.app" "$COPIED_APP"
hdiutil detach "$DMG_MOUNT" >/dev/null
MOUNTED=0
node "$ROOT_DIR/scripts/packaged-electron-smoke.mjs" "$COPIED_APP"

verify_update_feed() {
  local zip_name="Eidos-${VERSION}-mac-arm64.zip"
  local feed="$RELEASE_DIR/latest-mac.yml"
  [[ -s "$RELEASE_DIR/$zip_name" ]] || fail "expected update zip was not created: $RELEASE_DIR/$zip_name"
  [[ -s "$RELEASE_DIR/$zip_name.blockmap" ]] || fail "expected update blockmap was not created: $zip_name.blockmap"
  [[ -s "$feed" ]] || fail "expected update feed was not created: $feed"
  grep -qx "version: $VERSION" "$feed" || fail "latest-mac.yml does not declare version $VERSION"
  grep -q "url: $zip_name\$" "$feed" || fail "latest-mac.yml does not list $zip_name"
  grep -q "url: $ARTIFACT_NAME\$" "$feed" || fail "latest-mac.yml does not list $ARTIFACT_NAME"
  [[ -s "$APP_PATH/Contents/Resources/app-update.yml" ]] || fail "Eidos.app is missing Contents/Resources/app-update.yml"
}

verify_designated_requirement() {
  local app="$1"
  local requirement
  requirement="$(codesign -d -r- "$app" 2>&1)"
  if ! printf '%s\n' "$requirement" | grep -Eq "^designated => identifier \"com\.idy\.eidos\" and certificate leaf = H\"$SIGN_REQUIREMENT_LEAF\"\$"; then
    printf '%s\n' "$requirement" >&2
    fail "$app is not pinned to certificate $SIGN_IDENTITY; in-app updates would reject it"
  fi
}

if [[ "$MODE" == "selfsigned" ]]; then
  log "verifying the self-signed App, its update zip and the update feed"
  codesign --verify --deep --strict --verbose=2 "$APP_PATH"
  verify_designated_requirement "$APP_PATH"
  verify_update_feed
  ZIP_CHECK="$PACKAGE_TEMP_ROOT/zip-check"
  mkdir -p "$ZIP_CHECK"
  ditto -x -k "$RELEASE_DIR/Eidos-${VERSION}-mac-arm64.zip" "$ZIP_CHECK"
  [[ -d "$ZIP_CHECK/Eidos.app" ]] || fail "update zip does not contain Eidos.app at its root"
  codesign --verify --deep --strict "$ZIP_CHECK/Eidos.app"
  verify_designated_requirement "$ZIP_CHECK/Eidos.app"
fi

if [[ "$MODE" == "release" ]]; then
  log "verifying signed release App and stapled artifacts"
  codesign --verify --deep --strict --verbose=2 "$APP_PATH"
  spctl --assess --type execute --verbose=2 "$APP_PATH"
  xcrun stapler validate "$APP_PATH"
  xcrun stapler validate "$DMG_PATH"
  verify_update_feed
fi

APP_ABSOLUTE_PATH="$(cd -- "$(dirname -- "$APP_PATH")" && pwd -P)/$(basename -- "$APP_PATH")"
DMG_ABSOLUTE_PATH="$(cd -- "$(dirname -- "$DMG_PATH")" && pwd -P)/$(basename -- "$DMG_PATH")"
DMG_SIZE="$(stat -f '%z' "$DMG_PATH")"
log "Eidos macOS package complete"
RESOURCE_INDEX="$APP_PATH/Contents/Resources/runtime/resource-index.json"
if [[ -f "$RESOURCE_INDEX" ]]; then
  log "checking that the App's resource Release is published"
  if ! python3 "$ROOT_DIR/scripts/verify-resource-release.py" "$RESOURCE_INDEX"; then
    if [[ "$MODE" == "release" ]]; then
      fail "resource packs referenced by this App are not downloadable; publish the resource Release first"
    fi
    log "WARNING: this App's resource packs are not published yet; do not distribute it until they are"
  fi
fi

log "Mode: $MODE"
log "Architecture: arm64"
log "Version: $VERSION"
log "App: $APP_ABSOLUTE_PATH"
log "DMG: $DMG_ABSOLUTE_PATH"
log "DMG size: $DMG_SIZE bytes"
