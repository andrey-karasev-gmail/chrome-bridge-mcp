#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

const WS_PORT = parseInt(process.env.CHROME_BRIDGE_PORT || "9229", 10);
// When set, the MCP server is served over Streamable HTTP on this port
// instead of stdio (stdio stays the default when it is unset).
const HTTP_PORT = process.env.CHROME_BRIDGE_HTTP_PORT
  ? parseInt(process.env.CHROME_BRIDGE_HTTP_PORT, 10)
  : undefined;
// Interface the HTTP server binds to (default: loopback only).
const HTTP_HOST = process.env.CHROME_BRIDGE_HTTP_HOST || "127.0.0.1";
// When set, the HTTP endpoint requires `Authorization: Bearer <token>`.
// Unset = no auth (local use). The token is compared in constant time.
const HTTP_TOKEN = process.env.CHROME_BRIDGE_TOKEN || undefined;

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

// ─── WebSocket Bridge ────────────────────────────────────────

let chromeSocket: WebSocket | null = null;
const pendingRequests = new Map<number, PendingRequest>();
let requestId = 0;

const wss = new WebSocketServer({ port: WS_PORT });

wss.on("connection", (ws: WebSocket) => {
  process.stderr.write("[chrome-bridge] Extension connected\n");
  chromeSocket = ws;

  ws.on("message", (data: Buffer) => {
    try {
      const msg = JSON.parse(data.toString()) as {
        id?: number;
        type?: string;
        error?: string;
        result?: unknown;
      };

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (typeof msg.id !== "number") {
        return;
      }

      const pending = pendingRequests.get(msg.id);
      if (pending) {
        pendingRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error));
        } else {
          pending.resolve(msg.result);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[chrome-bridge] Parse error: ${message}\n`);
    }
  });

  ws.on("close", () => {
    process.stderr.write("[chrome-bridge] Extension disconnected\n");
    chromeSocket = null;
    for (const [, pending] of pendingRequests) {
      pending.reject(new Error("Extension disconnected"));
    }
    pendingRequests.clear();
  });
});

function sendToExtension(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!chromeSocket || chromeSocket.readyState !== 1) {
      reject(new Error("Chrome extension not connected. Make sure the extension is installed and active."));
      return;
    }

    const id = ++requestId;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pendingRequests.set(id, {
      resolve: (result: unknown) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (err: Error) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    chromeSocket.send(JSON.stringify({ id, method, params }));
  });
}

// ─── MCP Server ──────────────────────────────────────────────

// Every tool handler talks to the extension through the module-level
// WebSocket bridge above, so a fresh McpServer per HTTP request is cheap
// and keeps stdio mode (one server, one transport) unchanged.
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "chrome-bridge",
    version: "1.0.0",
  });

server.tool(
  "browser_navigate",
  "Navigate the active tab to a URL",
  { url: z.string().describe("The URL to navigate to") },
  async ({ url }) => {
    const result = await sendToExtension("navigate", { url });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_read_page",
  "Read the text content and structure of the current page. Returns a simplified DOM representation.",
  {
    maxLength: z.number().optional().describe("Max characters to return (default 50000)"),
  },
  async ({ maxLength }) => {
    const result = await sendToExtension("readPage", { maxLength: maxLength || 50000 });
    return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_read_selector",
  "Read the text content of elements matching a CSS selector",
  {
    selector: z.string().describe("CSS selector to query"),
    property: z.string().optional().describe("Property to read (default: textContent). Options: textContent, innerHTML, outerHTML, value"),
  },
  async ({ selector, property }) => {
    const result = await sendToExtension("readSelector", { selector, property: property || "textContent" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_click",
  "Click an element matching a CSS selector",
  {
    selector: z.string().describe("CSS selector of the element to click"),
    index: z.number().optional().describe("If multiple elements match, click the nth one (0-based, default 0)"),
  },
  async ({ selector, index }) => {
    const result = await sendToExtension("click", { selector, index: index || 0 });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_type",
  "Type text into an input element matching a CSS selector",
  {
    selector: z.string().describe("CSS selector of the input element"),
    text: z.string().describe("Text to type"),
    clear: z.boolean().optional().describe("Clear the field before typing (default true)"),
  },
  async ({ selector, text, clear }) => {
    const result = await sendToExtension("type", { selector, text, clear: clear !== false });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_screenshot",
  "Take a screenshot of the visible area of the active tab",
  {
    savePath: z.string().optional().describe("Optional file path to save the screenshot PNG to disk"),
  },
  async ({ savePath }) => {
    const result = (await sendToExtension("screenshot", {})) as { data?: string };
    if (!result.data) {
      throw new Error("Screenshot response missing image data");
    }

    if (savePath) {
      writeFileSync(savePath, Buffer.from(result.data, "base64"));
      return {
        content: [
          { type: "text", text: `Screenshot saved to ${savePath}` },
          { type: "image", data: result.data, mimeType: "image/png" },
        ],
      };
    }
    return { content: [{ type: "image", data: result.data, mimeType: "image/png" }] };
  }
);

server.tool(
  "browser_evaluate",
  "Execute JavaScript in the context of the active tab's page. Supports `return` and `await`.",
  {
    code: z.string().describe("JavaScript code to execute. Use `return` for a value. `await` is supported."),
    timeoutMs: z.number().optional().describe("Timeout in milliseconds (default 25000). The call always resolves within this window."),
  },
  async ({ code, timeoutMs }) => {
    const ms = timeoutMs ?? 25000;
    const result = await sendToExtension("evaluate", { code, timeoutMs: ms }, ms + 5000);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_set_file_input",
  "Set files on a file input element using Chrome DevTools Protocol (bypasses the OS file picker)",
  {
    files: z.array(z.string()).describe("Absolute file paths to set on the input element"),
    selector: z.string().optional().describe("CSS selector for the file input (default: input[type='file'])"),
  },
  async ({ files, selector }) => {
    const result = await sendToExtension("setFileInputFiles", { files, selector });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_force_detach_debugger",
  "Force-detach any Chrome DevTools Protocol debugger session from the active tab. Use this to recover from a stuck debugger.",
  {
    tabId: z.number().optional().describe("Tab ID to detach from (default: active tab)"),
  },
  async ({ tabId }) => {
    const result = await sendToExtension("forceDetach", { tabId });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_list_tabs",
  "List all open browser tabs",
  {},
  async () => {
    const result = await sendToExtension("listTabs", {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  }
);

server.tool(
  "browser_switch_tab",
  "Switch to a specific browser tab by its ID",
  {
    tabId: z.number().describe("The tab ID to switch to (from browser_list_tabs)"),
  },
  async ({ tabId }) => {
    const result = await sendToExtension("switchTab", { tabId });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_new_tab",
  "Open a new browser tab with an optional URL",
  {
    url: z.string().optional().describe("The URL to open (default: new tab page)"),
  },
  async ({ url }) => {
    const result = await sendToExtension("newTab", { url });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_close_tab",
  "Close a browser tab by its ID (default: the active tab)",
  {
    tabId: z.number().optional().describe("The tab ID to close (from browser_list_tabs); default: active tab"),
  },
  async ({ tabId }) => {
    const result = await sendToExtension("closeTab", { tabId });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_press_key",
  "Dispatch a keyboard event on the active element or a specific selector",
  {
    key: z.string().describe("Key to press (e.g., 'Enter', 'Tab', 'Escape', 'a')"),
    selector: z.string().optional().describe("CSS selector to target (default: document.activeElement)"),
    modifiers: z
      .object({
        ctrl: z.boolean().optional(),
        shift: z.boolean().optional(),
        alt: z.boolean().optional(),
        meta: z.boolean().optional(),
      })
      .optional()
      .describe("Modifier keys to hold"),
  },
  async ({ key, selector, modifiers }) => {
    const result = await sendToExtension("pressKey", { key, selector, modifiers });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_wait_for",
  "Wait for an element matching a selector to appear in the DOM",
  {
    selector: z.string().describe("CSS selector to wait for"),
    timeout: z.number().optional().describe("Timeout in milliseconds (default 10000)"),
  },
  async ({ selector, timeout }) => {
    const result = await sendToExtension("waitFor", { selector, timeout: timeout || 10000 });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

// ─── System Utility ──────────────────────────────────────────

server.tool(
  "system_sleep",
  "Pause execution for the specified number of milliseconds",
  { ms: z.number().describe("Milliseconds to sleep") },
  async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { content: [{ type: "text", text: JSON.stringify({ slept: ms }) }] };
  }
);

  return server;
}

// ─── HTTP transport (Streamable HTTP, stateless) ─────────────

function isAuthorized(req: IncomingMessage): boolean {
  if (!HTTP_TOKEN) return true;
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length);
  // Constant-time comparison so the token cannot be probed byte by byte.
  if (provided.length !== HTTP_TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ HTTP_TOKEN.charCodeAt(i);
  }
  return diff === 0;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. MCP endpoint is POST /mcp" }));
    return;
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized: missing or invalid Bearer token" }));
    return;
  }

  // Stateless mode: a fresh transport (and server) per request, no sessions.
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);

  try {
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      await transport.handleRequest(req, res, body);
    } else {
      // GET (standalone SSE stream) and DELETE go through without a body.
      await transport.handleRequest(req, res);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: `Parse error: ${message}` },
          id: null,
        })
      );
    }
  }
}

async function startHttpMode(): Promise<void> {
  const httpServer = createServer((req, res) => {
    void handleHttpRequest(req, res);
  });
  await new Promise<void>((resolve) => {
    httpServer.listen(HTTP_PORT, HTTP_HOST, () => resolve());
  });
  process.stderr.write(
    `[chrome-bridge] MCP over Streamable HTTP listening on http://${HTTP_HOST}:${HTTP_PORT}/mcp${HTTP_TOKEN ? " (Bearer auth enabled)" : " (no auth — set CHROME_BRIDGE_TOKEN to require it)"}\n`
  );
}

// ─── Start ───────────────────────────────────────────────────

process.stderr.write(`[chrome-bridge] WebSocket server listening on ws://localhost:${WS_PORT}\n`);

if (HTTP_PORT !== undefined) {
  await startHttpMode();
} else {
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
}
