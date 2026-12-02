import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// Tiny mock-HTTP helper for provider unit tests (vitest can spin a local
// http server — PLAN.md §13). Collects every request (method, url, headers,
// parsed JSON body) and hands each one to the respond callback.

export interface MockRequest {
  method?: string;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface MockServer {
  url: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

export function startMockHttp(
  respond: (req: MockRequest, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: unknown) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        /* keep raw text */
      }
      const entry: MockRequest = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      respond(entry, res);
    });
    // hanging handlers (timeout tests) must not block close()
    req.on("error", () => {});
    req.on("close", () => {
      if (!res.writableEnded) res.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/** A port that refuses connections (opened once, then released). */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return addr.port;
}
