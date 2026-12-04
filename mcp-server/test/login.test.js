import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { configureVault } from "../dist/vault.js";

const browser = process.env.CHROME_BRIDGE_TEST_BROWSER ?? "chrome";

test("browser_login with a test-only mock vault over MCP and the configured browser", { timeout: 40000 }, async t => {
  const username = `test-user-${randomUUID()}`;
  const password = `test-pass-${randomUUID()}`;
  const fixture = await readFile(new URL("./login.html", import.meta.url));
  let accepted = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.method !== "POST") return res.end(fixture);

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const fields = new URLSearchParams(Buffer.concat(chunks).toString());
    if (fields.get("username") !== username || fields.get("password") !== password) {
      res.statusCode = 401;
      return res.end(fixture);
    }
    accepted++;
    res.end('<p id="signed-in">Signed in</p>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/login`;
  const env = { ...process.env };
  delete env.CHROME_BRIDGE_HTTP_PORT;
  delete env.BWS_ACCESS_TOKEN;
  const site = {
    url, usernameSelector: "#username", passwordSelector: "#password",
    submitSelector: "button", successSelector: "#signed-in",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["mcp-server/dist/index.js"],
    stderr: "pipe",
    env: {
      ...env,
      CHROME_BRIDGE_VAULT: "mock",
      CHROME_BRIDGE_MOCK_SECRETS: JSON.stringify({
        "fixture.username": username, "fixture.password": password,
        "broken.username": username, "broken.password": password,
      }),
      CHROME_BRIDGE_LOGIN_SITES: JSON.stringify({
        fixture: site, broken: { ...site, submitSelector: "#missing-button" },
      }),
    },
  });
  let log = "";
  transport.stderr.on("data", chunk => { log += chunk.toString(); });
  const client = new Client({ name: "login-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const connected = await call("browser_connect", { url: "about:blank", browser });
  assert.equal(connected.isError, undefined, connected.content[0].text);
  const { session_id, tab_id } = JSON.parse(connected.content[0].text);

  const checkPrivate = result => {
    const output = JSON.stringify(result) + log;
    for (const value of [username, password]) {
      assert.ok(!output.includes(value), "The bridge emitted a mock credential");
      assert.ok(!output.includes(value.slice(0, 16)), "The bridge emitted a mock credential prefix");
    }
  };

  try {
    await t.test("uses both vault values and returns only success", async () => {
      const result = await call("browser_login", { session_id, site: "fixture" });
      checkPrivate(result);
      assert.deepEqual(result.content, [{ type: "text", text: '{"ok":true}' }]);
      assert.equal(accepted, 1);
    });
    await t.test("clears the form on a failed submit and returns a fixed error", async () => {
      const result = await call("browser_login", { session_id, site: "broken" });
      checkPrivate(result);
      assert.deepEqual(JSON.parse(result.content[0].text), { ok: false, error: "Browser login could not complete" });
      const tabs = await call("browser_list_tabs", { session_id });
      checkPrivate(tabs);
      assert.equal(JSON.parse(tabs.content[0].text).find(tab => tab.id === tab_id).url, "about:blank");
      assert.equal(accepted, 1);
    });
    await t.test("names an unknown site", async () => {
      const result = await call("browser_login", { session_id, site: "missing-site" });
      checkPrivate(result);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Unknown login site: "missing-site"/);
    });
  } finally {
    await call("browser_end_session", { session_id });
  }

  await t.test("preserves the ended-session error", async () => {
    const result = await call("browser_login", { session_id, site: "fixture" });
    checkPrivate(result);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Unknown session_id");
    await client.close();
    checkPrivate(result);
  });
});

test("bws fails cleanly when its executable is missing", async () => {
  const env = {
    PATH: "",
    CHROME_BRIDGE_VAULT: "bws",
    BWS_PROJECT_ID: randomUUID(),
    BWS_ACCESS_TOKEN: `test-token-${randomUUID()}`,
  };
  const vault = configureVault(env);
  assert.equal(env.BWS_ACCESS_TOKEN, undefined);
  await assert.rejects(vault.getSecret("fixture.username"), {
    message: "Vault unavailable: bws binary not found on PATH",
  });
});
