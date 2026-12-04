import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Vault } from "./vault.js";

const siteConfig = z.object({
  url: z.url(),
  usernameSelector: z.string().min(1),
  passwordSelector: z.string().min(1),
  submitSelector: z.string().min(1),
  successSelector: z.string().min(1),
}).strict();

type PageCommand = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

export function configureLogin(vault: Vault, json = process.env.CHROME_BRIDGE_LOGIN_SITES ?? "{}") {
  const sites = new Map<string, z.infer<typeof siteConfig>>();
  let invalidConfig = false;
  try {
    const entries = z.record(z.string(), siteConfig).parse(JSON.parse(json));
    for (const [site, config] of Object.entries(entries)) {
      const url = new URL(config.url);
      const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
      if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
        throw new Error();
      }
      sites.set(site, config);
    }
  } catch {
    invalidConfig = true;
  }

  return async (site: string, page: PageCommand) => {
    if (invalidConfig) throw new Error("Invalid CHROME_BRIDGE_LOGIN_SITES configuration");
    const config = sites.get(site);
    if (!config) throw new Error(`Unknown login site: ${JSON.stringify(site)}`);

    const [username, password] = await Promise.all([
      vault.getSecret(`${site}.username`),
      vault.getSecret(`${site}.password`),
    ]);
    if (!username || !password) throw new Error("Vault credentials are missing for the configured login site");

    const expectedOrigin = new URL(config.url).origin;
    const step = async (method: string, params: Record<string, unknown>) => {
      const result = await page(method, params) as { success?: boolean } | undefined;
      if (result?.success !== true) throw new Error();
    };

    let attemptedFill = false;
    const discardForm = async () => {
      if (attemptedFill) await page("navigate", { url: "about:blank" }, 3000).catch(() => {});
    };

    try {
      await step("navigate", { url: config.url });
      for (const [selector, text] of [[config.usernameSelector, username], [config.passwordSelector, password]]) {
        attemptedFill = true;
        await step("type", { selector, text, clear: true, expectedOrigin });
      }
      await step("click", { selector: config.submitSelector, expectedOrigin });

      // A form submission can destroy the old page while its replacement loads.
      const deadline = Date.now() + 8000;
      do {
        const result = await page("waitFor", { selector: config.successSelector, timeout: 250 }, 1000)
          .catch(() => undefined) as { found?: boolean } | undefined;
        if (result?.found === true) return { ok: true };
        await delay(100);
      } while (Date.now() < deadline);
      await discardForm();
      return { ok: false, error: "Login success marker did not appear" };
    } catch {
      await discardForm();
      // Browser responses and errors can contain form values or page-supplied text.
      return { ok: false, error: "Browser login could not complete" };
    }
  };
}
