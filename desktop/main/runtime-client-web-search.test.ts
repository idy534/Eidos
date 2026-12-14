import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RuntimeClient, RuntimeRequestError } from "./runtime-client.js";
import { isWebSearchReadRequest, isWebSearchSaveRequest, isWebSearchResponse } from "../shared/web-search.js";
import { webSearchOfficialUrl } from "./web-search-links.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
void test("web search fixtures match the generated Python DTOs", async () => {
  const fixture = JSON.parse(await readFile(path.join(root, "protocol/fixtures/web-search-v1.json"), "utf8"));
  for (const [name, validate] of [["ReadRequests", isWebSearchReadRequest], ["Requests", isWebSearchSaveRequest], ["Responses", isWebSearchResponse]] as const) {
    for (const value of fixture[`valid${name}`]) assert.equal(validate(value), true);
    for (const value of fixture[`invalid${name}`]) assert.equal(validate(value), false);
  }
});
void test("official pages are a fixed allowlist", () => {
  for (const provider of ["deepseek", "langsearch", "doubao"] as const) {
    for (const target of ["keys", "docs", "pricing"] as const) assert.match(webSearchOfficialUrl({ provider, target }), /^https:\/\//);
  }
  assert.equal(webSearchOfficialUrl({ provider: "deepseek", target: "keys" }), "https://platform.deepseek.com/api_keys");
  assert.throws(() => webSearchOfficialUrl({ provider: "deepseek", target: "keys", url: "https://evil.invalid" }));
  assert.throws(() => webSearchOfficialUrl({ provider: "duckduckgo", target: "keys" }));
});
for (const provider of ["langsearch", "doubao"] as const) {
void test(`${provider} settings return local keys, remain revision guarded and persist across Runtime restart`, { timeout: 30000 }, async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "eidos-web-search-"));
  const options = { pythonExecutable: path.join(root, ".venv/bin/python"), runtimeRoot: path.join(root, "runtime"), dataDirectory: path.join(temporary, "data"),
    environment: { EIDOS_PROJECTLESS_ROOT: path.join(temporary, "workspaces") } };
  let client = new RuntimeClient(options);
  try {
    await client.initialize();
    assert.equal((await client.readWebSearch()).config.defaultProvider ?? null, null);
    assert.deepEqual(await client.readWebAccess(), { revision: 0, automatic: true });
    assert.deepEqual(await client.saveWebAccess({ expectedRevision: 0, automatic: false }), { revision: 1, automatic: false });
    await assert.rejects(client.saveWebAccess({ expectedRevision: 0, automatic: true }),
      (error: unknown) => error instanceof RuntimeRequestError && error.businessCode === "WEB_SEARCH_CONFIG_CONFLICT");
    const request = { expectedRevision: 0, config: { defaultProvider: provider },
      credentialChanges: [{ provider, action: "set" as const, value: "sample-search-secret" }] };
    // JSON Schema cannot express every Python semantic validator. Exercise the
    // actual Runtime rejection, then prove it neither saved nor advanced CAS.
    await assert.rejects(client.saveWebSearch({ ...request,
      credentialChanges: [{ provider, action: "set", value: "Bearer sample-search-secret" }],
    }), (error: unknown) => error instanceof RuntimeRequestError
      && error.rpcCode === -32602 && error.businessCode === "INVALID_PARAMS");
    assert.equal((await client.readWebSearch()).revision, 0);
    const saved = await client.saveWebSearch(request);
    assert.equal(saved.revision, 1); assert.equal(saved.credentials[provider], "stored");
    assert.equal(saved.credentialValues?.[provider], "sample-search-secret");
    await assert.rejects(client.saveWebSearch(request), (error: unknown) => error instanceof RuntimeRequestError && error.businessCode === "WEB_SEARCH_CONFIG_CONFLICT");
    await client.shutdown(); assert.equal(await client.waitForExit(), 0);
    client = new RuntimeClient(options); await client.initialize();
    assert.deepEqual(await client.readWebAccess(), { revision: 1, automatic: false });
    await client.saveWebAccess({ expectedRevision: 1, automatic: true });
    const restored = await client.readWebSearch();
    assert.equal(restored.config.defaultProvider, provider); assert.equal(restored.credentials[provider], "stored");
    assert.equal(restored.credentialValues?.[provider], "sample-search-secret");
    const cleared = await client.saveWebSearch({ expectedRevision: 1, config: restored.config, credentialChanges: [{ provider, action: "clear" }] });
    assert.equal(cleared.credentialValues?.[provider], "");
    assert.equal(cleared.config.defaultProvider ?? null, null); assert.equal(cleared.credentials[provider], "missing");
    await client.shutdown(); assert.equal(await client.waitForExit(), 0);
  } finally {
    client.terminate(); await client.waitForExit().catch(() => undefined); await rm(temporary, { recursive: true, force: true });
  }
});
}
