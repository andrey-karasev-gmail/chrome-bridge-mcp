import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface Vault {
  getSecret(name: string): Promise<string | null>;
}

const runFile = promisify(execFile);

function unavailable(cause: string): Vault {
  return { async getSecret() { throw new Error(`Vault unavailable: ${cause}`); } };
}

export function configureVault(env: NodeJS.ProcessEnv = process.env): Vault {
  const { CHROME_BRIDGE_VAULT = "bws", BWS_PROJECT_ID, BWS_ACCESS_TOKEN, CHROME_BRIDGE_MOCK_SECRETS } = env;
  // Keep these out of browser processes and other subprocesses launched by the bridge.
  delete env.BWS_ACCESS_TOKEN;
  delete env.CHROME_BRIDGE_MOCK_SECRETS;

  if (CHROME_BRIDGE_VAULT === "mock") {
    // Test-only. Supply synthetic values in memory through the launch environment.
    const secrets = new Map<string, string>();
    try {
      const entries: unknown = JSON.parse(CHROME_BRIDGE_MOCK_SECRETS ?? "{}");
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error();
      for (const [key, value] of Object.entries(entries)) {
        if (typeof value !== "string") throw new Error();
        secrets.set(key, value);
      }
    } catch {
      return unavailable("invalid CHROME_BRIDGE_MOCK_SECRETS JSON");
    }
    return { async getSecret(name) { return secrets.get(name) ?? null; } };
  }

  if (CHROME_BRIDGE_VAULT !== "bws") return unavailable("CHROME_BRIDGE_VAULT must be bws or mock");
  if (!BWS_PROJECT_ID || !BWS_ACCESS_TOKEN) {
    return unavailable("bws requires BWS_PROJECT_ID and BWS_ACCESS_TOKEN");
  }
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(BWS_PROJECT_ID)) {
    return unavailable("BWS_PROJECT_ID must be a UUID");
  }

  return {
    async getSecret(name) {
      let stdout: string;
      try {
        ({ stdout } = await runFile("bws", ["secret", "list", BWS_PROJECT_ID, "--output", "json"], {
          env: { ...env, BWS_ACCESS_TOKEN },
          timeout: 10000,
          windowsHide: true,
        }));
      } catch (error) {
        // CLI stderr and subprocess errors can contain sensitive output.
        const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean };
        if (code === "ENOENT") throw new Error("Vault unavailable: bws binary not found on PATH");
        if (killed) throw new Error("Vault unavailable: bws timed out");
        throw new Error("Vault unavailable: bws could not list project secrets");
      }

      let matches: { key: string; value: string }[];
      try {
        const rows: unknown = JSON.parse(stdout);
        if (!Array.isArray(rows) || rows.some(row => typeof row?.key !== "string" || typeof row?.value !== "string")) {
          throw new Error();
        }
        matches = rows.filter(row => row.key === name);
      } catch {
        throw new Error("Vault unavailable: invalid bws response");
      }
      if (matches.length > 1) throw new Error("Vault unavailable: duplicate secret name in project");
      return matches[0]?.value ?? null;
    },
  };
}
