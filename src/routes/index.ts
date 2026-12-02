import type { FastifyInstance } from "fastify";
import systemRoutes from "./system.js";
import authRoutes from "./auth.js";
import usersRoutes from "./users.js";
import ksRoutes from "./ks.js";
import feedRoutes from "./feed.js";
import searchRoutes from "./search.js";
import mcpRoutes from "./mcp.js";

// All /v1 route plugins. Each route registered here must declare its zod
// schema so /docs-json stays complete (PLAN.md §7).

export function registerRoutes(app: FastifyInstance): void {
  app.register(systemRoutes, { prefix: "/v1" });
  app.register(authRoutes, { prefix: "/v1" });
  app.register(usersRoutes, { prefix: "/v1" });
  app.register(ksRoutes, { prefix: "/v1" });
  app.register(feedRoutes, { prefix: "/v1" });
  app.register(searchRoutes, { prefix: "/v1" });
  // MCP mounts at the ROOT (/mcp, PLAN.md §8) — not under /v1.
  app.register(mcpRoutes);
}

