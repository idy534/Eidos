#!/bin/sh
set -eu

requirements_file=$(mktemp)
cache_dir=$(mktemp -d)
runtime_requirements_file=$(CDPATH= cd -- "$(dirname -- "$0")/../resources/runtime-dependencies/python" && pwd -P)/requirements.lock
if [ ! -f "$runtime_requirements_file" ]; then
  echo "missing isolated Runtime dependency lock: $runtime_requirements_file" >&2
  exit 1
fi
trap 'rm -f "$requirements_file"; rm -rf "$cache_dir"' EXIT HUP INT TERM

uv export --locked --no-dev --no-emit-project --format requirements-txt --output-file "$requirements_file" > /dev/null
# TEMPORARY: CVE-2026-137940 (Pillow ImageMath crash, GHSA-rr9w-vmjp-9cg9) has no
# fixed release and Eidos does not use ImageMath. Remove both flags when
# upgrading to Pillow 13.1.0, due 2027-01-02.
uv run --locked pip-audit --cache-dir "$cache_dir" --disable-pip --ignore-vuln CVE-2026-137940 --requirement "$requirements_file"
uv run --locked pip-audit --cache-dir "$cache_dir" --disable-pip --ignore-vuln CVE-2026-137940 --requirement "$runtime_requirements_file"
