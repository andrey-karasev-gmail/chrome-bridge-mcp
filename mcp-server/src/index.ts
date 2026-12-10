#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connectSession, getCurrentTab, getSession, listSessions, sendToExtension, stopAllSessions, wsPort } from "./sessions.js";

import { configureVault } from "./vault.js";
import { configureLogin } from "./login.js";

const login = configureLogin(configureVault());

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

// Package version, shown on the start screen and reported as the MCP
// server version so it is always clear which build is running.
const PACKAGE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
})();

const sessionInput = { session_id: z.string().describe("Session ID returned by browser_list_sessions or browser_connect") };
const tabIdInput = z.number().int().describe("Tab ID within the session");
const pageInput = { ...sessionInput, tab_id: tabIdInput.optional() };

function textResult(result: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "chrome-bridge",
    version: PACKAGE_VERSION,
  });

// Client names are descriptive metadata supplied by the peer, not an identity:
// two independent MCP clients can report the same name. Bind sessions to this
// server instance, which is created once for each stdio or HTTP MCP session.
const clientId = randomUUID();
const sessionFor = (sessionId: string) => getSession(sessionId, clientId);
const page = async (sessionId: string, tabId: number | undefined, method: string, params: Record<string, unknown>, timeoutMs?: number) => {
  const session = sessionFor(sessionId);
  const target = tabId ?? await getCurrentTab(session);
  if (target === undefined) throw new Error("No current tab. Supply tab_id or activate a tab in this session.");
  return sendToExtension(session, method, { ...params, tabId: target }, timeoutMs);
};

const openTab = async (sessionId: string, url?: string) => {
  const session = sessionFor(sessionId);
  const result = await sendToExtension(session, "newTab", { url }) as { tabId: number };
  session.tabId = result.tabId;
  return result;
};

server.tool(
  "browser_connect",
  "Open a URL in the specified session. Launch a new browser only when the user supplies a URL without a session or a request to reuse an open browser. For an existing-browser request, list sessions and ask the user which session to use if they have not selected one. Pass that session_id to open the URL there.",
  {
    url: z.url(),
    session_id: sessionInput.session_id.optional(),
    browser: z.string().optional().describe("Browser engine (default: chrome)"),
    profile: z.string().optional().describe("Template directory name under CHROME_BRIDGE_PROFILE_ROOT"),
    label: z.string().optional().describe("Display label for this browser instance"),
    headed: z.boolean().optional().describe("Show the browser window (default: CHROME_BRIDGE_HEADED=1, otherwise headless)"),
  },
  async ({ url, session_id, browser = "chrome", profile, label, headed }) => {
    if (session_id === undefined) return textResult(await connectSession(url, browser, profile, clientId, { label, headed }));
    const session = sessionFor(session_id);
    const { tabId } = await openTab(session_id, url);
    const { instance_id, label: sessionLabel, headed: sessionHeaded } = session;
    return textResult({ session_id, instance_id, tab_id: tabId, label: sessionLabel, headed: sessionHeaded });
  }
);

server.tool(
  "browser_end_session",
  "End a server-launched browser session and its browser instance",
  { ...sessionInput, graceful: z.boolean().optional() },
  async ({ session_id, graceful = false }) => {
    await sessionFor(session_id).stop(graceful);
    return textResult({ ok: true });
  }
);

server.tool(
  "browser_list_sessions",
  "List all connected standalone Chrome and Edge sessions and this client's launched sessions, with IDs and each session's first tab's live title and URL. When opening a URL in an existing browser, ask the user which session to use unless they already selected one. Launch a new browser only for a URL supplied without a session or a request to reuse an open browser.",
  {},
  async () => textResult(await listSessions(clientId))
);

server.tool(
  "browser_bring_to_front",
  "Restore and focus a headed browser session's window and activate its current tab",
  sessionInput,
  async ({ session_id }) => {
    const session = sessionFor(session_id);
    if (!session.headed) {
      return textResult({ success: false, message: "Headed mode is required to bring a browser session to the front." });
    }
    return textResult(await page(session_id, undefined, "bringToFront", {}));
  }
);

const activateTab = async (sessionId: string, tabId: number) => {
  const session = sessionFor(sessionId);
  const result = await sendToExtension(session, "switchTab", { tabId });
  session.tabId = tabId;
  return textResult(result);
};

server.tool(
  "browser_activate_tab",
  "Set the current tab within a browser session",
  { ...sessionInput, tab_id: tabIdInput },
  async ({ session_id, tab_id }) => activateTab(session_id, tab_id)
);

server.tool(
  "browser_login",
  "Log in to an authorized configured site using the vault in this browser session",
  { ...sessionInput, site: z.string() },
  async ({ session_id, site }) => {
    const session = sessionFor(session_id);
    const tabId = await getCurrentTab(session);
    if (tabId === undefined) throw new Error("No current tab. Activate a tab in this session.");
    return textResult(await login(site, (method, params, timeout) =>
      page(session_id, tabId, method, params, timeout)));
  }
);

server.tool(
  "browser_navigate",
  "Navigate a session tab to a URL",
  { ...pageInput, url: z.string().describe("The URL to navigate to") },
  async ({ session_id, tab_id, url }) => {
    const result = await page(session_id, tab_id, "navigate", { url });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_read_page",
  "Read the text content and structure of the current page. Returns a simplified DOM representation.",
  {
    ...pageInput,
    maxLength: z.number().optional().describe("Max characters to return (default 50000)"),
  },
  async ({ session_id, tab_id, maxLength }) => {
    const result = await page(session_id, tab_id, "readPage", { maxLength: maxLength || 50000 });
    return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_read_selector",
  "Read the text content of elements matching a CSS selector",
  {
    ...pageInput,
    selector: z.string().describe("CSS selector to query"),
    property: z.string().optional().describe("Property to read (default: textContent). Options: textContent, innerHTML, outerHTML, value"),
  },
  async ({ session_id, tab_id, selector, property }) => {
    const result = await page(session_id, tab_id, "readSelector", { selector, property: property || "textContent" });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_click",
  "Click an element matching a CSS selector",
  {
    ...pageInput,
    selector: z.string().describe("CSS selector of the element to click"),
    index: z.number().optional().describe("If multiple elements match, click the nth one (0-based, default 0)"),
  },
  async ({ session_id, tab_id, selector, index }) => {
    const result = await page(session_id, tab_id, "click", { selector, index: index || 0 });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_type",
  "Type text into an input element matching a CSS selector",
  {
    ...pageInput,
    selector: z.string().describe("CSS selector of the input element"),
    text: z.string().describe("Text to type"),
    clear: z.boolean().optional().describe("Clear the field before typing (default true)"),
  },
  async ({ session_id, tab_id, selector, text, clear }) => {
    const result = await page(session_id, tab_id, "type", { selector, text, clear: clear !== false });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_screenshot",
  "Take a screenshot of the visible area of a session tab",
  {
    ...pageInput,
    savePath: z.string().optional().describe("Optional file path to save the screenshot PNG to disk"),
  },
  async ({ session_id, tab_id, savePath }) => {
    const result = (await page(session_id, tab_id, "screenshot", {})) as { data?: string };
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
  "Execute JavaScript in the context of the session tab's page. Supports `return` and `await`.",
  {
    ...pageInput,
    code: z.string().describe("JavaScript code to execute. Use `return` for a value. `await` is supported."),
    timeoutMs: z.number().optional().describe("Timeout in milliseconds (default 25000). The call always resolves within this window."),
  },
  async ({ session_id, tab_id, code, timeoutMs }) => {
    const ms = timeoutMs ?? 25000;
    const result = await page(session_id, tab_id, "evaluate", { code, timeoutMs: ms }, ms + 5000);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_set_file_input",
  "Set files on a file input element using Chrome DevTools Protocol (bypasses the OS file picker)",
  {
    ...pageInput,
    files: z.array(z.string()).describe("Absolute file paths to set on the input element"),
    selector: z.string().optional().describe("CSS selector for the file input (default: input[type='file'])"),
  },
  async ({ session_id, tab_id, files, selector }) => {
    const result = await page(session_id, tab_id, "setFileInputFiles", { files, selector });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_force_detach_debugger",
  "Force-detach the debugger from a tab in the session",
  { ...pageInput, tabId: tabIdInput.optional() },
  async ({ session_id, tab_id, tabId }) =>
    textResult(await page(session_id, tab_id ?? tabId, "forceDetach", {}))
);

server.tool(
  "browser_list_tabs",
  "List open tabs in the session",
  sessionInput,
  async ({ session_id }) => textResult(await sendToExtension(sessionFor(session_id), "listTabs", {}))
);

server.tool(
  "browser_switch_tab",
  "Switch the current tab within the session",
  { ...sessionInput, tabId: tabIdInput },
  async ({ session_id, tabId }) => activateTab(session_id, tabId)
);

server.tool(
  "browser_new_tab",
  "Open and activate a tab within the session",
  { ...sessionInput, url: z.string().optional() },
  async ({ session_id, url }) => textResult(await openTab(session_id, url))
);

server.tool(
  "browser_close_tab",
  "Close a tab within the session",
  { ...sessionInput, tab_id: tabIdInput },
  async ({ session_id, tab_id }) => {
    const session = sessionFor(session_id);
    const result = await sendToExtension(session, "closeTab", { tabId: tab_id });
    if (session.tabId === tab_id) session.tabId = undefined;
    return textResult(result);
  }
);

server.tool(
  "browser_press_key",
  "Dispatch a keyboard event on the active element or a specific selector",
  {
    ...pageInput,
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
  async ({ session_id, tab_id, key, selector, modifiers }) => {
    const result = await page(session_id, tab_id, "pressKey", { key, selector, modifiers });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

server.tool(
  "browser_wait_for",
  "Wait for an element matching a selector to appear in the DOM",
  {
    ...pageInput,
    selector: z.string().describe("CSS selector to wait for"),
    timeout: z.number().optional().describe("Timeout in milliseconds (default 10000)"),
  },
  async ({ session_id, tab_id, selector, timeout }) => {
    const result = await page(session_id, tab_id, "waitFor", { selector, timeout: timeout || 10000 });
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

// ─── HTTP transport (Streamable HTTP) ───────────────────────

const httpSessions = new Map<string, {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}>();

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
    res.end(JSON.stringify({ error: "Not found. MCP endpoint is /mcp" }));
    return;
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized: missing or invalid Bearer token" }));
    return;
  }

  try {
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string" ? httpSessions.get(sessionId) : undefined;
      if (session) {
        await session.transport.handleRequest(req, res);
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        }));
      }
      return;
    }

    const body = req.method === "POST" ? await readJsonBody(req) : undefined;
    if (!isInitializeRequest(body)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP session is not initialized. The client must send initialize first." },
        id: null,
      }));
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        httpSessions.set(id, { server, transport });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId !== undefined) httpSessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, body);
    } finally {
      if (transport.sessionId === undefined) await server.close();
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
    `[chrome-bridge] v${PACKAGE_VERSION} MCP over Streamable HTTP listening on http://${HTTP_HOST}:${HTTP_PORT}/mcp${HTTP_TOKEN ? " (Bearer auth enabled)" : " (no auth — set CHROME_BRIDGE_TOKEN to require it)"}\n`
  );
}

// ─── Start ───────────────────────────────────────────────────

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void stopAllSessions().then(() => process.exit(0), () => process.exit(1));
  });
}

if (HTTP_PORT !== undefined) {
  await startHttpMode();
} else {
  // stderr only: stdout is the MCP channel in stdio mode.
  process.stderr.write(`[chrome-bridge] v${PACKAGE_VERSION} MCP over stdio (extension ws on ws://127.0.0.1:${wsPort})\n`);
  const transport = new StdioServerTransport();
  process.stdin.once("end", () => {
    void stopAllSessions().then(() => process.exit(0), () => process.exit(1));
  });
  await createMcpServer().connect(transport);
}
