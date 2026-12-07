import type { ChatModel } from "../config.js";

// ---- chat LLM access --------------------------------------------------------

/**
 * Provider conventions for the chat model (README "chat" config — same shape
 * as an embeddingModels entry, without dim):
 *   ollama -> {url}/api/chat, no auth header
 *   openai -> {url}/chat/completions, Authorization: Bearer <apiKey>
 * The apiKey is never logged; this helper only builds the wire request.
 */
export interface ChatEndpoint {
  provider: ChatModel["provider"];
  /** Full completion URL (provider base URL + route). */
  url: string;
  /** Bearer key for openai; "" for ollama (no auth header). */
  apiKey: string;
  /** Provider-side model name (chat.chatModel.model is required). */
  model: string;
}

/** Resolve the provider endpoint + auth for one chat completion call. */
export function resolveChatModel(entry: ChatModel): ChatEndpoint {
  return {
    provider: entry.provider,
    url: entry.provider === "ollama" ? `${entry.url}/api/chat` : `${entry.url}/chat/completions`,
    apiKey: entry.provider === "openai" ? entry.apiKey : "",
    model: entry.model,
  };
}
