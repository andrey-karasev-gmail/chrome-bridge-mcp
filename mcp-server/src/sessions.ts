import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, cp, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

type Browser = "chrome" | "edge" | "firefox";

type Session = {
  session_id: string;
  instance_id: string;
  browser: Browser;
  label: string;
  headed: boolean;
  ownerId?: string;
  tabId?: number;
  socket?: WebSocket;
  stop: (graceful: boolean) => Promise<void>;
};

type BrowserTab = { id: number; title?: string; url?: string };

const sessions = new Map<string, Session>();
const routes = new Map<string, Session>();
const pendingBySocket = new WeakMap<WebSocket, Map<number, PendingRequest>>();
export const wsPort = Number(process.env.CHROME_BRIDGE_PORT || 9229);
const wss = new WebSocketServer({ host: "127.0.0.1", port: wsPort });
let requestId = 0;

wss.on("connection", (socket, request) => {
  const standalone = request.url === "/standalone";
  let session = routes.get(request.url ?? "");
  // Ordinary web pages must not be able to register via the loopback listener.
  const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? "");
  if (standalone ? !extensionOrigin : !session || session.socket?.readyState === WebSocket.OPEN) {
    socket.close(1008);
    return;
  }

  const registrationTimeout = standalone ? setTimeout(() => socket.terminate(), 5000) : undefined;
  if (session) session.socket = socket;
  const pending = new Map<number, PendingRequest>();
  pendingBySocket.set(socket, pending);

  socket.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      if (!session) {
        const { type, session_id, browser } = message;
        if (type !== "register" || typeof session_id !== "string" ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(session_id) ||
            (browser !== "chrome" && browser !== "edge") || sessions.has(session_id)) {
          socket.close(1008);
          return;
        }
        // The extension persists this UUID per profile. Disconnects remove the
        // live entry, while reconnects keep the same externally usable ID.
        session = {
          session_id,
          instance_id: `${browser}:${session_id}`,
          browser,
          label: `${browser}-${session_id.slice(0, 8)}`,
          headed: true,
          socket,
          stop: async () => { throw new Error("Close this browser directly to end its standalone session."); },
        };
        sessions.set(session_id, session);
        clearTimeout(registrationTimeout);
        socket.send(JSON.stringify({ type: "registered" }));
        return;
      }
      if (message.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
        return;
      }
      const request = pending.get(message.id);
      if (message.error) request?.reject(new Error(message.error));
      else request?.resolve(message.result);
    } catch {
      socket.close(1003);
    }
  });
  socket.on("error", () => socket.terminate());
  socket.on("close", () => {
    clearTimeout(registrationTimeout);
    if (session?.socket === socket) {
      session.socket = undefined;
      if (standalone) sessions.delete(session.session_id);
    }
    for (const request of pending.values()) {
      request.reject(new Error("Session extension disconnected"));
    }
  });
});

function isVisible(session: Session, ownerId: string): boolean {
  return session.ownerId === undefined || session.ownerId === ownerId;
}

export function getSession(sessionId: string, ownerId: string): Session {
  const session = sessions.get(sessionId);
  if (!session || !isVisible(session, ownerId)) {
    throw new Error("Unknown session_id");
  }
  return session;
}

async function listTabs(session: Session): Promise<BrowserTab[]> {
  return await sendToExtension(session, "listTabs", {}, 5000) as BrowserTab[];
}

export async function getCurrentTab(session: Session): Promise<number | undefined> {
  if (session.ownerId !== undefined) return session.tabId;
  // Chrome tab IDs are native to the connected profile. Routing by session
  // first keeps overlapping tab IDs in different browsers independent.
  const tabs = await listTabs(session);
  return tabs.find(({ id }) => id === session.tabId)?.id ?? tabs[0]?.id;
}

export async function listSessions(ownerId: string) {
  const visible = Array.from(sessions.values()).filter((session) => isVisible(session, ownerId));
  const entries = await Promise.all(visible.map(async (session) => {
    const { session_id, instance_id, browser, label, headed } = session;
    const [tab] = await listTabs(session).catch(() => []);
    const title = tab?.title ?? null;
    const url = tab?.url ?? null;
    const first_tab = tab ? { tab_id: tab.id, title, url } : null;
    return { session_id, instance_id, browser, label, headed, title, url, first_tab };
  }));
  return entries.filter(({ session_id }, index) => sessions.get(session_id) === visible[index]);
}

export function sendToExtension(session: Session, method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = session.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      reject(new Error("Session extension is disconnected"));
      return;
    }

    const pending = pendingBySocket.get(socket)!;
    const id = ++requestId;
    const finish = () => {
      clearTimeout(timer);
      pending.delete(id);
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pending.set(id, {
      resolve: (result) => { finish(); resolve(result); },
      reject: (error) => { finish(); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params }), (error) => {
      if (error) pending.get(id)?.reject(new Error("Could not send session extension request"));
    });
  });
}

function createDebugSocket(endpoint: string, protocol: string) {
  const socket = new WebSocket(endpoint, { handshakeTimeout: 15000 });
  const pending = new Map<number, PendingRequest>();
  let id = 0;
  socket.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      const request = pending.get(message.id);
      if (message.error) request?.reject(new Error(message.error.message ?? message.message ?? message.error));
      else request?.resolve(message.result);
    } catch {
      socket.terminate();
    }
  });
  const rejectPending = (error: Error) => {
    for (const request of pending.values()) request.reject(error);
  };
  socket.on("error", rejectPending);
  socket.on("close", () => {
    rejectPending(new Error(`${protocol} WebSocket closed`));
  });

  const command = (method: string, params = {}, timeoutMs = 10000, sessionId?: string) => new Promise<unknown>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error(`${protocol} WebSocket is closed`));
      return;
    }
    const commandId = ++id;
    const timer = setTimeout(() => pending.get(commandId)?.reject(new Error(`${protocol} did not respond to ${method}`)), timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      pending.delete(commandId);
    };
    pending.set(commandId, {
      resolve: (result) => { finish(); resolve(result); },
      reject: (error) => { finish(); reject(error); },
    });
    socket.send(JSON.stringify({ id: commandId, method, params, sessionId }), (error) => {
      if (error) pending.get(commandId)?.reject(error);
    });
  });
  return { command, ready: once(socket, "open"), close: () => socket.terminate() };
}

async function copyTemplate(profile: string, dataDir: string, firefox: boolean): Promise<void> {
  const root = process.env.CHROME_BRIDGE_PROFILE_ROOT;
  if (!root || !/^[\w-][\w. -]*$/.test(profile)) {
    throw new Error("profile must name a template under CHROME_BRIDGE_PROFILE_ROOT");
  }
  const template = join(root, profile);
  // Refuse symlinks so a copy stays within the configured template directory.
  if (!(await lstat(template)).isDirectory()) throw new Error("Invalid browser profile template");
  await cp(template, dataDir, {
    recursive: true,
    filter: async (source) =>
      !basename(source).startsWith("Singleton") &&
      basename(source) !== "DevToolsActivePort" &&
      !(firefox && ["WebDriverBiDiServer.json", "parent.lock", ".parentlock", "lock"].includes(basename(source))) &&
      !(await lstat(source)).isSymbolicLink(),
  });
}

const browserNames = { chrome: "Chrome", edge: "Edge", firefox: "Firefox" };
const windows = process.platform === "win32";
const runFile = promisify(execFile);

async function resolveBrowser(browser: Browser): Promise<string> {
  if (!windows) {
    if (browser !== "edge") return browser === "chrome" ? "google-chrome" : "firefox";
    for (const binary of ["microsoft-edge", "microsoft-edge-stable"]) {
      for (const directory of (process.env.PATH ?? "").split(delimiter)) {
        const candidate = resolve(directory || ".", binary);
        if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
      }
    }
    throw new Error("Edge binary not found on PATH (tried microsoft-edge and microsoft-edge-stable)");
  }

  // PC-validation required: Windows install paths and process cleanup need a run on the production PC.
  const application = {
    chrome: ["Google", "Chrome", "Application", "chrome.exe"],
    edge: ["Microsoft", "Edge", "Application", "msedge.exe"],
    firefox: ["Mozilla Firefox", "firefox.exe"],
  }[browser];
  for (const root of [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    process.env.LOCALAPPDATA,
  ]) {
    if (!root) continue;
    const candidate = join(root, ...application);
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  throw new Error(`${browserNames[browser]} binary ${application.at(-1)} not found in Program Files or LOCALAPPDATA`);
}

async function killBrowserTree(
  pid: number,
  exited: () => boolean,
  waitForExit: Promise<void>,
  terminateRoot: () => boolean,
): Promise<void> {
  if (windows) {
    if (exited()) return;
    try {
      await runFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
    } catch (error) {
      // taskkill can report children that exited on their own while the root
      // browser process is already terminating. Treat that as success once
      // the root exits, but keep surfacing failures that leave it running.
      if (!exited()) {
        await Promise.race([waitForExit, delay(3000)]);
        if (!exited()) terminateRoot();
        if (!exited()) await Promise.race([waitForExit, delay(3000)]);
        if (!exited()) throw error;
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function connectSession(url: string, browser: string, profile: string | undefined, ownerId: string, options: { label?: string; headed?: boolean } = {}) {
  if (browser !== "chrome" && browser !== "edge" && browser !== "firefox") {
    throw new Error("browser must be chrome, edge, or firefox");
  }
  if (!windows && process.platform !== "linux") throw new Error("Browser launching requires Linux or Windows");
  const binary = await resolveBrowser(browser);
  const name = browserNames[browser];
  const firefox = browser === "firefox";
  if (!["http:", "https:", "about:"].includes(new URL(url).protocol)) {
    throw new Error("url must use http, https, or about");
  }

  const sessionId = randomUUID();
  const shortSessionId = sessionId.slice(0, 8);
  const label = options.label ?? `${browser}-${shortSessionId}`;
  const headed = options.headed ?? process.env.CHROME_BRIDGE_HEADED === "1";
  const hue = createHash("sha256").update(label).digest().readUInt32BE(0) % 360;
  const directory = await mkdtemp(join(tmpdir(), "chrome-bridge-"));
  const dataDir = join(directory, "profile");
  const extension = join(directory, "extension");
  const route = `/instance/${randomUUID()}`;
  let session: Session | undefined;
  let stage = "preparing the profile and extension bundle";
  try {
    if (profile !== undefined) await copyTemplate(profile, dataDir, firefox);
    else if (firefox) await mkdir(dataDir);
    const packaged = fileURLToPath(new URL("../extension-dist/", import.meta.url));
    const workspace = fileURLToPath(new URL("../../extension/dist/", import.meta.url));
    const bundle = process.env.CHROME_BRIDGE_EXTENSION_DIR ??
      await access(join(packaged, "manifest.json")).then(() => packaged, () => workspace);
    await cp(bundle, extension, { recursive: true });
    await writeFile(join(extension, "bridge-instance.json"), JSON.stringify({
      url: `ws://127.0.0.1:${wsPort}${route}`,
      label, shortSessionId, headed, color: `hsl(${hue}, 65%, 42%)`,
    }), { mode: 0o600 });

    const env = { ...process.env };
    delete env.CHROME_BRIDGE_TOKEN;
    stage = `launching ${name}`;
    const args = firefox ? [
      "--remote-debugging-port", "0", "--profile", dataDir, "--headless", "about:blank",
    ] : [
      `--user-data-dir=${dataDir}`, "--remote-debugging-port=0",
      ...(headed ? [] : ["--headless=new"]), "--enable-unsafe-extension-debugging",
      // --disable-crashpad-for-testing triggers an FD-ownership crash loop on this host, aborting Chrome mid-launch and closing the DevTools WebSocket.
      "--enable-logging=stderr", "--no-first-run", "--no-default-browser-check",
      ...(windows ? [] : ["--no-sandbox", "--no-zygote", "--disable-dev-shm-usage"]),
      "--disable-background-networking", "--disable-breakpad", "--disable-crash-reporter", "about:blank",
    ];
    const child = spawn(binary, args, { detached: !windows, env, stdio: ["ignore", firefox ? "pipe" : "ignore", "pipe"] });
    let logStartupDiagnostics = true;
    const endpointReady = new Promise<string>((resolve) => {
      const pattern = firefox
        ? /WebDriver BiDi listening on (ws:\/\/(?:127\.0\.0\.1|localhost):\d+)/
        : /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/;
      for (const input of firefox ? [child.stderr, child.stdout] : [child.stderr]) {
        if (!input) continue;
        createInterface({ input }).on("line", (line) => {
          const match = line.match(pattern);
          if (match) resolve(firefox ? `${match[1]}/session` : match[1]);
          if (logStartupDiagnostics && !firefox && /service.worker|register|extension|ERR_/i.test(line)) {
            process.stderr.write(line.replace(/\/instance\/[a-f0-9-]+/g, "/instance/[redacted]") + "\n");
          }
        });
      }
    });
    const pid = child.pid;
    let devTools: ReturnType<typeof createDebugSocket> | undefined;
    let exited = false;
    const exit = new Promise<void>((resolve) => {
      child.once("error", () => { exited = true; resolve(); });
      child.once("exit", () => { exited = true; resolve(); });
    });
    let stopping: Promise<void> | undefined;
    const stop = (graceful: boolean) => stopping ??= (async () => {
      if (session) {
        sessions.delete(session.session_id);
        session.socket?.terminate();
      }
      routes.delete(route);
      if (graceful && !exited) {
        await devTools?.command(firefox ? "browser.close" : "Browser.close", {}, 3000).catch(() => {});
        await Promise.race([exit, delay(3000, undefined, { ref: false })]);
      }
      devTools?.close();
      if (pid !== undefined) await killBrowserTree(pid, () => exited, exit, () => child.kill());
      await exit;
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    })();

    session = { session_id: sessionId, instance_id: `${browser}:${pid}`, browser, ownerId, label, headed, stop };
    routes.set(route, session);
    void exit.then(() => stop(false)).catch(() => {
      process.stderr.write(`[chrome-bridge] ${name} session cleanup failed\n`);
    });

    const protocol = firefox ? "Firefox WebDriver BiDi" : `${name} DevTools`;
    stage = `waiting for the ${protocol} endpoint (15s timeout)`;
    const endpoint = await Promise.race([
      endpointReady,
      exit.then(() => null),
      delay(15000, undefined, { ref: false }),
    ]);
    if (endpoint === null || exited) {
      stage = `waiting for the ${protocol} endpoint because ${name} exited`;
      throw new Error(`${name} exited before its debugging endpoint was ready`);
    }
    if (!endpoint) throw new Error(`${name} did not announce its debugging endpoint`);

    stage = `connecting to the ${protocol} WebSocket`;
    devTools = createDebugSocket(endpoint, protocol);
    const { command, ready } = devTools;
    await ready;
    if (firefox) {
      stage = "opening a Firefox WebDriver BiDi session";
      await command("session.new", { capabilities: {} });
      // This extension uses a Chromium MV3 service worker and chrome.debugger.
      // Firefox BiDi extension installation cannot supply those APIs.
      stage = "attaching the Firefox bridge extension: the Chromium extension requires background.service_worker and chrome.debugger";
      await command("webExtension.install", { extensionData: { type: "path", path: extension } });
      throw new Error("Firefox installed the bundle but cannot run the existing bridge extension");
    }
    stage = `launching ${name} and loading the extension`;

    // DevTools can answer before Chrome has opened its profile window.
    // Load the extension only once that window exists.
    let windowReady = false;
    for (let attempt = 0; !exited && attempt < 100; attempt++) {
      const { targetInfos } = await command("Target.getTargets") as {
        targetInfos: { type: string }[];
      };
      if (targetInfos.some((target) => target.type === "page")) {
        windowReady = true;
        break;
      }
      await delay(100);
    }
    if (!windowReady) throw new Error(`${name} did not open a browser window`);
    const loaded = await Promise.race([
      command("Extensions.loadUnpacked", { path: extension }),
      exit.then(() => { throw new Error(`${name} exited during launch`); }),
    ]);

    const extensionId = (loaded as { id: string }).id;
    try {
      const diagnostic = await command("Extensions.getExtensions") as { extensions: { enabled: boolean }[] };
      process.stderr.write(`[chrome-bridge] extensions diagnostic: ${JSON.stringify({
        loadedKeys: Object.keys(loaded as object),
        validId: /^[a-p]{32}$/.test(extensionId),
        installed: diagnostic.extensions.map(({ enabled }) => enabled),
      })}\n`);
      const { targetId } = await command("Target.createTarget", { url: `${browser}://extensions/`, background: true }) as { targetId: string };
      await delay(700);
      const attached = await command("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
      const errors = await command("Runtime.evaluate", {
        expression: `chrome.developerPrivate.getExtensionsInfo({includeDisabled:true}).then(items=>items.filter(x=>x.name==="Claude Chrome Bridge").map(x=>({state:x.state, warnings:x.installWarnings, errors:x.runtimeErrors.map(e=>e.message), manifest:x.manifestErrors.map(e=>e.message)})))`,
        awaitPromise: true,
        returnByValue: true,
      }, 5000, attached.sessionId) as {
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (errors.exceptionDetails) {
        const { exception, text } = errors.exceptionDetails;
        throw new Error(exception?.description ?? text);
      }
      process.stderr.write(`[chrome-bridge] extensions diagnostic: ${JSON.stringify(errors)}\n`);
    } catch (error) {
      process.stderr.write(`[chrome-bridge] ${stage}: extensions diagnostic failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    try {
      const popup = await command("Target.createTarget", { url: `chrome-extension://${extensionId}/popup.html`, background: true }) as { targetId: string };
      await delay(700);
      const popupSession = await command("Target.attachToTarget", { targetId: popup.targetId, flatten: true }) as { sessionId: string };
      const popupStatus = await command("Runtime.evaluate", {
        expression: `({protocol:location.protocol, title:document.title, extension:!!chrome.runtime, error:document.querySelector("#error-code")?.textContent})`,
        returnByValue: true,
      }, 5000, popupSession.sessionId) as {
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (popupStatus.exceptionDetails) {
        const { exception, text } = popupStatus.exceptionDetails;
        throw new Error(exception?.description ?? text);
      }
      process.stderr.write(`[chrome-bridge] popup diagnostic: ${JSON.stringify(popupStatus)}\n`);
    } catch (error) {
      process.stderr.write(`[chrome-bridge] ${stage}: popup diagnostic failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    stage = "waiting for the extension to connect and open the initial tab";
    for (let attempt = 0; !exited && attempt < 100; attempt++) {
      if (session.socket?.readyState === WebSocket.OPEN) break;
      await delay(100);
    }
    const { tabId } = await sendToExtension(session, "initializeTab", { url }) as { tabId: number };
    if (exited) throw new Error(`${name} exited during launch`);
    // Page-controlled diagnostics can include values supplied by browser_login.
    logStartupDiagnostics = false;
    session.tabId = tabId;
    sessions.set(session.session_id, session);
    return { session_id: session.session_id, instance_id: session.instance_id, tab_id: tabId, label, headed };
  } catch (error) {
    process.stderr.write(`[chrome-bridge] Could not start ${name} session while ${stage}: ${error instanceof Error ? error.message : String(error)}\n`);
    if (session) await session.stop(false);
    else await rm(directory, { recursive: true, force: true });
    throw new Error(`Could not start ${name} session while ${stage}.`);
  }
}

export async function stopAllSessions(): Promise<void> {
  await Promise.all(Array.from(routes.values(), (session) => session.stop(false)));
}
