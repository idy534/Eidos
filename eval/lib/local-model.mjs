import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// A bounded loopback test fixture. The production Runtime owns all client
// behavior, including parsing the provider response and dispatching tools.
export async function withLocalModel(script, exercise, { rateLimited = false, disconnectAfterMs = 0, disconnectCount = Infinity,
  finalText = "Script finished.", approveMockActions = false } = {}) {
  const modelId = "eval-local-script";
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw new Error("request too large");
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks));
      if (!request.headers.authorization) {
        response.writeHead(401).end();
        return;
      }
      const advertised = new Set((payload.tools ?? []).map(tool => tool.function?.name));
      if (advertised.size && disconnectAfterMs > 0 && disconnectCount > 0) {
        disconnectCount -= 1;
        await delay(disconnectAfterMs);
        response.destroy();
        return;
      }
      if (rateLimited && advertised.size) {
        response.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
        response.end('{"error":{"code":"rate_limit_exceeded","message":"local fixture rate limit"}}');
        return;
      }
      const results = new Set((payload.messages ?? []).filter(message => message.role === "tool").map(message => message.tool_call_id));
      const approval = approveMockActions && advertised.size === 1 && advertised.has("submit_approval_assessment");
      const next = approval ? { id: "fixture-review", name: "submit_approval_assessment", args: {
        outcome: "allow", risk: "low", rationale: "The task authorizes this action on the isolated mock service.",
      } } : advertised.size ? script.find(action => !results.has(action.id)) : null;
      if (next && !advertised.has(next.name)) throw new Error("fixture tool was not advertised");
      const toolCalls = next ? [{ id: next.id, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] : undefined;
      const result = next ? { role: "assistant", content: null, tool_calls: toolCalls } : { role: "assistant", content: finalText };
      const finish = next ? "tool_calls" : "stop";
      const base = { id: "chatcmpl-eval-fixture", model: modelId, created: Math.floor(Date.now() / 1000) };
      if (payload.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        const chunk = (delta, reason) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
        const delta = next ? { role: "assistant", tool_calls: toolCalls.map(call => ({ index: 0, ...call })) } : result;
        response.end(chunk(delta, null) + chunk({}, finish) + "data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: result, finish_reason: finish }] }));
      }
    } catch {
      if (!response.headersSent) response.writeHead(400, { "Content-Type": "application/json" });
      response.end('{"error":{"message":"invalid local fixture request"}}');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    return await exercise({
      product: "eidos",
      model: { provider: "custom", modelId, custom: { providerId: "EvalLocal", providerName: "Local fixture",
        name: "Scripted local fixture", baseUrl, wireApi: "chat_completions", contextWindowTokens: 65536, maxOutputTokens: 1024,
        outputTokenField: "max_tokens", supportsToolCall: true, supportsImages: false, reasoningControl: "unsupported" } },
      approvalMode: approveMockActions ? "auto_review" : "manual", approvalResponsePolicy: "reject_escalations", shellEnvironmentPolicy: "core",
    });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
