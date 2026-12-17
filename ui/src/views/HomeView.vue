<script setup lang="ts">
// Public home page. Chat-aware (the web-chat design ), three states checked
// in order:
//
//  1. chat disabled (no `chat` section / enabled=false): the static page —
//     hero + three feature cards + tag row, exactly as before.
//  2. chat enabled + (signed in or chat.anonymousChat=true): the Pencil
//     design — a compressed hero, the chat bar (ks multi-select, question
//     textarea with counter, Send + Clear), the transcript (NEWEST on top:
//     the reply above its question) and the Knowledge sources panel (desktop
//     sm+ only; the switches share the multi-select's selection state).
//  3. chat enabled + anonymous + anonymousChat=false: the static page for
//     anonymous visitors (the header Login button stays); the chat appears
//     for signed-in users, and it re-checks itself when the caller signs out
//     (the auth store's signedOut counter).
//
// The Knowledge sources panel tracks the SESSION too: the directory (GET /mcp)
// is RBAC-aware and the chat can stay visible across sign-in/out
// (anonymousChat=true), so the token watch re-fetches it whenever the
// credential changed (the transcript resets on sign-out via the signedOut
// counter; the persisted ks selection survives and is re-validated).
//
// The visibility signal is the public GET /v1/chat/info (see apiChatInfo in
// api/client.ts): { enabled, anonymousChat } — no config leak beyond those two
// flags and no POST probe. A stale server without the route (fetch fails)
// means "no chat"; the 401/404 guards on the stream stay as a fallback.
import Button from "openvue/button";
import Card from "openvue/card";
import MultiSelect from "openvue/multiselect";
import ToggleSwitch from "openvue/toggleswitch";
import Tag from "openvue/tag";
import Textarea from "openvue/textarea";
import { useToast } from "openvue/usetoast";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import {
  ApiError,
  ChatStreamError,
  apiChatInfo,
  apiChatStream,
  apiMcpDirectory,
  type ChatDoneEvent,
  type ChatInfo,
  type McpEndpoint,
} from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const QUESTION_MAX = 1000;

/** One API call as the transcript sees it (transcript is newest first). */
interface Exchange {
  id: number;
  question: string;
  reply: string;
  ks: string[];
  /** True while the SSE stream is open for this exchange. */
  streaming: boolean;
  /** The stream is open but the first delta (or tool call) has not arrived yet. */
  waiting: boolean;
  /** Tool calls the model made (tools mode), in call order. */
  toolCalls: { name: string; ks: string | null; arguments: Record<string, unknown> }[];
  sources: { ks: string; hits: number }[];
  error: string | null;
  aborted: boolean;
}

const features = [
  {
    icon: "oi oi-database",
    title: "Postgres + pgvector",
    text: "One entry table per knowledge source; embeddings immutable per ks.",
  },
  {
    icon: "oi oi-search",
    title: "Hybrid search",
    text: "pgvector cosine ranking fused with full-text via Reciprocal Rank Fusion.",
  },
  {
    icon: "oi oi-sparkles",
    title: "MCP endpoint",
    text: "AI tools query your knowledge over /mcp — read-only and permission-scoped.",
  },
] as const;

const auth = useAuthStore();
const toast = useToast();

// ---- availability -----------------------------------------------------------

/** What GET /v1/chat/info reported (null while it runs or when it failed). */
const chatInfo = ref<ChatInfo | null>(null);
const chatInfoLoading = ref(false);

/** Signed-in callers may chat whenever the server offers it; anonymous only when anonymousChat=true. */
const chatVisible = computed(() => chatInfo.value?.enabled === true && (auth.isAuthed || chatInfo.value.anonymousChat === true));

/** The chat switched off (or became unreachable) after the page loaded. */
function chatDisabled(): void {
  chatInfo.value = { enabled: false, anonymousChat: false };
}

async function loadChatInfo(): Promise<void> {
  chatInfoLoading.value = true;
  try {
    chatInfo.value = await apiChatInfo();
  } finally {
    chatInfoLoading.value = false;
  }
}

// A sign-out drops the page back to the static state (anonymousChat=false) and
// resets the transcript; a sign-in flips it back to the chat (computed reacts).
watch(
  () => auth.signedOut,
  () => {
    resetChat();
  },
);

// ---- knowledge sources (GET /mcp) ------------------------------------------

const ksList = ref<McpEndpoint[]>([]);
/** The ks included in the chat's RAG context — the ONE selection the
 * multi-select and the panel switches are bound to. Persisted in localStorage
 * under "gresy:chat-ks" so a selection survives a page refresh (restored
 * lazily: applied when the ks list arrives, kept only for ks that still exist
 * and are reachable). */
const selectedKs = ref<string[]>(restoreSelectedKs());
const ksLoading = ref(false);

const KS_STORAGE_KEY = "gresy:chat-ks";

function restoreSelectedKs(): string[] {
  try {
    const raw = localStorage.getItem(KS_STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === "string") : [];
  } catch {
    return [];
  }
}

function persistSelectedKs(): void {
  try {
    localStorage.setItem(KS_STORAGE_KEY, JSON.stringify(selectedKs.value));
  } catch {
    /* private mode / quota — the selection just won't survive a refresh */
  }
}

/** Normalize whatever value the multi-select emitted (aliases or option
 * objects) into the alias list shared state keeps. */
function normalizeSelection(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value === null || value === undefined || value === "" ? [] : [value];
  const aliases = raw
    .map((v) => {
      if (typeof v === "string") return v;
      if (v !== null && typeof v === "object" && "alias" in v) return String((v as { alias: unknown }).alias);
      return "";
    })
    .filter((alias) => alias !== "");
  // New selections are appended (the order of Get /mcp is alias order).
  return ksList.value.map((k) => k.alias).filter((alias) => aliases.includes(alias));
}

const ksSelection = computed<string[]>({
  get: () => selectedKs.value,
  set: (value) => {
    selectedKs.value = normalizeSelection(value);
    persistSelectedKs();
  },
});

/** A panel switch: include/exclude one ks (same list the multi-select edits). */
function toggleKs(alias: string, on: boolean): void {
  if (on) {
    if (!selectedKs.value.includes(alias)) selectedKs.value = [...selectedKs.value, alias];
  } else {
    selectedKs.value = selectedKs.value.filter((a) => a !== alias);
  }
  persistSelectedKs();
}

/**
 * Panel visibility. GET /mcp 404s with `mcpDiscovery: "off"` (possibly
 * answering index.html in a dev/preview setup) — the panel is hidden and the
 * chat runs without RAG selection. A signed-in caller must never see the
 * anonymous listing: a failed authenticated fetch hides the panel instead.
 */
const panelVisible = computed(() => chatVisible.value && ksList.value.length > 0);

/** The alias links to the per-ks page only for roles that may open it
 * (ks.read: Admin/Editor/Author — mirrors the server's effectiveRoleForKs
 * from the /me snapshot; Readers and anonymous see plain text). */
function canOpenSource(alias: string): boolean {
  if (!auth.isAuthed) return false;
  if (auth.isAdmin) return true;
  return auth.permissions.some(
    (row) =>
      (row.ksId === null || (typeof row.ksAlias === "string" && row.ksAlias === alias)) &&
      (row.role === "Admin" || row.role === "Editor" || row.role === "Author"),
  );
}

/** Panel order: selected ks first, then the rest — alphabetical inside both
 * groups (the list re-sorts as toggles flip; selection state itself is the
 * ordered `selectedKs`, so the request payload is unaffected). */
const orderedKs = computed(() => {
  const selected = new Set(selectedKs.value);
  return [...ksList.value].sort((a, b) => {
    const sa = selected.has(a.alias) ? 0 : 1;
    const sb = selected.has(b.alias) ? 0 : 1;
    return sa !== sb ? sa - sb : a.alias.localeCompare(b.alias);
  });
});

/** Panel search — client-side over the already-loaded directory (26-ish rows,
 * no server round-trip needed; a server filter would lose the toggle state
 * filtering the panel already does). Filters both the alias and the
 * description, case-insensitive. */
const ksSearchVisible = ref(false);
const ksSearchQuery = ref("");
const ksSearchInput = ref<HTMLInputElement | null>(null);

/** Searched rows: the panel's own order (selected first) with a case-insensitive
 * alias/description filter layered on top. */
const searchedKs = computed(() => {
  const q = ksSearchQuery.value.trim().toLowerCase();
  if (!q) return orderedKs.value;
  return orderedKs.value.filter(
    (ks) => ks.alias.toLowerCase().includes(q) || (ks.description ?? "").toLowerCase().includes(q),
  );
});

/** Reveal the search field and focus it on the next frame (it renders in place
 * of the title). */
async function showKsSearch(): Promise<void> {
  if (ksSearchVisible.value) {
    // Toggle off: the icon is the close button while the field is open.
    ksSearchVisible.value = false;
    ksSearchQuery.value = "";
    return;
  }
  ksSearchVisible.value = true;
  await nextTick();
  ksSearchInput.value?.focus();
}

/** Clear ("x") — empty the query, refocus and (re)apply the now-empty filter
 * (i.e. the full list comes back) without closing the field. */
function clearKsSearch(): void {
  ksSearchQuery.value = "";
  ksSearchInput.value?.focus();
}

/** The credential the ks directory was last fetched with — the auth token, or
 * null for anonymous (undefined = not fetched on this mount). Stamped at the
 * top of loadKs() BEFORE its first await, so a sign-in on an
 * anonymousChat=false instance — where chatVisible and auth.token change in
 * the same flush — collapses to ONE fetch: the chatVisible watch (created
 * first, so the scheduler runs it first) calls loadKs and stamps the new
 * token before the token watch below compares. */
let ksLoadedFor: string | null | undefined = undefined;

async function loadKs(): Promise<void> {
  if (!chatVisible.value) return;
  ksLoading.value = true;
  const fetchedFor = auth.token;
  ksLoadedFor = fetchedFor;
  try {
    const res = await apiMcpDirectory(fetchedFor);
    if (auth.token !== fetchedFor) return; // session changed mid-flight
    ksList.value = res.endpoints;
    // Drop persisted selections whose ks no longer exists / is not reachable;
    // the survivors are the restored selection.
    const reachable = new Set(res.endpoints.map((k) => k.alias));
    const kept = selectedKs.value.filter((alias) => reachable.has(alias));
    if (kept.length !== selectedKs.value.length) {
      selectedKs.value = kept;
      persistSelectedKs();
    }
  } catch (err) {
    if (auth.token !== fetchedFor) return;
    ksList.value = [];
    // The directory is unreachable: keep the persisted selection (it will be
    // re-validated on the next successful load) — a chat POST answers 403 for
    // unknown aliases, same as before.
    if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 0)) {
      toast.add({ severity: "warn", summary: "Knowledge sources unavailable", detail: "The chat works without retrieval.", life: 5000 });
    }
  } finally {
    ksLoading.value = false;
  }
}

watch(chatVisible, (visible) => {
  if (visible) void loadKs();
  else {
    ksList.value = [];
    // Keep the persisted selection: a sign-out (or chat toggle-off) must not
    // wipe it — the next session restores it after re-validation.
  }
});

// The directory is RBAC-aware (GET /mcp answers per presented credential): a
// sign-in swaps the anonymous public-only listing for the caller's accessible
// ks; a sign-out drops it back. The chat can stay visible across the switch
// (chat.anonymousChat=true) — chatVisible alone does not flip on every
// instance — so watch the token and re-fetch when the credential changed since
// the last load. A session changing mid-flight is already handled inside
// loadKs (fetchedFor bail); a failed load keeps the persisted selection for
// re-validation on the next successful load.
watch(
  () => auth.token,
  () => {
    if (chatVisible.value && ksLoadedFor !== auth.token) void loadKs();
  },
);

// ---- chat bar ---------------------------------------------------------------

const question = ref("");
// The retrieval strategy is the instance's chat.mode config — not a UI toggle.
const sending = ref(false);
const transcript = ref<Exchange[]>([]);
let exchangeSeq = 0;
let activeController: AbortController | null = null;

const canSend = computed(() => chatVisible.value && !sending.value && question.value.trim() !== "");

function resetChat(): void {
  activeController?.abort();
  activeController = null;
  sending.value = false;
  transcript.value = [];
}

function onClear(): void {
  resetChat();
}

/** Conversation history for the next request (oldest first; the server keeps
 * the last chat.historyLength entries). Failed/aborted replies carry no
 * assistant turn. */
function historyFor(excludeId: number): { role: "user" | "assistant"; content: string }[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const ex of [...transcript.value].reverse()) {
    if (ex.id === excludeId) continue;
    out.push({ role: "user", content: ex.question });
    if (ex.reply !== "" && ex.error === null && !ex.aborted) out.push({ role: "assistant", content: ex.reply });
  }
  return out;
}

function errorSummary(status: number | null, fallback: string): string {
  switch (status) {
    case 401:
      return "Sign in to chat";
    case 403:
      return "Access denied";
    case 404:
      return "Chat is disabled";
    case 0:
      return "Cannot reach the server";
    default:
      return fallback;
  }
}

/** Fold the page back to the static state: the anonymous caller is not allowed to chat
 * (the server's anonymousChat flipped off mid-session, or the session was lost). */
function onAnonymousDenied(): void {
  chatDisabled();
  toast.add({
    severity: "info",
    summary: "Sign in to chat",
    detail: "This server only offers the web chat to signed-in users.",
    life: 5000,
  });
}

async function send(): Promise<void> {
  if (!canSend.value) return;
  const text = question.value.trim();
  const ks = [...selectedKs.value];
  const ex: Exchange = {
    id: ++exchangeSeq,
    question: text,
    reply: "",
    ks,
    streaming: true,
    waiting: true,
    toolCalls: [],
    sources: [],
    error: null,
    aborted: false,
  };
  // Newest on top: the new exchange sits right under the chat bar.
  transcript.value = [ex, ...transcript.value];
  question.value = "";
  sending.value = true;
  const controller = new AbortController();
  activeController = controller;

  try {
    const done: ChatDoneEvent = await apiChatStream(
      { message: text, ks, history: historyFor(ex.id) },
      {
        onSources: (ev) => {
          if (ev.ks.length === 0) return; // the empty pre-announcement
          ex.sources = ev.ks.map((k) => ({ ks: k.ks, hits: k.hits.length }));
        },
        onDelta: (chunk) => {
          ex.waiting = false;
          ex.reply += chunk;
        },
        onToolCall: (call) => {
          ex.waiting = false;
          ex.toolCalls.push({ name: call.name, ks: call.ks, arguments: call.arguments });
        },
      },
      { token: auth.token, signal: controller.signal },
    );
    ex.streaming = done.status === "done";
    ex.waiting = false;
    if (ex.reply.trim() === "") ex.reply = "(The model returned an empty answer.)";
  } catch (err) {
    ex.aborted = controller.signal.aborted;
    ex.streaming = false;
    ex.waiting = false;
    if (ex.aborted) {
      // The Clear button stopped this answer — nothing to report.
      return;
    }
    if (err instanceof ApiError) {
      if (err.status === 401 && !auth.isAuthed) {
        ex.error = err.message;
        onAnonymousDenied();
      } else if (err.status === 404) {
        chatDisabled();
        ex.error = err.message;
        toast.add({ severity: "warn", summary: "Chat is disabled", detail: err.message, life: 5000 });
      } else {
        ex.error = err.message;
        toast.add({ severity: "error", summary: errorSummary(err.status, "Chat failed"), detail: err.message, life: 5000 });
      }
    } else if (err instanceof ChatStreamError) {
      ex.error = err.message;
      toast.add({ severity: "error", summary: errorSummary(err.status, "Chat failed"), detail: err.message, life: 5000 });
    } else if (!controller.signal.aborted) {
      ex.error = "The answer stream failed";
      toast.add({ severity: "error", summary: "Chat failed", detail: ex.error, life: 5000 });
    }
  } finally {
    if (activeController === controller) {
      activeController = null;
      sending.value = false;
    }
    await nextTick();
  }
}

/** Shift+Enter sends; Enter is a newline (the textarea stays multi-line). */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}

/** Tool call activity line, e.g. `search · query "…"`. */
function toolLabel(call: { name: string; arguments: Record<string, unknown> }): string {
  const sep = call.name.indexOf("__");
  const op = sep > 0 ? call.name.slice(0, sep) : call.name;
  const ks = sep > 0 ? call.name.slice(sep + 2) : "";
  const arg =
    typeof call.arguments.query === "string"
      ? `“${call.arguments.query}”`
      : call.arguments.id !== undefined
        ? `#${String(call.arguments.id)}`
        : "";
  return `${ks ? `${ks}: ` : ""}${op}${arg ? ` · ${arg}` : ""}`;
}

// ---- knowledge sources panel: MCP URL copy ---------------------------------

const copiedAlias = ref<string | null>(null);

async function copyUrl(endpoint: McpEndpoint): Promise<void> {
  const absolute = endpoint.url.startsWith("http") ? endpoint.url : `${window.location.origin}${endpoint.url}`;
  try {
    await navigator.clipboard.writeText(absolute);
    copiedAlias.value = endpoint.alias;
    toast.add({ severity: "success", summary: "MCP endpoint copied", detail: absolute, life: 3000 });
    window.setTimeout(() => {
      if (copiedAlias.value === endpoint.alias) copiedAlias.value = null;
    }, 2000);
  } catch {
    toast.add({ severity: "error", summary: "Copy failed", detail: absolute, life: 5000 });
  }
}

// ---- lifecycle --------------------------------------------------------------

onMounted(() => {
  void loadChatInfo();
});

onBeforeUnmount(() => {
  activeController?.abort();
});
</script>

<template>
  <template v-if="chatVisible">
    <!-- Chat state (Pencil design): compressed hero, chat bar, transcript,
         Knowledge sources panel (stacked below on mobile, side column on lg+). -->
    <section class="app-container pt-4 pb-4 sm:pt-6">
      <div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div class="min-w-0">
          <!-- compressed hero: logo, title and slogan share ONE row so the chat
               bar sits higher and the transcript below keeps the room -->
          <div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 pb-3 text-center">
            <img src="/images/logo.png" alt="" class="w-9 sm:w-10" />
            <h1 class="text-xl sm:text-2xl font-bold" style="color: var(--p-text-color)">gresy</h1>
            <p class="text-sm sm:text-base font-medium" style="color: var(--p-primary-color)">
              From raw docs to refined answers
            </p>
          </div>

          <!-- chat bar -->
          <form class="flex flex-col gap-2" @submit.prevent="send">
            <div class="flex flex-wrap items-center gap-2">
              <MultiSelect
                v-model="ksSelection"
                :options="ksList"
                option-label="alias"
                option-value="alias"
                display="chip"
                :filter="ksList.length > 6"
                filter-placeholder="Filter knowledge sources"
                :placeholder="ksList.length === 0 ? 'No knowledge sources' : 'Knowledge sources'"
                :max-selected-labels="6"
                :disabled="sending || ksList.length === 0"
                size="small"
                class="w-full sm:w-72"
                aria-label="Knowledge sources included in the chat context"
              />
            </div>

            <div class="flex items-start gap-2">
              <div class="min-w-0 flex-1">
                <!-- Vertical-only resize, capped at 400px (the corner handle stays). -->
                <Textarea
                  v-model="question"
                  :maxlength="QUESTION_MAX"
                  rows="3"
                  fluid
                  resize
                  class="chat-question"
                  placeholder="Ask your knowledge sources a question… (Shift+Enter to send, Enter for a new line)"
                  aria-label="Question"
                  @keydown="onKeydown"
                />
                <div class="text-right text-xs mt-1 tabular-nums" style="color: var(--p-text-muted-color)">
                  {{ question.length }} / {{ QUESTION_MAX }}
                </div>
              </div>
              <div class="flex flex-col gap-2">
                <Button
                  type="submit"
                  icon="oi oi-send"
                  severity="primary"
                  :loading="sending"
                  :disabled="!canSend"
                  aria-label="Send question"
                />
                <Button
                  type="button"
                  icon="oi oi-eraser"
                  severity="secondary"
                  outlined
                  :disabled="transcript.length === 0"
                  aria-label="Clear transcript"
                  @click="onClear"
                />
              </div>
            </div>
          </form>

          <!-- transcript — NEWEST ON TOP: the reply above its question -->
          <div class="mt-6 flex flex-col gap-6" role="log" aria-live="polite" aria-label="Chat transcript">
            <div v-for="ex in transcript" :key="ex.id" class="flex flex-col gap-2">
              <!-- reply (assistant) — theme surface + text tokens so dark mode stays readable -->
              <div
                class="rounded-lg border-1 border-solid px-3 py-2"
                style="background: var(--p-content-background); border-color: var(--p-content-border-color); color: var(--p-text-color)"
              >
                <div class="flex items-center gap-2 text-sm font-medium" style="color: var(--p-primary-color)">
                  <i class="oi oi-check-circle" aria-hidden="true"></i>
                  <span>Reply</span>
                  <Tag v-if="ex.aborted" value="cancelled" severity="secondary" rounded />
                </div>

                <div
                  v-if="ex.waiting"
                  class="mt-2 inline-flex items-center gap-2 text-sm"
                  style="color: var(--p-text-muted-color)"
                  aria-live="polite"
                >
                  <i class="oi oi-spinner oi-spin" aria-hidden="true"></i>
                  <span>{{ ex.ks.length > 0 ? "Searching the knowledge sources…" : "Thinking…" }}</span>
                </div>

                <p v-if="ex.reply" class="mt-2 text-sm whitespace-pre-wrap break-words" style="color: var(--p-text-color)">{{ ex.reply }}</p>

                <div v-if="ex.sources.length > 0" class="mt-2 flex flex-wrap items-center gap-1">
                  <Tag
                    v-for="s in ex.sources"
                    :key="s.ks"
                    :value="`${s.ks} · ${s.hits} hit${s.hits === 1 ? '' : 's'}`"
                    severity="secondary"
                    rounded
                  />
                </div>

                <ul v-if="ex.toolCalls.length > 0" class="tool-activity mt-2 flex flex-col gap-1 text-xs" aria-label="Tool activity">
                  <li
                    v-for="(call, i) in ex.toolCalls"
                    :key="`${call.name}-${i}`"
                    class="inline-flex items-center gap-2 font-mono"
                    style="color: var(--p-text-muted-color)"
                  >
                    <i class="oi oi-search" aria-hidden="true"></i>
                    <span class="truncate">{{ toolLabel(call) }}</span>
                  </li>
                </ul>

                <p v-if="ex.error" class="mt-2 flex items-start gap-2 text-sm" style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400, var(--p-text-color)))">
                  <i class="oi oi-exclamation-circle mt-0.5" aria-hidden="true"></i>
                  <span>{{ ex.error }}</span>
                </p>
              </div>

              <!-- question (user) — theme surface + text tokens so dark mode stays readable -->
              <div class="flex justify-end">
                <div
                  class="sm:ml-[18%] rounded-lg border-1 border-solid px-3 py-2"
                  style="background: var(--p-content-background); border-color: var(--p-content-border-color); color: var(--p-text-color)"
                >
                  <div class="flex items-center gap-2 text-sm font-medium" style="color: var(--p-primary-color)">
                    <i class="oi oi-comment" aria-hidden="true"></i>
                    <span>Question</span>
                    <Tag v-if="ex.ks.length > 0" :value="ex.ks.join(', ')" severity="secondary" rounded />
                  </div>
                  <p class="mt-1 text-sm whitespace-pre-wrap break-words" style="color: var(--p-text-color)">{{ ex.question }}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Knowledge sources panel — full width below the chat bar on mobile,
             right column on lg+. -->
        <aside v-if="panelVisible" class="min-w-0">
          <Card>
            <template #title>
              <div v-if="!ksSearchVisible" class="flex items-center justify-between gap-2">
                <span class="text-base">Knowledge sources</span>
                <Button
                  type="button"
                  text
                  rounded
                  size="small"
                  icon="oi oi-search"
                  aria-label="Search knowledge sources"
                  @click="showKsSearch"
                />
              </div>
              <span
                v-else
                class="flex items-center gap-2 rounded border-1 border-solid px-2 py-1"
                style="border-color: var(--p-primary-color)"
              >
                <i class="oi oi-search text-sm" style="color: var(--p-text-muted-color)" aria-hidden="true" />
                <input
                  ref="ksSearchInput"
                  v-model="ksSearchQuery"
                  type="text"
                  class="ks-search-input flex-1"
                  aria-label="Filter knowledge sources"
                  placeholder="Filter by alias or description"
                />
                <Button
                  type="button"
                  text
                  rounded
                  size="small"
                  icon="oi oi-times"
                  aria-label="Clear the knowledge sources filter"
                  @click="clearKsSearch"
                />
              </span>
            </template>
            <template #content>
              <p v-if="ksList.length === 0" class="text-sm" style="color: var(--p-text-muted-color)">
                No knowledge sources are available to you.
              </p>
              <ul v-else class="ks-list ks-list-scroll flex flex-col">
                <li v-for="ks in searchedKs" :key="ks.alias" class="flex flex-col gap-1 py-3">
                  <div class="flex items-center gap-2">
                    <ToggleSwitch
                      :model-value="selectedKs.includes(ks.alias)"
                      :disabled="sending"
                      :aria-label="`Include ${ks.alias} in the chat context`"
                      @update:model-value="(v: boolean) => toggleKs(ks.alias, v === true)"
                    />
                    <!-- Alias links to the source page only for ks.read roles
                         (Admin/Editor/Author); Readers and anonymous see text. -->
                    <RouterLink
                      v-if="canOpenSource(ks.alias)"
                      :to="`/sources/${ks.alias}`"
                      class="font-mono text-sm font-medium"
                      >{{ ks.alias }}</RouterLink
                    >
                    <span v-else class="font-mono text-sm font-medium">{{ ks.alias }}</span>
                    <Tag v-if="ks.isPublic" value="public" severity="secondary" rounded />
                  </div>
                  <p class="text-xs break-words" style="color: var(--p-text-muted-color)">
                    {{ ks.description || "No description" }}
                  </p>
                  <div class="flex items-center gap-1">
                    <span class="text-xs" style="color: var(--p-text-muted-color)">MCP:</span>
                    <code
                      class="truncate text-xs px-1 rounded font-mono"
                      style="background: var(--p-content-hover-background); color: var(--p-primary-color)"
                      >{{ ks.url }}</code
                    >
                    <Button
                      type="button"
                      text
                      rounded
                      size="small"
                      :icon="copiedAlias === ks.alias ? 'oi oi-check' : 'oi oi-copy'"
                      :aria-label="`Copy MCP endpoint for ${ks.alias}`"
                      @click="copyUrl(ks)"
                    />
                  </div>
                </li>
              </ul>
            </template>
          </Card>
        </aside>
      </div>
    </section>
  </template>

  <template v-else>
    <!-- Static state: chat disabled, or an anonymous visitor on a sign-in-only
         server. Unchanged from before the chat existed. -->
    <section class="app-container flex flex-col items-center text-center py-6 sm:py-12">
      <img src="/images/logo.png" alt="" class="w-28 sm:w-36" />

      <h1 class="mt-6 text-4xl sm:text-5xl font-bold" style="color: var(--p-text-color)">gresy</h1>
      <p class="mt-3 text-lg sm:text-xl font-medium" style="color: var(--p-primary-color)">
        From raw docs to refined answers
      </p>
      <p class="mt-4 max-w-2xl text-base sm:text-lg" style="color: var(--p-text-muted-color)">
        A Postgres-backed knowledge source server with a web API and an MCP endpoint — feed documents,
        search everywhere, serve your AI tools. Entirely local.
      </p>
    </section>

    <section class="app-container pb-6 sm:pb-12">
      <div class="grid gap-4 sm:grid-cols-3">
        <Card v-for="f in features" :key="f.title">
          <template #title>
            <span class="inline-flex items-center gap-2 text-base">
              <i :class="f.icon" aria-hidden="true" style="color: var(--p-primary-color)"></i>
              {{ f.title }}
            </span>
          </template>
          <template #content>
            <p class="text-sm" style="color: var(--p-text-muted-color)">{{ f.text }}</p>
          </template>
        </Card>
      </div>

      <div class="mt-8 flex flex-wrap items-center justify-center gap-2">
        <Tag value="REST /v1" severity="secondary" rounded />
        <Tag value="MCP /mcp" severity="secondary" rounded />
        <Tag value="Swagger /docs" severity="secondary" rounded />
        <Tag value="Postgres + pgvector" severity="secondary" rounded />
      </div>
    </section>
  </template>
</template>
