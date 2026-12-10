import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebSocket } from "ws";

async function reservePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function call(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, undefined, response.content[0].text);
  return JSON.parse(response.content[0].text);
}

test("50 standalone profiles register across two clients and route live tabs", { timeout: 15000 }, async t => {
  const reservations = await Promise.all([reservePort(), reservePort()]);
  const [httpPort, wsPort] = reservations.map(server => server.address().port);
  await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("CHROME_BRIDGE_") && !key.startsWith("BWS_")));
  const bridge = spawn(process.execPath, ["mcp-server/dist/index.js"], {
    env: { ...env, CHROME_BRIDGE_HTTP_PORT: String(httpPort), CHROME_BRIDGE_PORT: String(wsPort) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(bridge, "close");
  const sockets = new Set();
  const clients = ["alpha", "beta"].map(name => new Client({ name, version: "1.0.0" }));
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await Promise.allSettled(clients.map(client => client.close()));
    bridge.kill("SIGTERM");
    await exited;
  });
  const endpoint = new URL(`http://127.0.0.1:${httpPort}/mcp`);
  let ready = false;
  for await (const line of createInterface({ input: bridge.stderr })) {
    if (line.includes(`MCP over Streamable HTTP listening on ${endpoint.href}`)) {
      ready = true;
      break;
    }
  }
  bridge.stderr.resume();
  assert.ok(ready, "The MCP HTTP server did not start");
  await Promise.all(clients.map(client => client.connect(new StreamableHTTPClientTransport(endpoint))));
  const [alice, bob] = clients;

  function connect(path = "/standalone", origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop") {
    const socket = new WebSocket(`ws://127.0.0.1:${wsPort}${path}`, { origin });
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  }

  async function register(profile) {
    const socket = connect();
    await once(socket, "open");
    const registered = once(socket, "message");
    socket.send(JSON.stringify({ type: "register", session_id: profile.id, browser: profile.browser }));
    const [ack] = await registered;
    assert.deepEqual(JSON.parse(ack), { type: "registered" });
    socket.on("message", raw => {
      const { id, method, params } = JSON.parse(raw);
      let outcome;
      if (method === "listTabs") outcome = { result: profile.tabs };
      else if (method === "readPage" || method === "switchTab") {
        outcome = { result: { tabId: params.tabId, profile: profile.id } };
      } else if (method === "newTab") {
        const tabId = 3;
        profile.tabs.push({ id: tabId, url: params.url });
        outcome = { result: { tabId } };
      } else outcome = { error: `Unexpected method: ${method}` };
      socket.send(JSON.stringify({ id, ...outcome }));
    });
    return socket;
  }

  const rejected = [
    connect("/standalone", "https://example.test"),
    connect("/instance/missing"),
    connect("/"),
  ];
  for (const [code] of await Promise.all(rejected.map(socket => once(socket, "close")))) {
    assert.equal(code, 1008);
  }
  const invalid = connect();
  await once(invalid, "open");
  const invalidClosed = once(invalid, "close");
  invalid.send(JSON.stringify({ type: "register", session_id: randomUUID(), browser: "safari" }));
  assert.equal((await invalidClosed)[0], 1008);
  assert.deepEqual(await call(alice, "browser_list_sessions"), []);

  const profiles = Array.from({ length: 50 }, (_, index) => ({
    id: randomUUID(),
    browser: index < 20 ? "chrome" : "edge",
    tabs: [
      { id: 1, title: `Profile ${index}`, url: `https://example.test/${index}`, active: false },
      { id: 2, title: "Active", url: "about:blank", active: true },
    ],
  }));
  const profileSockets = await Promise.all(profiles.map(register));
  const first = profiles[0];
  const last = profiles.at(-1);
  const find = (entries, profile) => entries.find(session => session.session_id === profile.id);
  const lists = await Promise.all(clients.map(client => call(client, "browser_list_sessions")));
  for (const entries of lists) {
    assert.equal(entries.length, 50);
    assert.equal(entries.filter(session => session.browser === "chrome").length, 20);
    assert.equal(entries.filter(session => session.browser === "edge").length, 30);
    for (const profile of profiles) {
      const { title, url } = profile.tabs[0];
      assert.deepEqual(find(entries, profile).first_tab, { tab_id: 1, title, url });
    }
  }

  const duplicate = connect();
  await once(duplicate, "open");
  const duplicateClosed = once(duplicate, "close");
  duplicate.send(JSON.stringify({ type: "register", session_id: first.id, browser: first.browser }));
  assert.equal((await duplicateClosed)[0], 1008);
  const firstPage = { session_id: first.id };
  const lastPage = { session_id: last.id };
  assert.deepEqual(await call(alice, "browser_read_page", firstPage), { tabId: 1, profile: first.id });
  assert.deepEqual(await call(bob, "browser_read_page", lastPage), { tabId: 1, profile: last.id });
  await call(bob, "browser_activate_tab", { ...firstPage, tab_id: 2 });
  assert.deepEqual(await call(bob, "browser_read_page", firstPage), { tabId: 2, profile: first.id });
  const opened = await call(bob, "browser_connect", { ...firstPage, url: "https://example.test/new" });
  assert.equal(opened.session_id, first.id);
  assert.equal(opened.tab_id, 3);

  first.tabs[0] = { id: 1, title: "Updated", url: "https://example.test/updated" };
  last.tabs = [];
  let entries = await call(bob, "browser_list_sessions");
  assert.deepEqual(find(entries, first).first_tab, { tab_id: 1, title: "Updated", url: first.tabs[0].url });
  assert.equal(find(entries, first).title, "Updated");
  assert.equal(find(entries, first).url, first.tabs[0].url);
  assert.equal(find(entries, last).first_tab, null);

  const ended = await alice.callTool({ name: "browser_end_session", arguments: firstPage });
  assert.equal(ended.isError, true);
  assert.match(ended.content[0].text, /close this browser directly/i);
  const disconnected = once(profileSockets[0], "close");
  profileSockets[0].close();
  await disconnected;
  entries = await call(alice, "browser_list_sessions");
  assert.equal(entries.length, 49);
  assert.equal(find(entries, first), undefined);
  await register(first);
  entries = await call(bob, "browser_list_sessions");
  assert.equal(entries.length, 50);
  assert.equal(find(entries, first).session_id, first.id);

  const { tools } = await bob.listTools();
  for (const name of ["browser_connect", "browser_list_sessions"]) {
    assert.match(tools.find(tool => tool.name === name).description, /ask the user which session/i);
  }
});
