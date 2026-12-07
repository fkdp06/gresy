import type { FastifyInstance } from "fastify";
import systemRoutes from "./system.js";
import modelsRoutes from "./models.js";
import authRoutes from "./auth.js";
import usersRoutes from "./users.js";
import ksRoutes from "./ks.js";
import feedRoutes from "./feed.js";
import searchRoutes from "./search.js";
import mcpRoutes from "./mcp.js";
import chatRoutes from "./chat.js";

// All /v1 route plugins. Each route registered here must declare its zod
// schema so /docs-json stays complete.

export function registerRoutes(app: FastifyInstance): void {
  app.register(systemRoutes, { prefix: "/v1" });
  // Embedding-model registry as JSON (Manage Sources stage 1): GET /v1/models.
  app.register(modelsRoutes, { prefix: "/v1" });
  app.register(authRoutes, { prefix: "/v1" });
  app.register(usersRoutes, { prefix: "/v1" });
  app.register(ksRoutes, { prefix: "/v1" });
  app.register(feedRoutes, { prefix: "/v1" });
  app.register(searchRoutes, { prefix: "/v1" });
 // Web chat : POST /v1/chat/stream, SSE. Gated by
  // the `chat` config section (404 when off).
  app.register(chatRoutes, { prefix: "/v1" });
  // MCP mounts at the ROOT (mcp/ks/{alias}) — not under /v1.
  // Every knowledge source has its own endpoint; the bare /mcp paths (GET
  // /mcp, /mcp/, /mcp/ks) are a read-only discovery directory.
  app.register(mcpRoutes);
}

