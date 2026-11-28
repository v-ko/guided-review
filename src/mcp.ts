import * as http from "node:http";
import type { AddressInfo } from "node:net";

const SUPPORTED_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export interface McpCancellationToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolHandler extends McpToolSpec {
  invoke(input: unknown, token: McpCancellationToken): Promise<unknown>;
}

export interface McpServerOptions {
  port: number;
  version: string;
  instructions?: string;
  isTrusted: () => boolean;
  tools: readonly McpToolHandler[];
  log?: (message: string) => void;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function createCancelSource(): {
  token: McpCancellationToken;
  cancel(): void;
} {
  let cancelled = false;
  const listeners = new Set<() => void>();
  return {
    token: {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested(listener: () => void) {
        if (cancelled) {
          listener();
          return { dispose() {} };
        }
        listeners.add(listener);
        return {
          dispose() {
            listeners.delete(listener);
          },
        };
      },
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const listener of [...listeners]) {
        listeners.delete(listener);
        listener();
      }
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(new Error("Request body exceeds limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Minimal localhost-only Streamable HTTP MCP server for Guided Review tools. */
export class McpHttpServer {
  private readonly server: http.Server;
  private readonly toolsByName: Map<string, McpToolHandler>;
  private readonly inFlight = new Map<string | number, () => void>();
  private closed = false;

  constructor(private readonly options: McpServerOptions) {
    this.toolsByName = new Map(options.tools.map((tool) => [tool.name, tool]));
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  /** Starts listening on 127.0.0.1 and returns the bound port. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.server.once("error", onError);
      this.server.listen(this.options.port, "127.0.0.1", () => {
        this.server.off("error", onError);
        const address = this.server.address() as AddressInfo | null;
        if (!address) {
          reject(new Error("MCP server failed to obtain a bound address."));
          return;
        }
        resolve(address.port);
      });
    });
  }

  /** Stops accepting requests and cancels any in-flight tool waits. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    for (const cancel of [...this.inFlight.values()]) cancel();
    this.inFlight.clear();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // Reject browser origins and non-loopback Host headers to prevent CSRF / DNS rebinding.
    if (req.headers.origin !== undefined) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Browser origins are not allowed.");
      return;
    }
    const host = req.headers.host;
    if (host !== undefined && !LOCAL_HOST.test(host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Only loopback Host headers are allowed.");
      return;
    }

    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/mcp" && pathname !== "/mcp/") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found.");
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req);
    } catch (error) {
      sendJson(res, 413, rpcError(null, -32700, (error as Error).message));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, rpcError(null, -32700, "Invalid JSON."));
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, rpcError(null, -32600, "Invalid JSON-RPC request."));
      return;
    }

    const message = parsed as JsonRpcMessage;
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      sendJson(
        res,
        400,
        rpcError(
          typeof message.id === "string" || typeof message.id === "number"
            ? message.id
            : null,
          -32600,
          "Invalid JSON-RPC request.",
        ),
      );
      return;
    }

    // JSON-RPC notifications have no id and receive 202 Accepted.
    if (message.id === undefined) {
      this.handleNotification(message.method, message.params);
      res.writeHead(202);
      res.end();
      return;
    }

    if (
      message.id !== null &&
      typeof message.id !== "string" &&
      typeof message.id !== "number"
    ) {
      sendJson(res, 400, rpcError(null, -32600, "Invalid JSON-RPC id."));
      return;
    }

    const id = message.id;
    const response = await this.handleRequest(
      id,
      message.method,
      message.params,
      res,
    );
    if (!res.writableEnded) sendJson(res, 200, response);
  }

  private handleNotification(method: string, params: unknown): void {
    if (
      method === "notifications/cancelled" &&
      params &&
      typeof params === "object"
    ) {
      const requestId = (params as { requestId?: unknown }).requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        this.inFlight.get(requestId)?.();
      }
    }
  }

  private async handleRequest(
    id: string | number | null,
    method: string,
    params: unknown,
    res: http.ServerResponse,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "initialize": {
        const requested =
          params && typeof params === "object"
            ? (params as { protocolVersion?: unknown }).protocolVersion
            : undefined;
        const protocolVersion =
          typeof requested === "string" &&
          SUPPORTED_VERSIONS.includes(requested)
            ? requested
            : "2025-03-26";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: "guided-review",
              version: this.options.version,
            },
            ...(this.options.instructions && {
              instructions: this.options.instructions,
            }),
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: this.options.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        };
      case "tools/call":
        return this.callTool(id, params, res);
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  private async callTool(
    id: string | number | null,
    params: unknown,
    res: http.ServerResponse,
  ): Promise<Record<string, unknown>> {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return rpcError(id, -32602, "tools/call requires a params object.");
    }
    const { name, arguments: args } = params as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof name !== "string") {
      return rpcError(id, -32602, "tools/call requires a string tool name.");
    }
    const tool = this.toolsByName.get(name);
    if (!tool) {
      return rpcError(id, -32602, `Unknown tool: ${name}`);
    }
    if (!this.options.isTrusted()) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "The suggest view requires a trusted workspace.",
            },
          ],
          isError: true,
        },
      };
    }

    const cancel = createCancelSource();
    const onClose = (): void => {
      if (!res.writableEnded) cancel.cancel();
    };
    res.once("close", onClose);
    if (id !== null) this.inFlight.set(id, cancel.cancel);
    try {
      const value = await tool.invoke(args ?? {}, cancel.token);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(value) }],
        },
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          isError: true,
        },
      };
    } finally {
      res.off("close", onClose);
      if (id !== null) this.inFlight.delete(id);
    }
  }
}
