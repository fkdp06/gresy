import type { KnowledgeSource } from "../db.js";
import { z } from "zod";

// Shared zod schemas + row -> response mapping for knowledge sources
// (PLAN.md §7 "Knowledge sources"). Same split as src/auth/serialize.ts: the
// store layer returns raw rows; plaintext API keys never leave here — only
// the masked last-4 form (§5: "NULL = use config key", key override stored
// per ks but never returned).

export const ProviderSchema = z.enum(["ollama", "openai"]);

export const KsPublicSchema = z.object({
  id: z.uuid(),
  alias: z.string(),
  description: z.string(),
  provider: ProviderSchema,
  model: z.string(),
  dim: z.number().int(),
  url: z.string(),
  /** Masked per-ks key override (last 4 chars) — null = no override, the configured key applies. */
  apiKeyMasked: z.string().nullable(),
  /** Entry (chunk) count — set by list/get, omitted at create. */
  entryCount: z.number().int().optional(),
  createdBy: z.uuid().nullable(),
  updatedBy: z.uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type KsPublic = z.infer<typeof KsPublicSchema>;

/** Mask a stored secret for responses: bullets + last 4 chars, never the value itself. */
export function maskSecret(key: string | null | undefined): string | null {
  if (!key) return null;
  const tail = key.length > 4 ? key.slice(-4) : "";
  return `••••${tail}`;
}

export function serializeKs(row: KnowledgeSource, extra: { entryCount?: number } = {}): KsPublic {
  return {
    id: row.id,
    alias: row.alias,
    description: row.description,
    provider: row.embedding_provider as KsPublic["provider"],
    model: row.embedding_model,
    dim: row.embedding_dim,
    url: row.embedding_url,
    apiKeyMasked: maskSecret(row.embedding_api_key),
    ...(extra.entryCount !== undefined ? { entryCount: extra.entryCount } : {}),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** GET /v1/ks/{alias}/stats response (§7). */
export const KsStatsSchema = z.object({
  ks: KsPublicSchema,
  chunks: z.number().int(),
  sources: z.number().int(),
  totalChars: z.number(),
  avgChars: z.number().nullable(),
  minChars: z.number().nullable(),
  maxChars: z.number().nullable(),
  firstFedAt: z.string().nullable(),
  lastFedAt: z.string().nullable(),
});
