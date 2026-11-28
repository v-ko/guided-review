"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { McpHttpServer } = require("../out/src/mcp.js");

function request(
  port,
  { method = "POST", path = "/mcp", headers = {}, body } = {},
) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined && {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: text
              ? (() => {
                  try {
                    return JSON.parse(text);
                  } catch {
                    return undefined;
                  }
                })()
              : undefined,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test("Streamable HTTP MCP lifecycle, tool calls, errors and cancellation", async (t) => {
  let trusted = true;
  let cancelCount = 0;
  let releaseWait;
  let waitStarted;

  const server = new McpHttpServer({
    port: 0,
    version: "0.8.0",
    instructions: "Read SKILL.md first.",
    isTrusted: () => trusted,
    tools: [
      {
        name: "guidedReview_echo",
        description: "Echo input",
        inputSchema: {
          type: "object",
          properties: { msg: { type: "string" } },
        },
        async invoke(input) {
          return { echoed: input };
        },
      },
      {
        name: "guidedReview_fail",
        description: "Always fails",
        inputSchema: { type: "object", properties: {} },
        async invoke() {
          throw new Error("boom");
        },
      },
      {
        name: "guidedReview_wait",
        description: "Blocks until cancelled",
        inputSchema: { type: "object", properties: {} },
        invoke(_input, token) {
          return new Promise((resolve) => {
            waitStarted?.();
            const sub = token.onCancellationRequested(() => {
              cancelCount++;
              sub.dispose();
              resolve({ cancelled: true });
            });
            releaseWait = () => {
              sub.dispose();
              resolve({ cancelled: false });
            };
          });
        },
      },
    ],
  });
  const port = await server.start();
  t.after(() => server.close());

  // 1. Handshake and initialized notification.
  const init = await request(port, {
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-03-26");
  assert.equal(init.json.result.serverInfo.name, "guided-review");
  assert.equal(init.json.result.instructions, "Read SKILL.md first.");

  const initialized = await request(port, {
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(initialized.status, 202);

  // 2. Tool discovery and successful/failing/unknown tool calls.
  const list = await request(port, {
    body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
  });
  assert.deepEqual(
    list.json.result.tools.map((tool) => tool.name),
    ["guidedReview_echo", "guidedReview_fail", "guidedReview_wait"],
  );

  const ok = await request(port, {
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "guidedReview_echo", arguments: { msg: "hi" } },
    },
  });
  assert.equal(ok.json.result.isError, undefined);
  assert.deepEqual(JSON.parse(ok.json.result.content[0].text), {
    echoed: { msg: "hi" },
  });

  const failed = await request(port, {
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "guidedReview_fail", arguments: {} },
    },
  });
  assert.equal(failed.json.result.isError, true);
  assert.equal(failed.json.result.content[0].text, "boom");

  const unknown = await request(port, {
    body: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "guidedReview_missing", arguments: {} },
    },
  });
  assert.equal(unknown.json.error.code, -32602);

  // 3. MCP notifications/cancelled cancels an in-flight wait.
  let started = new Promise((r) => {
    waitStarted = r;
  });
  const waitCall = request(port, {
    body: {
      jsonrpc: "2.0",
      id: "wait-1",
      method: "tools/call",
      params: { name: "guidedReview_wait", arguments: {} },
    },
  });
  await started;
  const cancelNotice = await request(port, {
    body: {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "wait-1" },
    },
  });
  assert.equal(cancelNotice.status, 202);
  const waited = await waitCall;
  assert.equal(cancelCount, 1);
  assert.deepEqual(JSON.parse(waited.json.result.content[0].text), {
    cancelled: true,
  });

  // 4. Aborting the HTTP connection mid-wait also triggers cancellation.
  started = new Promise((r) => {
    waitStarted = r;
  });
  const abortReq = http.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/mcp",
    headers: { "Content-Type": "application/json" },
  });
  abortReq.on("error", () => {});
  abortReq.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "wait-2",
      method: "tools/call",
      params: { name: "guidedReview_wait", arguments: {} },
    }),
  );
  await started;
  abortReq.destroy();
  const deadline = Date.now() + 2000;
  while (cancelCount < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(cancelCount, 2);
  releaseWait?.();

  // 5. Security guards: browser Origin, non-loopback Host, GET method, untrusted workspace.
  const badOrigin = await request(port, {
    headers: { Origin: "https://evil.example" },
    body: { jsonrpc: "2.0", id: 6, method: "ping" },
  });
  assert.equal(badOrigin.status, 403);

  const badHost = await request(port, {
    headers: { Host: "evil.example:47831" },
    body: { jsonrpc: "2.0", id: 7, method: "ping" },
  });
  assert.equal(badHost.status, 403);

  const getRes = await request(port, { method: "GET" });
  assert.equal(getRes.status, 405);

  trusted = false;
  const untrusted = await request(port, {
    body: {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "guidedReview_echo", arguments: {} },
    },
  });
  assert.equal(untrusted.json.result.isError, true);
  assert.match(untrusted.json.result.content[0].text, /trusted workspace/i);
});
