import net from "node:net";
import { getPool } from "./db.js";

// Host bind / fallback logic copied from http.ts (re-diffable,
// ): probe-bind the preferred host, fall back to 0.0.0.0 with a
// warning when IPv6 is unavailable.

export const DUAL_STACK_HOST = "::";

function canBindHost(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, host, () => {
      probe.close(() => resolve(true));
    });
  });
}

export async function resolveHttpHost(
  preferred: string,
  warn: (message: string) => void = console.error,
): Promise<string> {
  if (await canBindHost(preferred)) {
    return preferred;
  }
  warn(
    `gresy: cannot bind ${preferred} (IPv6 unavailable?); falling back to 0.0.0.0 (IPv4 only)`,
  );
  return "0.0.0.0";
}

export function dbPool() {
  return getPool();
}

