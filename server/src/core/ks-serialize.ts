import type { KnowledgeSource } from "../db.js";
import { z } from "zod";

// Shared zod schemas + row -> response mapping for knowledge sources
// . v3: the embedding model registry lives in
// config (embeddingModels, keyed by logical model name) — responses carry the
// ks's stamped model + dim only; provider/url/key details are never per-ks
// and are never returned.

export const ProviderSchema = z.enum(["ollama", "openai"]);

export const KsPublicSchema = z.object({
  id: z.uuid(),
  alias: z.string(),
  description: z.string(),
  /**
   * AI guidance appended after the computed default in the MCP initialize
   * `instructions` when non-empty ("" = the default template only, which
   * includes `description`).
   */
  instructions: z.string(),
  /** : true = served on /mcp + /mcp/ks/{alias} without authentication. */
  isPublic: z.boolean(),
  /** LOGICAL embedding model name — a key of the config embeddingModels registry. */
  model: z.string(),
  /** Embedding dimension the entry table is physically vector(dim). */
  dim: z.number().int(),
  /** Entry (chunk) count — set by list/get, omitted at create. */
  entryCount: z.number().int().optional(),
  createdBy: z.uuid().nullable(),
  updatedBy: z.uuid().nullable(),
  /**
   * Actor display names — resolved by the list/get/stats handlers only
   * (absent = not resolved: create/update/rename responses, or a user row
   * that no longer exists). fullName mirrors {SCHEMA}.users.full_name
   * ('' = none set).
   */
  createdByName: z.string().nullish(),
  createdByFullName: z.string().nullish(),
  updatedByName: z.string().nullish(),
  updatedByFullName: z.string().nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type KsPublic = z.infer<typeof KsPublicSchema>;

/** Actor display names resolved from {SCHEMA}.users (see resolveActors in ks-store). */
export interface ActorName {
  username: string;
  fullName: string;
}

export function serializeKs(
  row: KnowledgeSource,
  extra: { entryCount?: number; actors?: Map<string, ActorName> } = {},
): KsPublic {
  const createdActor = row.created_by ? extra.actors?.get(row.created_by) : undefined;
  const updatedActor = row.updated_by ? extra.actors?.get(row.updated_by) : undefined;
  return {
    id: row.id,
    alias: row.alias,
    description: row.description,
    instructions: row.instructions,
    isPublic: row.is_public,
    model: row.embedding_model,
    dim: row.embedding_dim,
    ...(extra.entryCount !== undefined ? { entryCount: extra.entryCount } : {}),
    ...(createdActor ? { createdByName: createdActor.username, createdByFullName: createdActor.fullName } : {}),
    ...(updatedActor ? { updatedByName: updatedActor.username, updatedByFullName: updatedActor.fullName } : {}),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** GET /v1/ks/{alias}/stats response . */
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
