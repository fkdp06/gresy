import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireCapability } from "../auth/guard.js";
import { embeddingRegistry } from "../config.js";

// GET /v1/models — the configured embedding-model registry as JSON (Manage
// Sources stage 1): one { name, provider, dim } per config `embeddingModels`
// entry. `name` is the LOGICAL model name (what POST /v1/ks takes as `model`,
// what ks.embedding_model stores, what MCP advertises as `[model=…]`).
//
// Pure config read — no DB access, no provider I/O — and secrets stay in
// config: url and apiKey are never included (same rule as the per-ks v3
// shapes, src/routes/ks.ts). Guarded per the matrix row "system.check"
// (admin|editor): the registry is instance configuration. Entries are sorted
// by name for a stable listing.

const ModelInfoSchema = z.object({
  name: z.string().describe("Logical model name (ks create `model`, ks.embedding_model, MCP `[model=…]`)"),
  provider: z.enum(["ollama", "openai"]).describe("Embedding provider kind"),
  dim: z.number().int().min(1).max(16000).describe("Declared embedding dimension (entry tables are vector(dim))"),
});

const ModelsResponseSchema = z.array(ModelInfoSchema);

/** Typed as FastifyPluginAsyncZod so route schemas infer types . */
const modelsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/models",
    {
      preHandler: [app.authenticate, requireCapability("system.check")],
      schema: {
        tags: ["system"],
        summary: "Configured embedding models (admin|editor — matrix)",
        description:
          "One { name, provider, dim } per config embeddingModels registry entry — the single source of truth for " +
          "embedding configuration. `name` is the logical model name (what POST /v1/ks takes as `model`). " +
          "Pure config read: no DB access, no provider I/O, and no url/apiKey fields (API keys never leave config).",
        response: { 200: ModelsResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async () => {
      const registry = embeddingRegistry();
      return Object.entries(registry)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, entry]) => ({ name, provider: entry.provider, dim: entry.dim }));
    },
  );
}

export default modelsRoutes;
