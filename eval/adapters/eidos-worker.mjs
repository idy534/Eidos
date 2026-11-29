import { attempt } from "./eidos.mjs";
import { Evidence, redactor } from "../lib/evidence.mjs";

const abort = new AbortController();
process.on("disconnect", () => abort.abort());
process.on("message", message => {
  if (message === "cancel") abort.abort();
});
process.once("message", async options => {
  const redact = await redactor(options.apiKey);
  const evidence = new Evidence(options.evidenceDir, redact);
  let result;
  try {
    result = await attempt({ ...options, evidence, signal: abort.signal });
  } catch (error) {
    result = { failureCode: "runtime_or_collection_error", phases: {}, error: error.message, escalations: [] };
  }
  if (process.connected) process.send(JSON.parse(redact.json({ ...result, incomplete: [...evidence.incomplete] })), () => process.disconnect());
});
