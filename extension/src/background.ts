/**
 * Chrome Extension Background Service Worker
 * Connects to the MCP server's WebSocket and dispatches commands to content scripts.
 */

import { drawIconImage, instanceConfig, instanceTitle } from "./identity.js";

const DEFAULT_PORT = 9229;
const RECONNECT_DELAY = 3000;
const MAX_RECONNECT_DELAY = 60000;
const KEEPALIVE_INTERVAL = 0.4; // minutes (24 seconds - under the 30s service worker timeout)
const statusDots = { connecting: "#FF9800", connected: "#4CAF50", transaction: "#2196F3" };

type JsonRpcMessage = {
  id?: number;
  type?: string;
  method?: string;
  params?: unknown;
};

type KeyModifiers = {
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
};

let ws: WebSocket | null = null;
let connected = false;
let connecting = false;
let consecutiveFailures = 0;
let retryNotBefore = 0;

// ─── Keep-Alive (prevents MV3 service worker termination) ───

chrome.alarms.create("keepalive", { periodInMinutes: KEEPALIVE_INTERVAL });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepalive") {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ping" }));
    } else if (!connected) {
      connect();
    }
  }
});

// ─── WebSocket Connection ────────────────────────────────────

async function getWsUrl(): Promise<string> {
  const config = await instanceConfig;
  if (config) {
    if (config.shortSessionId) void chrome.action.setTitle({ title: instanceTitle(config) });
    return config.url;
  }
  const { wsPort } = await chrome.storage.local.get({ wsPort: DEFAULT_PORT });
  return `ws://127.0.0.1:${wsPort}/standalone`;
}

async function isServerAvailable(url: string): Promise<boolean> {
  const probeUrl = new URL(url);
  probeUrl.protocol = probeUrl.protocol === "wss:" ? "https:" : "http:";
  probeUrl.pathname = "/";
  probeUrl.search = "";
  probeUrl.hash = "";

  try {
    await fetch(probeUrl, {
      cache: "no-store",
      mode: "no-cors",
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

// Back off failed connections, including registration from older servers.
function scheduleReconnect(): void {
  const delay = Math.min(RECONNECT_DELAY * 2 ** Math.max(0, consecutiveFailures - 1), MAX_RECONNECT_DELAY);
  retryNotBefore = Date.now() + delay;
  setTimeout(() => { void connect(); }, delay);
}

async function connect(): Promise<void> {
  if (Date.now() < retryNotBefore) {
    return;
  }
  if (connecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
    return;
  }

  connecting = true;
  void updateIndicator("connecting");
  try {
    const url = await getWsUrl();
    void updateIndicator("connecting");
    if (!(await isServerAvailable(url))) {
      connected = false;
      void updateIndicator();
      consecutiveFailures++;
      scheduleReconnect();
      return;
    }

    const config = await instanceConfig;
    let registration: { type: "register"; session_id: string; browser: "chrome" | "edge" } | undefined;
    if (!config) {
      // One durable ID per extension installation (browser profile), shared
      // by all its windows and preserved when the worker or server restarts.
      const { standaloneSessionId } = await chrome.storage.local.get<{ standaloneSessionId?: string }>("standaloneSessionId");
      const sessionId = standaloneSessionId ?? crypto.randomUUID();
      if (!standaloneSessionId) await chrome.storage.local.set({ standaloneSessionId: sessionId });
      registration = {
        type: "register",
        session_id: sessionId,
        browser: /\bEdg\//.test(navigator.userAgent) ? "edge" : "chrome",
      };
    }

    const socket = new WebSocket(url);
    ws = socket;

    const markConnected = () => {
      connected = true;
      consecutiveFailures = 0;
      console.log("[chrome-bridge] Connected to MCP server");
      void updateIndicator("connected");
    };

    socket.onopen = () => {
      if (registration) socket.send(JSON.stringify(registration));
      else markConnected();
    };

    socket.onclose = () => {
      connected = false;
      console.log("[chrome-bridge] Disconnected, reconnecting...");
      void updateIndicator();
      consecutiveFailures++;
      scheduleReconnect();
    };

    socket.onerror = () => {
      socket.close();
    };

    socket.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data as string) as JsonRpcMessage;
        if (registration && !connected) {
          if (msg.type === "registered") markConnected();
          return;
        }
        if (msg.type === "pong") {
          return;
        }

        const { id, method, params } = msg;
        let result: unknown;

        // Blue dot for the whole transaction, not a fixed-length flash.
        void updateIndicator("transaction");
        try {
          result = await handleMethod(method, params);
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, result }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, error: message }));
        } finally {
          if (connected && ws && ws.readyState === WebSocket.OPEN) {
            void updateIndicator("connected");
          }
        }
      } catch (err) {
        console.error("[chrome-bridge] Message handling error:", err);
      }
    };
  } catch {
    void updateIndicator();
    consecutiveFailures++;
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

// The toolbar icon is Andrey's icon with a small status dot in the corner:
// one version per state — disconnected (no dot), connecting (orange),
// connected (green), transaction (blue, while a command is being handled).
// The label colour is not used on the icon anymore.
const ICON_SIZES = [16, 32] as const;
const ICON_FILES: Record<(typeof ICON_SIZES)[number], string> = {
  16: "icons/icon16.png",
  32: "icons/icon48.png",
};

let baseIconsPromise: Promise<Map<number, ImageBitmap>> | null = null;
function loadBaseIcons(): Promise<Map<number, ImageBitmap>> {
  if (!baseIconsPromise) {
    baseIconsPromise = (async () => {
      const icons = new Map<number, ImageBitmap>();
      for (const size of ICON_SIZES) {
        const response = await fetch(chrome.runtime.getURL(ICON_FILES[size]));
        icons.set(size, await createImageBitmap(await response.blob()));
      }
      return icons;
    })();
  }
  return baseIconsPromise;
}

const iconByStatus = new Map<string, Record<number, ImageData>>();

async function updateIndicator(status?: keyof typeof statusDots): Promise<void> {
  try {
    const base = await loadBaseIcons();
    const key = status ?? "disconnected";
    let imageData = iconByStatus.get(key);
    if (!imageData) {
      imageData = {};
      for (const size of ICON_SIZES) {
        const canvas = new OffscreenCanvas(size, size);
        const ctx = canvas.getContext("2d")!;
        drawIconImage(ctx, size, base.get(size)!, status ? statusDots[status] : undefined);
        imageData[size] = ctx.getImageData(0, 0, size, size);
      }
      iconByStatus.set(key, imageData);
    }
    await chrome.action.setIcon({ imageData });
  } catch (error) {
    console.error("[chrome-bridge] Could not update action icon:", error);
  }
}

// ─── Method Handlers ─────────────────────────────────────────

async function handleMethod(method: string | undefined, params: unknown): Promise<unknown> {
  switch (method) {
    case "initializeTab":
      return handleInitializeTab(params as { url: string });
    case "navigate":
      return handleNavigate(params as TabTarget & { url: string });
    case "readPage":
      return handleReadPage(params as TabTarget & { maxLength?: number });
    case "readSelector":
      return handleReadSelector(params as TabTarget & { selector: string; property?: string });
    case "click":
      return handleClick(params as TabTarget & { selector: string; index?: number; expectedOrigin?: string });
    case "type":
      return handleType(params as TabTarget & { selector: string; text: string; clear?: boolean; expectedOrigin?: string });
    case "screenshot":
      return handleScreenshot(params as TabTarget);
    case "evaluate":
      return handleEvaluate(params as TabTarget & { code: string; timeoutMs?: number });
    case "listTabs":
      return handleListTabs();
    case "bringToFront":
      return handleBringToFront(params as TabTarget);
    case "switchTab":
      return handleSwitchTab(params as { tabId: number });
    case "newTab":
      return handleNewTab(params as { url?: string });
    case "closeTab":
      return handleCloseTab(params as TabTarget);
    case "pressKey":
      return handlePressKey(params as TabTarget & { key: string; selector?: string; modifiers?: KeyModifiers });
    case "waitFor":
      return handleWaitFor(params as TabTarget & { selector: string; timeout?: number });
    case "setFileInputFiles":
      return handleSetFileInputFiles(params as TabTarget & { selector?: string; files: string[] });
    case "forceDetach":
      return handleForceDetach(params as TabTarget);
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

type TabTarget = { tabId: number };

async function handleInitializeTab({ url }: { url: string }): Promise<TabTarget> {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = active?.id !== undefined && (active.pendingUrl ?? active.url) === "about:blank"
    ? await chrome.tabs.update(active.id, { url })
    : await chrome.tabs.create({ url, active: true });
  if (tab?.id === undefined) throw new Error("Chrome did not return a tab ID");

  if ((await instanceConfig)?.headed) {
    await chrome.tabs.create({
      windowId: tab.windowId,
      url: chrome.runtime.getURL("instance.html"),
      pinned: true,
      active: false,
    });
  }
  return { tabId: tab.id };
}

async function handleNavigate({ tabId, url }: TabTarget & { url: string }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(result);
    };
    const listener: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        finish({ success: true, url });
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    const timer = setTimeout(() => {
      finish({ success: true, url, note: "Navigation initiated (timeout waiting for complete)" });
    }, 30000);

    void chrome.tabs.update(tabId, { url }).catch((error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      reject(error);
    });
  });
}

async function handleReadPage({ tabId, maxLength }: TabTarget & { maxLength?: number }): Promise<string> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (maxLen: number) => {
      function buildTree(el: Element, depth = 0): string {
        if (depth > 10) {
          return "";
        }

        const tag = el.tagName?.toLowerCase();
        if (!tag) {
          return "";
        }

        if (["script", "style", "noscript", "svg", "path"].includes(tag)) {
          return "";
        }

        const parts: string[] = [];
        const role = el.getAttribute("role");
        const ariaLabel = el.getAttribute("aria-label");
        const id = el.id ? `#${el.id}` : "";
        const classes =
          el.className && typeof el.className === "string"
            ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
            : "";

        let descriptor = tag + id + classes;
        if (role) {
          descriptor += `[role=${role}]`;
        }
        if (ariaLabel) {
          descriptor += `[aria-label=\"${ariaLabel}\"]`;
        }
        if (tag === "a") {
          descriptor += `[href=\"${el.getAttribute("href") || ""}\"]`;
        }

        if (tag === "input" || tag === "textarea" || tag === "select") {
          const fieldEl = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
          descriptor += `[type=${(fieldEl as HTMLInputElement).type || "text"}][name=${fieldEl.name || ""}][value=\"${(fieldEl.value || "").slice(0, 50)}\"]`;
        }

        if (tag === "button" || tag === "a") {
          const text = el.textContent?.trim().slice(0, 80);
          if (text) {
            descriptor += ` \"${text}\"`;
          }
        }

        const indent = "  ".repeat(depth);

        if (el.children.length === 0) {
          const text = el.textContent?.trim();
          if (text && text.length > 0) {
            parts.push(`${indent}${descriptor}: ${text.slice(0, 200)}`);
          } else {
            parts.push(`${indent}${descriptor}`);
          }
        } else {
          parts.push(`${indent}${descriptor}`);
          for (const child of Array.from(el.children)) {
            const childResult = buildTree(child, depth + 1);
            if (childResult) {
              parts.push(childResult);
            }
          }
        }

        return parts.join("\n");
      }

      const tree = buildTree(document.body);
      return tree.slice(0, maxLen);
    },
    args: [maxLength || 50000],
  });

  return (result?.result as string) || "";
}

async function handleReadSelector({ tabId, selector, property }: TabTarget & { selector: string; property?: string }): Promise<unknown> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string, prop: string) => {
      const elements = document.querySelectorAll(sel);
      if (elements.length === 0) {
        return { found: 0, results: [] };
      }

      return {
        found: elements.length,
        results: Array.from(elements)
          .slice(0, 20)
          .map((el, i) => {
            const valueSource = el as HTMLElement & { value?: string };
            const value =
              prop === "value"
                ? valueSource.value || ""
                : (valueSource as unknown as Record<string, string | undefined>)[prop] || el.getAttribute(prop) || "";

            return { index: i, value };
          }),
      };
    },
    args: [selector, property || "textContent"],
  });

  return result?.result;
}

async function handleClick({ tabId, selector, index, expectedOrigin }: TabTarget & { selector: string; index?: number; expectedOrigin?: string }): Promise<unknown> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string, idx: number, origin: string | null) => {
      if (origin && location.origin !== origin) return { success: false };
      const elements = document.querySelectorAll(sel);
      if (elements.length === 0) {
        return { success: false, error: `No elements found for: ${sel}` };
      }

      const el = elements[idx || 0] as HTMLElement | undefined;
      if (!el) {
        return { success: false, error: `Index ${idx} out of range (found ${elements.length})` };
      }

      el.scrollIntoView({ block: "center" });
      el.focus();
      el.click();
      if (origin) return { success: true };
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

      return { success: true, clicked: el.tagName.toLowerCase(), text: el.textContent?.trim().slice(0, 100) };
    },
    args: [selector, index || 0, expectedOrigin ?? null],
  });

  return result?.result;
}

async function handleType({ tabId, selector, text, clear, expectedOrigin }: TabTarget & { selector: string; text: string; clear?: boolean; expectedOrigin?: string }): Promise<unknown> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string, txt: string, shouldClear: boolean, origin: string | null) => {
      if (origin && location.origin !== origin) return { success: false };
      const el = document.querySelector(sel) as
        | (HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement)
        | null;

      if (!el) {
        return { success: false, error: `Element not found: ${sel}` };
      }

      (el as HTMLElement).scrollIntoView({ block: "center" });
      (el as HTMLElement).focus();

      if (shouldClear) {
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }

      // Set value and dispatch events to trigger React/Vue/Angular bindings
      const nativeInputValueSetter =
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set ||
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;

      if (nativeInputValueSetter) {
        nativeInputValueSetter.call(el, txt);
      } else {
        el.value = txt;
      }

      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));

      if (origin) return { success: true };
      return { success: true, selector: sel, typed: txt.slice(0, 50) };
    },
    args: [selector, text, clear !== false, expectedOrigin ?? null],
  });

  return result?.result;
}

async function handleScreenshot({ tabId }: TabTarget): Promise<{ data: string }> {
  const target = { tabId };
  await chrome.debugger.attach(target, "1.3");
  try {
    return await chrome.debugger.sendCommand(target, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    }) as { data: string };
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

async function handleEvaluate({ tabId, code, timeoutMs = 25000 }: TabTarget & { code: string; timeoutMs?: number }): Promise<unknown> {

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (codeStr: string, ms: number) => {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`evaluate timed out after ${ms}ms`)), ms);
          try {
            const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as (
              arg: string
            ) => () => Promise<unknown>;
            AsyncFn(codeStr)().then(
              (v: unknown) => {
                clearTimeout(timer);
                resolve(v);
              },
              (e: unknown) => {
                clearTimeout(timer);
                reject(e instanceof Error ? e.message : String(e));
              }
            );
          } catch (e) {
            clearTimeout(timer);
            reject(e instanceof Error ? e.message : String(e));
          }
        });
      },
      args: [code, timeoutMs],
    });

    return { success: true, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: message };
  }
}

async function handleSetFileInputFiles({ tabId, selector, files }: TabTarget & { selector?: string; files: string[] }): Promise<unknown> {
  const debugTarget = { tabId };

  try {
    await chrome.debugger.detach(debugTarget);
  } catch {
    // Ignore stale debugger detach failures.
  }

  await chrome.debugger.attach(debugTarget, "1.3");
  try {
    const documentResult = await chrome.debugger.sendCommand(debugTarget, "DOM.getDocument", {});
    const queryResult = await chrome.debugger.sendCommand(debugTarget, "DOM.querySelector", {
      nodeId: (documentResult as { root: { nodeId: number } }).root.nodeId,
      selector: selector || "input[type='file']",
    });

    const nodeId = (queryResult as { nodeId?: number }).nodeId;
    if (!nodeId) {
      throw new Error(`No element found for selector: ${selector}`);
    }

    await chrome.debugger.sendCommand(debugTarget, "DOM.setFileInputFiles", {
      files,
      nodeId,
    });

    return { success: true };
  } finally {
    try {
      await chrome.debugger.detach(debugTarget);
    } catch {
      // Ignore detach errors on cleanup.
    }
  }
}

async function handleForceDetach({ tabId }: TabTarget): Promise<unknown> {
  const debugTarget = { tabId };

  try {
    await chrome.debugger.detach(debugTarget);
    return { success: true, tabId };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { success: false, error: message };
  }
}

async function handleListTabs(): Promise<unknown> {
  const tabs = await chrome.tabs.query({});
  return tabs.map((t) => ({
    id: t.id,
    title: t.title,
    url: t.url,
    active: t.active,
    windowId: t.windowId,
  }));
}

async function handleSwitchTab({ tabId }: { tabId: number }): Promise<unknown> {
  await chrome.tabs.update(tabId, { active: true });
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  return { success: true, tabId, title: tab.title, url: tab.url };
}

async function handleBringToFront({ tabId }: TabTarget): Promise<unknown> {
  const tab = await chrome.tabs.get(tabId);
  await chrome.windows.update(tab.windowId, { focused: true, state: "normal" });
  await chrome.tabs.update(tabId, { active: true });
  return { success: true, tabId, windowId: tab.windowId };
}

async function handleNewTab({ url }: { url?: string }): Promise<unknown> {
  const tab = await chrome.tabs.create({ url: url || "chrome://newtab", active: true });
  return { success: true, tabId: tab.id, url: tab.pendingUrl || tab.url };
}

async function handleCloseTab({ tabId }: TabTarget): Promise<unknown> {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.remove(tabId);
  return { success: true, tabId, title: tab.title, url: tab.url };
}

async function handlePressKey({
  tabId,
  key,
  selector,
  modifiers,
}: TabTarget & {
  key: string;
  selector?: string;
  modifiers?: KeyModifiers;
}): Promise<unknown> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (k: string, sel: string | null, mods: KeyModifiers) => {
      const target = sel ? document.querySelector(sel) : document.activeElement;
      if (!target) {
        return { success: false, error: `Target not found: ${sel || "activeElement"}` };
      }

      const eventInit: KeyboardEventInit = {
        key: k,
        code: k.length === 1 ? `Key${k.toUpperCase()}` : k,
        bubbles: true,
        cancelable: true,
        ctrlKey: mods?.ctrl || false,
        shiftKey: mods?.shift || false,
        altKey: mods?.alt || false,
        metaKey: mods?.meta || false,
      };

      target.dispatchEvent(new KeyboardEvent("keydown", eventInit));
      target.dispatchEvent(new KeyboardEvent("keypress", eventInit));
      target.dispatchEvent(new KeyboardEvent("keyup", eventInit));

      return { success: true, key: k, target: (target as HTMLElement).tagName.toLowerCase() };
    },
    args: [key, selector || null, modifiers || {}],
  });

  return result?.result;
}

async function handleWaitFor({ tabId, selector, timeout }: TabTarget & { selector: string; timeout?: number }): Promise<unknown> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel: string, ms: number) => {
      return new Promise((resolve) => {
        const existing = document.querySelector(sel);
        if (existing) {
          resolve({ found: true, waited: 0 });
          return;
        }

        const start = Date.now();
        const observer = new MutationObserver(() => {
          if (document.querySelector(sel)) {
            observer.disconnect();
            resolve({ found: true, waited: Date.now() - start });
          }
        });

        observer.observe(document.body, { childList: true, subtree: true });

        setTimeout(() => {
          observer.disconnect();
          resolve({ found: false, error: `Timeout after ${ms}ms waiting for: ${sel}` });
        }, ms);
      });
    },
    args: [selector, timeout || 10000],
  });

  return result?.result;
}

// ─── Message Handler (for popup) ─────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if ((msg as { type?: string }).type === "status") {
    sendResponse({ connected });
    return true;
  }

  return false;
});

// ─── Settings Changes (options page) ─────────────────────────

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("wsPort" in changes)) {
    return;
  }

  console.log("[chrome-bridge] Port setting changed, reconnecting...");
  // Closing triggers onclose, which schedules a reconnect using the new port.
  if (ws) {
    ws.close();
  } else {
    void connect();
  }
});

// ─── Init ────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => { void connect(); });
chrome.runtime.onStartup.addListener(() => { void connect(); });
void chrome.action.setBadgeText({ text: "" });
void connect();
