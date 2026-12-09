# @web4w3/chrome-bridge-mcp

An MCP (Model Context Protocol) server + companion browser extension that lets AI
assistants interact with your **real Chrome or Edge browser** — with your sessions,
cookies, and logins intact. MCP-launched sessions use isolated profiles and support both headless and headed mode.

## Why?

Existing browser automation (Playwright, Puppeteer, Selenium) launches isolated browser
instances. Chrome Bridge connects to your actual browser window, so AI can:

- Navigate pages you're already logged into
- Interact with internal tools behind SSO
- See your extensions, bookmarks, and state
- Take screenshots of what you actually see

## Architecture

```
┌──────────────┐      stdio/MCP       ┌──────────────┐     WebSocket      ┌──────────────────┐
│  AI Client   │ ◄──────────────────► │  MCP Server  │ ◄────────────────► │ Chrome Extension │
│ (Claude Code │                      │  (Node.js)   │    localhost:9229   │  (Manifest V3)   │
│  / ChatGPT)  │                      └──────────────┘                    └──────────────────┘
└──────────────┘
```

## Prerequisites

- **Node.js** 18+
- **Google Chrome, Microsoft Edge, or another Chromium-based browser**
- An MCP-compatible AI client (Claude Code, Claude Desktop, ChatGPT Desktop, etc.)

## Installation

### 1. Install the MCP server

```bash
npm install @web4w3/chrome-bridge-mcp
```

No cloning or build step needed — the package ships pre-compiled.

### 2. Load the browser extension (development mode)

The extension is bundled inside this package, at `extension-dist/` — no separate download.

**Chrome:**
1. Open `chrome://extensions`
2. Enable **Developer mode** (toggle, top-right)
3. Click **"Load unpacked"**
4. Select `node_modules/@web4w3/chrome-bridge-mcp/extension-dist/`
5. The extension icon should appear in your toolbar with a status dot while connecting

**Edge:**
1. Open `edge://extensions`
2. Enable **Developer mode** (toggle, bottom-left)
3. Click **"Load unpacked"**
4. Select `node_modules/@web4w3/chrome-bridge-mcp/extension-dist/`
5. The extension icon should appear in your toolbar with a status dot while connecting

> **Notice:** the extension is currently distributed in developer mode only (load
> unpacked). Publishing it to the Chrome Web Store and Microsoft Edge Add-ons store — so
> it can be installed with one click instead of this manual step — is planned but not
> done yet.

### 3. Start the MCP server

Most AI clients start the server for you via `npx` (see configuration below). To run it
standalone:

```bash
npx @web4w3/chrome-bridge-mcp
```

The server starts a WebSocket listener on `localhost:9229`. Once the extension connects,
the status dot turns green.

The extension icon shows a small orange dot while connecting and a green dot while
connected. A brief blue flash marks message activity. The dot clears while offline.

You can customize the port via environment variable:

```bash
CHROME_BRIDGE_PORT=8888 npx @web4w3/chrome-bridge-mcp
```

**The extension must be told the same port.** Click the extension icon → **Settings…**
(or right-click the icon → **Options**), enter the port, and press **Save**. The
extension reconnects immediately — no reload needed. It defaults to `9229`.


### 4. Remote access over HTTP (Streamable HTTP)

By default the server speaks MCP over **stdio** — for an AI client running on
the same machine (Claude Code, Claude Desktop). Set
`CHROME_BRIDGE_HTTP_PORT` to serve MCP over Streamable HTTP instead, so a
remote client can reach the server, e.g. through a Cloudflare Tunnel:

```bash
CHROME_BRIDGE_HTTP_PORT=3000 CHROME_BRIDGE_TOKEN=<secret> npx @web4w3/chrome-bridge-mcp
```

- Endpoint: `POST /mcp` (`GET` serves the SSE stream). Stateless: every
  request is handled independently, no sessions are kept.
- `CHROME_BRIDGE_HTTP_PORT` — HTTP port. When unset, the server runs in stdio
  mode exactly as before.
- `CHROME_BRIDGE_HTTP_HOST` — interface to bind (default `127.0.0.1`,
  loopback only). Set it to `0.0.0.0` only if the tunnel runs on another host.
- `CHROME_BRIDGE_TOKEN` — when set, every request to `/mcp` must carry
  `Authorization: Bearer <token>` (401 otherwise). When unset there is no
  auth — fine on loopback, but always set a token when exposing the server
  through a tunnel: without it, anyone reaching the endpoint can drive your
  logged-in browser.
- The WebSocket bridge for the extension (`localhost:9229`, or
  `CHROME_BRIDGE_PORT`) starts in both modes — the server must still run on
  the same machine as the browser.

A remote MCP client that supports Streamable HTTP connects to the tunneled
URL, e.g. `https://bridge.example.com/mcp` with an `Authorization: Bearer
<secret>` header (exact config shape depends on the client).

## Configuration for AI Clients

### Claude Code (CLI)

Add to your project `.claude/settings.json` or global `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "chrome-bridge": {
      "command": "npx",
      "args": ["-y", "@web4w3/chrome-bridge-mcp"],
      "env": {
        "CHROME_BRIDGE_PORT": "9229"
      }
    }
  }
}
```

**Example usage in Claude Code:**

```
You: Navigate to GitHub and show me my notifications
Claude: [calls browser_navigate with url "https://github.com/notifications"]
        [calls browser_read_page to get page content]
        Here are your notifications: ...

You: Take a screenshot of the current page
Claude: [calls browser_screenshot]
        Here's what the page looks like: [image]

You: Click the first unread notification
Claude: [calls browser_click with selector ".notification-unread a"]
        Done, I clicked on "Fix CI pipeline (#234)"
```

### Claude Desktop

Add to your Claude Desktop MCP configuration file:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "chrome-bridge": {
      "command": "npx",
      "args": ["-y", "@web4w3/chrome-bridge-mcp"],
      "env": {
        "CHROME_BRIDGE_PORT": "9229"
      }
    }
  }
}
```

### ChatGPT Desktop (with MCP support)

ChatGPT Desktop supports MCP servers via its settings. To configure:

1. Open **ChatGPT Desktop** → **Settings** → **Beta Features** → Enable **MCP Servers**
2. Go to **Settings** → **MCP Servers** → **Add Server**
3. Configure:
   - **Name:** `chrome-bridge`
   - **Command:** `npx`
   - **Arguments:** `-y @web4w3/chrome-bridge-mcp`

**Example usage in ChatGPT:**

```
You: Open my Google Calendar and tell me what's on my schedule today
ChatGPT: [navigates to Google Calendar using your existing session]
          [reads the page content]
          Here's your schedule for today:
          - 10:00 AM — Team standup
          - 2:00 PM — Design review
          - 4:30 PM — 1:1 with manager

You: Open a new tab and search for "MCP protocol specification"
ChatGPT: [opens a new tab, navigates to Google, types the query]
          Here are the top results: ...
```

### Other MCP Clients

Any MCP-compatible client can use Chrome Bridge. The server communicates over **stdio**
using the standard MCP protocol. Configure your client to run:

```bash
npx @web4w3/chrome-bridge-mcp
```

Set the environment variable `CHROME_BRIDGE_PORT` if you need a custom WebSocket port
(default: `9229`).

Example generic MCP config:

```json
{
  "mcpServers": {
    "chrome-bridge": {
      "command": "npx",
      "args": ["-y", "@web4w3/chrome-bridge-mcp"],
      "env": {
        "CHROME_BRIDGE_PORT": "9229"
      }
    }
  }
}
```

## Launched browser sessions

Use `browser_connect` with a URL to start an isolated Chrome or Edge session.
Set `headed: true` to show the browser window, or set `CHROME_BRIDGE_HEADED=1`
on the server to make headed mode the default. An explicit `headed: false`
overrides that environment setting. Sessions launch headless by default.

Set an optional `label` such as `finch` or `codex`. The default is the browser name
followed by the first eight characters of the session ID. Both `browser_connect`
and `browser_list_sessions` report the label and headed state. In a headed window,
the extension icon and pinned identity tab use a color derived from the label.
Hover over the pinned tab to see its label and short session ID.

Call `browser_bring_to_front` with the session ID to restore and focus a headed
session's window and activate its current working tab.

## Available Tools

| Tool | Description |
|------|-------------|
| `browser_navigate` | Navigate the active tab to a URL |
| `browser_read_page` | Read simplified DOM structure of the current page |
| `browser_read_selector` | Read content of elements matching a CSS selector |
| `browser_click` | Click an element by CSS selector |
| `browser_type` | Type text into input fields (supports React/Vue/Angular) |
| `browser_screenshot` | Capture a PNG screenshot of the visible viewport |
| `browser_evaluate` | Execute JavaScript in the page context |
| `browser_list_tabs` | List all open browser tabs |
| `browser_switch_tab` | Switch to a specific tab by ID |
| `browser_new_tab` | Open a new tab with an optional URL |
| `browser_press_key` | Dispatch keyboard events with modifier keys |
| `browser_wait_for` | Wait for an element to appear in the DOM |

## Usage Examples

### Reading a page

```
AI calls: browser_navigate({ url: "https://example.com" })
AI calls: browser_read_page({ maxLength: 50000 })
→ Returns simplified DOM tree with selectors, text content, and structure
```

### Filling a form

```
AI calls: browser_type({ selector: "#email", text: "user@example.com" })
AI calls: browser_type({ selector: "#password", text: "secret" })
AI calls: browser_click({ selector: "button[type=submit]" })
```

### Working with multiple tabs

```
AI calls: browser_list_tabs()
→ [{ id: 1, title: "Gmail", url: "..." }, { id: 2, title: "GitHub", url: "..." }]

AI calls: browser_switch_tab({ tabId: 2 })
AI calls: browser_read_page({})
```

### Taking screenshots

```
AI calls: browser_screenshot({ savePath: "/tmp/current-page.png" })
→ Screenshot saved to /tmp/current-page.png
```

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Extension icon has no status dot | Make sure the MCP server is running |
| Extension icon has an orange dot | Server is starting up — wait a few seconds |
| "Chrome extension not connected" error | Open `chrome://extensions` (or `edge://extensions`), ensure the extension is enabled and reload it |
| Port conflict on 9229 | Change it in both places: `CHROME_BRIDGE_PORT=8888 npx @web4w3/chrome-bridge-mcp`, then set 8888 in the extension's **Settings** page |
| Cannot access page content | Some pages (chrome://, extension pages) block content scripts |

## Security

- All communication is **localhost only** — no data leaves your machine
- The WebSocket connection is unencrypted (plain `ws://`) but only accepts local connections
- The extension requests broad permissions (`activeTab`, `tabs`, `scripting`, `debugger`) because it needs to interact with any page
- The `debugger` permission is used only for `browser_evaluate` (JavaScript execution)
- HTTP mode binds loopback (`127.0.0.1`) by default; when exposing it through a tunnel, always set `CHROME_BRIDGE_TOKEN` — without it, anyone reaching the endpoint can drive your logged-in browser

## License

MIT

## Author

[Andrey Karasev](https://github.com/andrey-karasev)
