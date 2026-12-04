import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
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

  const aliceSession = result(await call(alice, "browser_connect", { url, browser }));
  const bobSession = result(await call(bob, "browser_connect", { url, browser }));
  const alicePage = { session_id: aliceSession.session_id };
  const bobPage = { session_id: bobSession.session_id };
  const selector = "#username";

  await t.test("refuses reads and writes against another client's session", async () => {
    assertUnknownSession(await call(bob, "browser_read_page", alicePage));
    assertUnknownSession(await call(bob, "browser_type", { ...alicePage, selector, text: "foreign write" }));
  });

  await t.test("lists only the calling client's sessions", async () => {
    for (const [client, session] of [[alice, aliceSession], [bob, bobSession]]) {
      assert.deepEqual(result(await call(client, "browser_list_sessions")), [{
        session_id: session.session_id,
        instance_id: session.instance_id,
        browser,
        url,
      }]);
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
