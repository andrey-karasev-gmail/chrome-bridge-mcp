import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const listen = async server => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};

const close = server => new Promise((resolve, reject) => {
  server.close(error => error ? reject(error) : resolve());
});

const call = (client, name, args = {}) => client.callTool({ name, arguments: args });

const result = response => {
  assert.equal(response.isError, undefined, response.content[0].text);
  return JSON.parse(response.content[0].text);
};

const browser = process.env.CHROME_BRIDGE_TEST_BROWSER ?? "chrome";
const headedFromEnv = process.env.CHROME_BRIDGE_TEST_HEADED === "1";
const headedFromOption = process.env.CHROME_BRIDGE_TEST_HEADED === "option";

const assertUnknownSession = response => {
  assert.equal(response.isError, true);
  assert.deepEqual(response.content, [{ type: "text", text: "Unknown session_id" }]);
};

test("browser session routing across two clients on one MCP server and the configured browser", { timeout: 60000 }, async t => {
  const fixture = await readFile(new URL("./login.html", import.meta.url));
  const form = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fixture);
  });
  const formPort = await listen(form);
  t.after(() => close(form));
  const url = `http://127.0.0.1:${formPort}/login`;

  const mcpReservation = createServer();
  const extensionReservation = createServer();
  const mcpPort = await listen(mcpReservation);
  const extensionPort = await listen(extensionReservation);
  await Promise.all([close(mcpReservation), close(extensionReservation)]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("CHROME_BRIDGE_") && !key.startsWith("BWS_")));
  const bridge = spawn(process.execPath, ["mcp-server/dist/index.js"], {
    env: {
      ...env,
      CHROME_BRIDGE_HTTP_PORT: String(mcpPort),
      ...(headedFromEnv ? { CHROME_BRIDGE_HEADED: "1" } : {}),
      CHROME_BRIDGE_PORT: String(extensionPort),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const bridgeExited = once(bridge, "close");
  // MCP client names are caller supplied and may be identical. Session
  // ownership must come from the transport session, not this metadata.
  const alice = new Client({ name: "sessions-test-client", version: "1.0.0" });
  const bob = new Client({ name: "sessions-test-client", version: "1.0.0" });
  t.after(async () => {
    await Promise.allSettled([alice.close(), bob.close()]);
    bridge.kill("SIGTERM");
    const [code, signal] = await bridgeExited;
    assert.ok(code === 0 || signal === "SIGTERM", `Unexpected MCP server shutdown: code=${code}, signal=${signal}`);
  });

  const endpoint = new URL(`http://127.0.0.1:${mcpPort}/mcp`);
  const stderr = createInterface({ input: bridge.stderr });
  let ready = false;
  for await (const line of stderr) {
    if (line.includes(`MCP over Streamable HTTP listening on ${endpoint.href}`)) {
      ready = true;
      break;
    }
  }
  // Keep draining browser diagnostics after startup.
  bridge.stderr.resume();
  assert.ok(ready, "The MCP HTTP server did not start");
  await alice.connect(new StreamableHTTPClientTransport(endpoint));
  await bob.connect(new StreamableHTTPClientTransport(endpoint));

  await t.test("advertises identity and launch options plus the focus tool", async () => {
    const { tools } = await alice.listTools();
    const connect = tools.find(tool => tool.name === "browser_connect");
    assert.equal(connect.inputSchema.properties.label.type, "string");
    assert.equal(connect.inputSchema.properties.headed.type, "boolean");
    assert.deepEqual(connect.inputSchema.required, ["url"]);
    const focus = tools.find(tool => tool.name === "browser_bring_to_front");
    assert.deepEqual(focus.inputSchema.required, ["session_id"]);
  });

  const label = "finch <&>";
  const aliceSession = result(await call(alice, "browser_connect", {
    url, browser, label, ...(headedFromOption ? { headed: true } : {}),
  }));
  const bobSession = result(await call(bob, "browser_connect", { url, browser, headed: false }));
  assert.equal(aliceSession.label, label);
  assert.equal(bobSession.label, `${browser}-${bobSession.session_id.slice(0, 8)}`);
  assert.equal(aliceSession.headed, headedFromEnv || headedFromOption);
  assert.equal(bobSession.headed, false);
  const alicePage = { session_id: aliceSession.session_id };
  const bobPage = { session_id: bobSession.session_id };
  const selector = "#username";

  await t.test("refuses reads and writes against another client's session", async () => {
    assertUnknownSession(await call(bob, "browser_read_page", alicePage));
    assertUnknownSession(await call(bob, "browser_bring_to_front", alicePage));
    assertUnknownSession(await call(bob, "browser_type", { ...alicePage, selector, text: "foreign write" }));
  });

  await t.test("lists only the calling client's sessions", async () => {
    for (const [client, session] of [[alice, aliceSession], [bob, bobSession]]) {
      const [firstTab] = result(await call(client, "browser_list_tabs", { session_id: session.session_id }));
      const entries = result(await call(client, "browser_list_sessions"));
      const title = session.headed ? entries[0]?.title : "Bridge login fixture";
      assert.deepEqual(entries, [{
        session_id: session.session_id,
        instance_id: session.instance_id,
        browser,
        url: firstTab.url ?? null,
        title,
        first_tab: { tab_id: firstTab.id, title, url: firstTab.url ?? null },
        label: session.label,
        headed: session.headed,
      }]);
    }
  });

  await t.test("focuses the headed session's current tab and rejects headless focus", async () => {
    for (const [client, page, session] of [[alice, alicePage, aliceSession], [bob, bobPage, bobSession]]) {
      const tabs = result(await call(client, "browser_list_tabs", page));
      const workingTab = tabs.find(tab => tab.id === session.tab_id);
      assert.equal(workingTab.url, url);
      assert.equal(workingTab.active, true);
      const identityTabs = tabs.filter(tab => tab.url?.endsWith("/instance.html"));
      if (session.headed) {
        assert.equal(identityTabs.length, 1);
        assert.equal(identityTabs[0].active, false);
        const identityTabId = identityTabs[0].id;
        const title = `Bridge - ${label} - ${session.session_id.slice(0, 8)}`;
        let identityTab = identityTabs[0];
        for (let attempt = 0; identityTab.title !== title && attempt < 50; attempt++) {
          await delay(100);
          const updatedTabs = result(await call(client, "browser_list_tabs", page));
          identityTab = updatedTabs.find(tab => tab.id === identityTabId);
        }
        assert.equal(identityTab.title, title);
        result(await call(client, "browser_switch_tab", { ...page, tabId: identityTabId }));
        assert.deepEqual(result(await call(client, "browser_bring_to_front", page)), {
          success: true, tabId: identityTabs[0].id, windowId: workingTab.windowId,
        });
        await call(client, "browser_activate_tab", { ...page, tab_id: session.tab_id });
        const [first] = result(await call(client, "browser_list_tabs", page));
        const [entry] = result(await call(client, "browser_list_sessions"));
        assert.deepEqual(entry.first_tab, { tab_id: first.id, title: first.title, url: first.url });
      } else {
        assert.equal(identityTabs.length, 0);
        const focus = result(await call(client, "browser_bring_to_front", page));
        assert.equal(focus.success, false);
        assert.match(focus.message, /headed mode is required/i);
      }
    }
  });

  await t.test("returns a clean error for an unknown session ID", async () => {
    assertUnknownSession(await call(alice, "browser_read_page", { session_id: randomUUID() }));
  });

  await t.test("keeps exact form values across overlapping two-client writes", async () => {
    const type = async (client, page, text) => {
      const typed = result(await call(client, "browser_type", { ...page, selector, text }));
      assert.equal(typed.success, true);
    };
    const read = async (client, page) =>
      result(await call(client, "browser_read_selector", { ...page, selector, property: "value" }));

    await Promise.all([type(alice, alicePage, "Alice draft"), type(bob, bobPage, "Bob draft")]);
    await Promise.all([type(bob, bobPage, "Bob + 27"), type(alice, alicePage, "Alice + 14")]);
    assert.deepEqual(await Promise.all([read(alice, alicePage), read(bob, bobPage)]), [
      { found: 1, results: [{ index: 0, value: "Alice + 14" }] },
      { found: 1, results: [{ index: 0, value: "Bob + 27" }] },
    ]);
  });

  await t.test("returns a clean error on a second end and continues serving both clients", async () => {
    assert.deepEqual(result(await call(alice, "browser_end_session", alicePage)), { ok: true });
    assertUnknownSession(await call(alice, "browser_end_session", alicePage));
    assert.deepEqual(result(await call(alice, "browser_list_sessions")), []);
    assert.deepEqual(result(await call(bob, "browser_end_session", { ...bobPage, graceful: true })), { ok: true });
    assert.deepEqual(result(await call(bob, "browser_list_sessions")), []);
  });
});

test("the installed extension registers before showing connected and reuses its profile ID", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const icons = [];
  const storage = {};
  const sent = [];
  const listener = { addListener() {} };
  let socket;
  let resolveTabs;
  const tabs = new Promise(resolve => { resolveTabs = resolve; });
  let serverAvailable = false;

  const globals = {
    navigator: { userAgent: "Mozilla/5.0 Chrome/158.0.0.0 Edg/158.0.0.0" },
    chrome: {
      action: {
        async setIcon({ imageData }) { icons.push(imageData[16]); },
        async setBadgeText() {},
      },
      alarms: { create() {}, onAlarm: listener },
      runtime: {
        getURL: path => `chrome-extension://test/${path}`,
        onInstalled: listener, onStartup: listener, onMessage: listener,
      },
      storage: {
        local: {
          async get(key) { return typeof key === "string" ? { [key]: storage[key] } : key; },
          async set(values) { Object.assign(storage, values); },
        },
        onChanged: listener,
      },
      tabs: { query: () => tabs },
    },
    createImageBitmap: async () => ({}),
    OffscreenCanvas: class {
      getContext() {
        const fills = [];
        return {
          scale() {}, drawImage() {}, beginPath() {}, arc() {}, stroke() {},
          fill() { fills.push(this.fillStyle); },
          getImageData() { return fills.at(-1) ?? null; },
        };
      }
    },
    WebSocket: class {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor(url) {
        this.url = url;
        socket = this;
      }
      send(data) { sent.push(JSON.parse(data)); }
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }

  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).endsWith("/bridge-instance.json")) return new Response(null, { status: 404 });
    if (String(url).startsWith("chrome-extension:")) return new Response();
    if (!serverAvailable) throw new Error("Server unavailable");
    return new Response();
  });
  t.mock.method(console, "log", () => {});
  const waitForWorker = () => new Promise(resolve => setImmediate(resolve));

  await import("../../extension/dist/scripts/background.js");
  await waitForWorker();
  assert.equal(icons.at(-1), null);
  assert.equal(socket, undefined);

  serverAvailable = true;
  t.mock.timers.tick(3000);
  await waitForWorker();
  assert.equal(socket.url, "ws://127.0.0.1:9229/standalone");
  socket.readyState = 1;
  socket.onopen();
  assert.equal(icons.at(-1), "#FF9800");
  assert.deepEqual(sent, [{ type: "register", session_id: storage.standaloneSessionId, browser: "edge" }]);
  assert.match(storage.standaloneSessionId, /^[a-f0-9-]{36}$/);
  await socket.onmessage({ data: '{"type":"registered"}' });
  assert.equal(icons.at(-1), "#4CAF50");

  const listing = socket.onmessage({ data: '{"id":1,"method":"listTabs","params":{}}' });
  await waitForWorker();
  assert.equal(icons.at(-1), "#2196F3");
  resolveTabs([{ id: 42, title: "Open tab", url: "https://example.test", active: true, windowId: 1 }]);
  await listing;
  assert.deepEqual(sent[1], { id: 1, result: await tabs });
  assert.equal(icons.at(-1), "#4CAF50");

  const firstSocket = socket;
  socket.readyState = 3;
  socket.onclose();
  await waitForWorker();
  assert.equal(icons.at(-1), null);
  t.mock.timers.tick(3000);
  await waitForWorker();
  assert.notEqual(socket, firstSocket);
  socket.readyState = 1;
  socket.onopen();
  assert.deepEqual(sent[2], sent[0]);
});
