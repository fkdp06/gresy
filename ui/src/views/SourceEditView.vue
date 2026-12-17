<script setup lang="ts">
// One knowledge source (/sources/:alias) — stage 3 of Manage Sources, three
// tabs modeled on ProfileView.vue:
//   Overview  — details + content statistics (GET /ks/{alias}/stats), the
//               description / AI-guidance / visibility edit form (every
//               Editor with access may edit) and the Admin-only danger zone
//               (delete the ks + its entry table).
//   Feeding   — file / URL / paste-text forms (POST /ks/{alias}/feed/*), a
//               polled job progress panel (GET /feeds/{jobId} every 2 s while
//               running, 15 min safety cap) and the ks's recent jobs (GET
//               /feeds filtered client-side to this alias).
//   Documents — the ingested sources (GET /ks/{alias}/sources, lazy-loaded on
//               first activation) with a per-document delete (POST
//               /ks/{alias}/prune by sourceName).
// An unknown alias (404 from apiGetKs) shows "not found" + a back link.
// Editors may edit/feed/prune; deleting the ks is Admin-only — for Editors the
// button renders disabled inside a tooltip span (the SourcesView pattern).
import Accordion from "openvue/accordion";
import AccordionContent from "openvue/accordioncontent";
import AccordionHeader from "openvue/accordionheader";
import AccordionPanel from "openvue/accordionpanel";
import Badge from "openvue/badge";
import Button from "openvue/button";
import Card from "openvue/card";
import Column from "openvue/column";
import DataTable from "openvue/datatable";
import InputNumber from "openvue/inputnumber";
import InputText from "openvue/inputtext";
import ProgressBar from "openvue/progressbar";
import Select from "openvue/select";
import Tab from "openvue/tab";
import TabList from "openvue/tablist";
import TabPanel from "openvue/tabpanel";
import TabPanels from "openvue/tabpanels";
import Tabs from "openvue/tabs";
import Tag from "openvue/tag";
import Textarea from "openvue/textarea";
import ToggleSwitch from "openvue/toggleswitch";
import { useConfirm } from "openvue/useconfirm";
import { useToast } from "openvue/usetoast";
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import {
  ApiError,
  apiDeleteKs,
  apiFeedFile,
  apiFeedText,
  apiFeedUrl,
  apiGetFeedJob,
  apiGetKs,
  apiGetKsSources,
  apiGetKsStats,
  apiListFeedJobs,
  apiPruneSource,
  apiUpdateKs,
  type FeedCrawler,
  type FeedJob,
  type FeedUrlBody,
  type KsPublic,
  type KsSourceRow,
  type KsStats,
} from "@/api/client";
import FieldTooltip from "@/components/FieldTooltip.vue";
import FileDropZone from "@/components/FileDropZone.vue";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToast();
const confirm = useConfirm();

const ADMIN_ONLY_HINT = "Admin only";
const DESCRIPTION_MAX = 2000;
const INSTRUCTIONS_MAX = 4000;

const alias = computed(() => String(route.params.alias ?? ""));
const activeTab = ref<"overview" | "feeding" | "documents">("overview");
/** The Feeding tab's inner tabs. All four panels stay rendered (v-show, no
 * lazy unmounting — openvue TabPanel keeps inactive content in the DOM), so
 * the three feed forms and the job panel never lose state while switching. */
const feedingTab = ref<"file" | "url" | "text" | "jobs">("file");

const ks = ref<KsPublic | null>(null);
const stats = ref<KsStats | null>(null);
const loading = ref(false);
const notFound = ref(false);

/** Editor rights on this ks (Admin short-circuits; otherwise a global or
 * alias-scoped Admin/Editor row from the /me snapshot — same shape as the
 * home panel's canOpenSource). */
const canEditKs = computed(() => {
  if (auth.isAdmin) return true;
  return auth.permissions.some(
    (row) =>
      (row.ksId === null || (typeof row.ksAlias === "string" && row.ksAlias === alias.value)) &&
      (row.role === "Admin" || row.role === "Editor"),
  );
});

/** Authors cannot pass the /sources list guard — their back button goes home. */
const backTarget = computed(() =>
  auth.roles.includes("Admin") || auth.roles.includes("Editor") ? "/sources" : "/",
);

// ---- shared helpers ---------------------------------------------------------------

function failToast(summary: string, err: unknown): void {
  const message = err instanceof ApiError ? err.message : "Request failed";
  toast.add({ severity: "error", summary, detail: message, life: 5000 });
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

/** Created/Updated by: "username (FullName)" when resolved, short UUID otherwise. */
function formatActor(id: string | null, username?: string | null, fullName?: string | null): string {
  if (id && username) return fullName ? `${username} (${fullName})` : username;
  return shortId(id);
}

/** UUID short form (first 8 chars) — the fallback when an actor name is not resolved. */
function shortId(id: string | null): string {
  return id ? id.slice(0, 8) : "—";
}

/** 823 / 12.3k / 1.2M char counts; null → "—". */
function formatChars(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  // Integers only — 5.2k reads better than 862.1666666666666.
  const whole = Math.round(n);
  if (whole >= 1_000_000) return `${(whole / 1_000_000).toFixed(1)}M`;
  if (whole >= 1_000) return `${(whole / 1_000).toFixed(1)}k`;
  return String(whole);
}

/** ~45s / ~2 min / ~1.3 h remaining. */
function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `~${Math.round(seconds)}s remaining`;
  if (seconds < 3600) return `~${Math.ceil(seconds / 60)} min remaining`;
  return `~${(seconds / 3600).toFixed(1)} h remaining`;
}

/** Tag severity for job/job-item status: running=info, done=success, failed=danger.
 * Tag's red severity is "danger" — PrimeVue tags have no "error" class, so
 * severity="error" silently falls back to the primary (green) color. */
function jobSeverity(status: "running" | "done" | "failed"): "info" | "success" | "danger" {
  if (status === "done") return "success";
  if (status === "failed") return "danger";
  return "info";
}

// ---- loading ----------------------------------------------------------------------

async function load(): Promise<void> {
  if (!auth.token) return;
  loading.value = true;
  notFound.value = false;
  try {
    ks.value = await apiGetKs(auth.token, alias.value);
  } catch (err) {
    loading.value = false;
    // 403 too: a stale /me snapshot or hand-typed URL for a ks the user
    // cannot read — same "not found" answer as 404, no error toast.
    if (err instanceof ApiError && (err.status === 404 || err.status === 403)) notFound.value = true;
    else failToast("Loading the source failed", err);
    return;
  }
  try {
    stats.value = await apiGetKsStats(auth.token, alias.value);
  } catch (err) {
    failToast("Loading the statistics failed", err);
  } finally {
    loading.value = false;
  }
  prefillForm();
}

onMounted(() => void load());

// ---- overview: edit form ----------------------------------------------------------

const editDescription = ref("");
const editInstructions = ref("");
const editIsPublic = ref(false);
const saveBusy = ref(false);

function prefillForm(): void {
  const k = ks.value;
  if (!k) return;
  editDescription.value = k.description;
  editInstructions.value = k.instructions;
  editIsPublic.value = k.isPublic;
}

const editDirty = computed(() => {
  const k = ks.value;
  if (!k) return false;
  return (
    editDescription.value !== k.description ||
    editInstructions.value !== k.instructions ||
    editIsPublic.value !== k.isPublic
  );
});

async function saveEdit(): Promise<void> {
  if (saveBusy.value || !auth.token || !ks.value || !editDirty.value) return;
  saveBusy.value = true;
  try {
    const saved = await apiUpdateKs(auth.token, ks.value.alias, {
      description: editDescription.value,
      instructions: editInstructions.value,
      isPublic: editIsPublic.value,
    });
    ks.value = saved; // the response IS the refreshed details
    prefillForm();
    toast.add({
      severity: "success",
      summary: "Source saved",
      detail: `${saved.alias} — description, instructions and visibility are updated.`,
      life: 5000,
    });
  } catch (err) {
    failToast("Saving the source failed", err);
  } finally {
    saveBusy.value = false;
  }
}

// ---- overview: danger zone (Admin only) -------------------------------------------

const removing = ref(false);

function removeKs(event: Event): void {
  const current = ks.value;
  if (!auth.isAdmin || !current) return;
  confirm.require({
    target: event.currentTarget as HTMLElement,
    header: "Delete knowledge source",
    message: `Delete “${current.alias}”? The entry table with every chunk is dropped and the MCP endpoint /mcp/ks/${current.alias} disappears. This cannot be undone from the UI.`,
    icon: "oi oi-exclamation-triangle",
    rejectProps: { label: "Cancel", severity: "secondary", outlined: true },
    acceptProps: { label: "Delete", severity: "danger" },
    accept: async () => {
      if (!auth.token || removing.value || !ks.value) return;
      removing.value = true;
      try {
        await apiDeleteKs(auth.token, ks.value.alias);
        stopPolling();
        toast.add({ severity: "success", summary: "Source deleted", detail: `${ks.value.alias} and its entry table are gone.`, life: 5000 });
        void router.replace("/sources");
      } catch (err) {
        failToast("Deleting the source failed", err);
      } finally {
        removing.value = false;
      }
    },
  });
}

// ---- feeding: shared parsing helpers ----------------------------------------------

/** "a, b, c" → ["a","b","c"]; empty → undefined. */
function parseTags(raw: string): string[] | undefined {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/** undefined = empty (omit the field); null = invalid (toast shown, abort the submit). */
function parseMetadataField(raw: string): Record<string, string> | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const out: Record<string, string> = {};
  for (const pair of trimmed.split(",")) {
    const item = pair.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) {
      toast.add({
        severity: "error",
        summary: "Invalid metadata",
        detail: `Expected k=v pairs separated by commas, got “${item.slice(0, 50)}”.`,
        life: 5000,
      });
      return null;
    }
    out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Cleared InputNumber → undefined (field omitted, server default applies). */
function intOrNull(v: number | null): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

// ---- feeding: the three forms -----------------------------------------------------

interface FeedFormBase {
  title: string;
  sourceName: string;
  tags: string;
  metadata: string;
  replace: boolean;
  skipExisting: boolean;
  dryRun: boolean;
  failOnSkip: boolean;
  chunkSize: number | null;
  overlap: number | null;
  batchSize: number | null;
}

function feedFormBase(): FeedFormBase {
  return {
    title: "",
    sourceName: "",
    tags: "",
    metadata: "",
    replace: false,
    skipExisting: false,
    dryRun: false,
    failOnSkip: false,
    chunkSize: null,
    overlap: null,
    batchSize: null,
  };
}

const fileForm = reactive({ ...feedFormBase(), files: [] as File[], tagsFromPath: false });
const urlForm = reactive({
  ...feedFormBase(),
  url: "",
  crawler: "auto" as FeedCrawler,
  sitemap: "auto",
  maxPages: null as number | null,
  depth: null as number | null,
  crawlDelay: null as number | null,
  urlFilter: "",
  htmlFilter: "",
  filePassword: "",
});
/** A ref, not reactive: three sibling reactive() forms trip a vue-tsc 3.3.14
 * binding-flag bug ("Property 'value' does not exist") for the last one —
 * the template auto-unwraps the ref, so this stays invisible in the markup. */
const pasteForm = ref({ ...feedFormBase(), text: "" });

const CRAWLER_OPTIONS: FeedCrawler[] = ["auto", "crawlee", "playwright", "puppeteer"];
const SITEMAP_OPTIONS = ["auto", "sitemap-only", "robots-only", "html-only"];

/** Hidden picker — the button opens it; the input stays display:none so no
 * native text box shows next to the styled choice. */
const fileInputEl = ref<HTMLInputElement | null>(null);
const fileBusy = ref(false);
const urlBusy = ref(false);
const textBusy = ref(false);

/** Displayed names — a plain computed so the template never narrows a form
 * binding (v-if="fileForm.files.length" would put fileForm into vue-tsc's
 * dotValueBindings and mis-type every other access of it). */
const fileNames = computed(() => fileForm.files.map((f) => f.name));

/** The hidden input + the drop zone both funnel here. Duplicates (same name)
 * are ignored — the server rejects duplicate names, so a re-drop of an
 * already-listed file is a no-op rather than a guaranteed 400. */
function addFiles(files: File[]): void {
  if (files.length === 0) return;
  const seen = new Set(fileForm.files.map((f) => f.name));
  const fresh = files.filter((f) => !seen.has(f.name));
  if (fresh.length === 0) {
    toast.add({
      severity: "warn",
      summary: "Files already chosen",
      detail: "The dropped file(s) are already in the list — remove one to feed it again under Replace.",
      life: 5000,
    });
    return;
  }
  fileForm.files = [...fileForm.files, ...fresh];
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  addFiles(Array.from(input.files ?? []));
  // re-picking the same file must fire change again
  input.value = "";
}

function onFilesDropped(files: File[]): void {
  addFiles(files);
  if (fileInputEl.value) fileInputEl.value.value = "";
}

/** Remove one listed file (the × chip button). */
function removeFile(name: string): void {
  fileForm.files = fileForm.files.filter((f) => f.name !== name);
}

/** Clear the file list (picked files + hidden input). The submit success
 * path resets every other form field on top of this. */
function clearFileInput(): void {
  fileForm.files = [];
  if (fileInputEl.value) fileInputEl.value.value = "";
}

interface CommonFields {
  title?: string;
  sourceName?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  replace?: boolean;
  skipExisting?: boolean;
  dryRun?: boolean;
  failOnSkip?: boolean;
  chunkSize?: number;
  overlap?: number;
  batchSize?: number;
}

/** Trimmed/int-coerced shared options of one form; blank fields become undefined. */
function commonFields(form: FeedFormBase, metadata: Record<string, string> | undefined): CommonFields {
  return {
    title: form.title.trim() || undefined,
    sourceName: form.sourceName.trim() || undefined,
    tags: parseTags(form.tags),
    metadata,
    replace: form.replace || undefined,
    skipExisting: form.skipExisting || undefined,
    dryRun: form.dryRun || undefined,
    failOnSkip: form.failOnSkip || undefined,
    chunkSize: intOrNull(form.chunkSize),
    overlap: intOrNull(form.overlap),
    batchSize: intOrNull(form.batchSize),
  };
}

async function submitFile(): Promise<void> {
  if (fileBusy.value || !auth.token || !ks.value) return;
  if (fileForm.files.length === 0) {
    toast.add({ severity: "warn", summary: "No file chosen", detail: "Choose one or more documents or .zip archives to feed.", life: 5000 });
    return;
  }
  if (fileForm.files.length > 100) {
    toast.add({ severity: "warn", summary: "Too many files", detail: "At most 100 files can be fed in one request — split the batch.", life: 5000 });
    return;
  }
  const metadata = parseMetadataField(fileForm.metadata);
  if (metadata === null) return;
  fileBusy.value = true;
  try {
    // multipart carries plain strings — the server coerces them back
    const fields: Record<string, string> = {};
    const base = commonFields(fileForm, metadata);
    if (base.title !== undefined) fields.title = base.title;
    if (base.sourceName !== undefined) fields.sourceName = base.sourceName;
    if (base.tags !== undefined) fields.tags = base.tags.join(",");
    if (base.metadata !== undefined) {
      fields.metadata = Object.entries(base.metadata)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
    }
    if (base.replace === true) fields.replace = "true";
    if (base.skipExisting === true) fields.skipExisting = "true";
    if (base.dryRun === true) fields.dryRun = "true";
    if (base.failOnSkip === true) fields.failOnSkip = "true";
    if (base.chunkSize !== undefined) fields.chunkSize = String(base.chunkSize);
    if (base.overlap !== undefined) fields.overlap = String(base.overlap);
    if (base.batchSize !== undefined) fields.batchSize = String(base.batchSize);
    if (fileForm.tagsFromPath) fields.tagsFromPath = "true";
    const job = await apiFeedFile(auth.token, ks.value.alias, fileForm.files, fields);
    onJobStarted(job);
    // success: the job carries the data now — reset the whole form for the next feed
    Object.assign(fileForm, feedFormBase(), { files: [], tagsFromPath: false });
    clearFileInput();
  } catch (err) {
    failToast("Feeding the file failed", err);
  } finally {
    fileBusy.value = false;
  }
}

async function submitUrl(): Promise<void> {
  if (urlBusy.value || !auth.token || !ks.value) return;
  const url = urlForm.url.trim();
  if (!url) {
    toast.add({ severity: "warn", summary: "No URL given", detail: "Enter the seed URL (absolute http(s)).", life: 5000 });
    return;
  }
  const metadata = parseMetadataField(urlForm.metadata);
  if (metadata === null) return;
  urlBusy.value = true;
  try {
    const sitemap = urlForm.sitemap.trim();
    const body: FeedUrlBody = {
      ...commonFields(urlForm, metadata),
      url,
      crawler: urlForm.crawler === "auto" ? undefined : urlForm.crawler,
      sitemap: sitemap && sitemap !== "auto" ? sitemap : undefined,
      maxPages: intOrNull(urlForm.maxPages),
      depth: intOrNull(urlForm.depth),
      crawlDelay: intOrNull(urlForm.crawlDelay),
      urlFilter: parseTags(urlForm.urlFilter),
      htmlFilter: urlForm.htmlFilter.trim() || undefined,
      filePassword: urlForm.filePassword.trim() || undefined,
    };
    const job = await apiFeedUrl(auth.token, ks.value.alias, body);
    onJobStarted(job);
    // success: the job carries the data now — reset the whole form for the next feed
    Object.assign(urlForm, feedFormBase(), {
      url: "",
      crawler: "auto",
      sitemap: "auto",
      maxPages: null,
      depth: null,
      crawlDelay: null,
      urlFilter: "",
      htmlFilter: "",
      filePassword: "",
    });
  } catch (err) {
    failToast("Starting the crawl failed", err);
  } finally {
    urlBusy.value = false;
  }
}

async function submitText(): Promise<void> {
  if (textBusy.value || !auth.token || !ks.value) return;
  const sourceName = pasteForm.value.sourceName.trim();
  if (!sourceName) {
    toast.add({
      severity: "warn",
      summary: "No source name",
      detail: "The text feed needs a source name — it is the document's write-once key.",
      life: 5000,
    });
    return;
  }
  if (pasteForm.value.text.trim() === "") {
    toast.add({ severity: "warn", summary: "No text", detail: "Paste the document text to feed.", life: 5000 });
    return;
  }
  const metadata = parseMetadataField(pasteForm.value.metadata);
  if (metadata === null) return;
  textBusy.value = true;
  try {
    const job = await apiFeedText(auth.token, ks.value.alias, {
      ...commonFields(pasteForm.value, metadata),
      sourceName,
      text: pasteForm.value.text,
    });
    onJobStarted(job);
    // success: the job carries the data now — reset the whole form for the next feed
    pasteForm.value = { ...feedFormBase(), text: "" };
  } catch (err) {
    failToast("Feeding the text failed", err);
  } finally {
    textBusy.value = false;
  }
}

// ---- feeding: job panel + polling --------------------------------------------------

const currentJob = ref<FeedJob | null>(null);
/** Item rows newest-first — the server appends them as each document starts,
 * so the freshest row is last; reversed for the log-like view (newest on top). */
const jobItemsNewestFirst = computed(() =>
  currentJob.value ? [...currentJob.value.items].reverse() : [],
);
const recentJobs = ref<FeedJob[]>([]);
/** The Feeding > Jobs tab badge: this ks's feed jobs that are running now. */
const runningJobsCount = computed(() => recentJobs.value.filter((job) => job.status === "running").length);
const recentLoading = ref(false);
/** Bumped when a job finishes — reloads the Documents tab's rows. */
const documentsRefreshTick = ref(0);
let feedingLoaded = false;

const POLL_INTERVAL_MS = 2000;
const POLL_CAP_MS = 15 * 60 * 1000;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let pollStartedAt = 0;

function startPolling(jobId: string): void {
  stopPolling();
  pollStartedAt = Date.now();
  pollTimer = setInterval(() => void pollOnce(jobId), POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pollInFlight = false;
}

async function pollOnce(jobId: string): Promise<void> {
  // in-flight flag: never overlap two GET /feeds/{jobId} polls
  if (pollInFlight || !auth.token) return;
  if (Date.now() - pollStartedAt > POLL_CAP_MS) {
    stopPolling();
    toast.add({
      severity: "warn",
      summary: "Stopped polling",
      detail: "The job has been running for over 15 minutes — reopen it from the recent-jobs list.",
      life: 8000,
    });
    return;
  }
  pollInFlight = true;
  try {
    const job = await apiGetFeedJob(auth.token, jobId);
    if (currentJob.value?.jobId === job.jobId) currentJob.value = job;
    if (job.status !== "running") {
      stopPolling();
      handleJobFinished(job);
      void loadRecentJobs();
    }
  } catch {
    // one failed poll is transient — the next tick retries
  } finally {
    pollInFlight = false;
  }
}

function handleJobFinished(job: FeedJob): void {
  if (job.status === "done") {
    const counts = job.summary
      ? `${job.summary.inserted} chunks inserted across ${job.summary.documents} document(s)` +
        (job.dryRun ? ` (dry run: ${job.summary.wouldInsert ?? 0} would be inserted)` : "") +
        (job.summary.skipped > 0 ? `, ${job.summary.skipped} skipped` : "")
      : job.message;
    toast.add({ severity: "success", summary: job.dryRun ? "Dry run finished" : "Feed finished", detail: `${counts}.`, life: 8000 });
    documentsRefreshTick.value += 1; // the Documents tab's rows + the Overview stats are stale now
    void refreshStats();
  } else {
    toast.add({ severity: "error", summary: "Feed job failed", detail: job.error ?? job.message, life: 8000 });
  }
}

function onJobStarted(job: FeedJob): void {
  currentJob.value = job; // shown in the Jobs tab — this view stays on the form
  stopPolling();
  toast.add({
    severity: "info",
    summary: "Job started",
    detail: "The feed job is running — its progress is shown in the Jobs tab.",
    life: 5000,
  });
  if (job.status === "running") startPolling(job.jobId);
  else handleJobFinished(job); // a synchronous text feed can already be terminal
  void loadRecentJobs();
}

onBeforeUnmount(stopPolling);

// ---- feeding: recent jobs (GET /feeds filtered to this ks) -------------------------

async function loadRecentJobs(): Promise<void> {
  if (!auth.token) return;
  recentLoading.value = true;
  try {
    const all = await apiListFeedJobs(auth.token);
    recentJobs.value = all.filter((job) => job.ks.alias === alias.value).slice(0, 5);
  } catch (err) {
    failToast("Loading recent feed jobs failed", err);
  } finally {
    recentLoading.value = false;
  }
}

/** Load a recent (or finished) job back into the progress panel. */
function viewJob(job: FeedJob): void {
  currentJob.value = job;
  if (job.status === "running") startPolling(job.jobId);
  else stopPolling();
}

// ---- documents tab -----------------------------------------------------------------

const documents = ref<KsSourceRow[]>([]);
const documentsLoading = ref(false);
const documentsLoaded = ref(false);
const pruning = ref<Set<string>>(new Set());

async function loadDocuments(): Promise<void> {
  if (!auth.token || documentsLoading.value) return;
  documentsLoading.value = true;
  try {
    documents.value = await apiGetKsSources(auth.token, alias.value);
    documentsLoaded.value = true;
  } catch (err) {
    failToast("Loading the documents failed", err);
  } finally {
    documentsLoading.value = false;
  }
}

/** Re-read the statistics after feeds/prunes changed the entry table. */
async function refreshStats(): Promise<void> {
  if (!auth.token) return;
  try {
    stats.value = await apiGetKsStats(auth.token, alias.value);
  } catch {
    // stale statistics are cosmetic — keep the previous values
  }
}

function removeDocument(event: Event, row: KsSourceRow): void {
  const label = row.source.length > 64 ? `${row.source.slice(0, 64)}…` : row.source;
  confirm.require({
    target: event.currentTarget as HTMLElement,
    header: "Delete document",
    message: `Delete document ${label}? ${row.chunks} chunks are removed permanently.`,
    icon: "oi oi-exclamation-triangle",
    rejectProps: { label: "Cancel", severity: "secondary", outlined: true },
    acceptProps: { label: "Delete", severity: "danger" },
    accept: async () => {
      if (!auth.token || pruning.value.has(row.source)) return;
      pruning.value = new Set(pruning.value).add(row.source);
      try {
        const res = await apiPruneSource(auth.token, alias.value, row.source);
        toast.add({
          severity: "success",
          summary: "Document removed",
          detail: `Removed ${res.chunks} chunks / ${formatChars(res.chars)} chars.`,
          life: 5000,
        });
        void loadDocuments();
        void refreshStats();
      } catch (err) {
        failToast("Removing the document failed", err);
      } finally {
        const next = new Set(pruning.value);
        next.delete(row.source);
        pruning.value = next;
      }
    },
  });
}

// Lazy tab loads: feeding fetches its recent-jobs list once on first open,
// documents its rows once (plus a Refresh button and the finish-job hook).
watch(activeTab, (tab) => {
  if (tab === "feeding" && !feedingLoaded) {
    feedingLoaded = true;
    void loadRecentJobs();
  } else if (tab === "documents" && !documentsLoaded.value) {
    void loadDocuments();
  }
});

watch(documentsRefreshTick, () => void loadDocuments());
</script>

<template>
  <section class="app-container py-6 sm:py-12">
    <div class="flex items-center gap-2">
      <Button
        icon="oi oi-arrow-left"
        severity="secondary"
        text
        rounded
        aria-label="Back to sources"
        title="Back to sources"
        @click="router.push(backTarget)"
      />
      <h1 class="text-2xl sm:text-3xl font-bold" style="color: var(--p-text-color)">{{ alias || "Source" }}</h1>
    </div>

    <p v-if="loading" class="mt-2 text-base" style="color: var(--p-text-muted-color)">Loading…</p>

    <template v-else-if="notFound">
      <p class="mt-2 text-base" style="color: var(--p-text-muted-color)">
        Not found — this knowledge source does not exist or you have no access to it.
      </p>
      <p class="mt-2 text-base">
        <RouterLink to="/sources">← Back to Sources</RouterLink>
      </p>
    </template>

    <template v-else-if="ks">
      <p class="mt-2 text-base" style="color: var(--p-text-muted-color)">
        Overview, feeding and documents of this knowledge source — its MCP endpoint is
        <span class="font-mono">/mcp/ks/{{ ks.alias }}</span>.
      </p>

      <Tabs v-model:value="activeTab" class="mt-6">
        <TabList>
          <Tab value="overview">Overview</Tab>
          <Tab value="feeding">Feeding</Tab>
          <Tab value="documents">Documents</Tab>
        </TabList>
        <TabPanels>
          <!-- ================= Overview: details + statistics + edit + danger -->
          <TabPanel value="overview">
            <div class="flex flex-col gap-4 pt-4">
              <Card>
                <template #title><span class="text-base">Details</span></template>
                <template #content>
                  <dl class="grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
                    <dt style="color: var(--p-text-muted-color)">Alias</dt>
                    <dd class="font-mono">{{ ks.alias }}</dd>
                    <dt style="color: var(--p-text-muted-color)">Description</dt>
                    <dd>{{ ks.description || "—" }}</dd>
                    <dt style="color: var(--p-text-muted-color)">Model</dt>
                    <dd class="font-mono">
                      {{ ks.model }} · {{ ks.dim }}
                      <span class="font-sans" style="color: var(--p-text-muted-color)">— stamped at create, immutable.</span>
                    </dd>
                    <dt style="color: var(--p-text-muted-color)">Visibility</dt>
                    <dd>
                      <Tag v-if="ks.isPublic" value="public" severity="info" rounded />
                      <span v-else style="color: var(--p-text-muted-color)">private</span>
                    </dd>
                    <dt style="color: var(--p-text-muted-color)">Created by</dt>
                    <dd class="font-mono">{{ formatActor(ks.createdBy, ks.createdByName, ks.createdByFullName) }}</dd>
                    <dt style="color: var(--p-text-muted-color)">Updated by</dt>
                    <dd class="font-mono">{{ formatActor(ks.updatedBy, ks.updatedByName, ks.updatedByFullName) }}</dd>
                    <dt style="color: var(--p-text-muted-color)">Created</dt>
                    <dd>{{ formatDate(ks.createdAt) }}</dd>
                    <dt style="color: var(--p-text-muted-color)">Updated</dt>
                    <dd>{{ formatDate(ks.updatedAt) }}</dd>
                  </dl>
                </template>
              </Card>

              <Card>
                <template #title><span class="text-base">Statistics</span></template>
                <template #content>
                  <div v-if="stats" class="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-4 text-sm">
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Chunks</div>
                      <div class="text-xl font-semibold">{{ stats.chunks.toLocaleString("en-US") }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Sources</div>
                      <div class="text-xl font-semibold">{{ stats.sources.toLocaleString("en-US") }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Total chars</div>
                      <div class="text-xl font-semibold">{{ formatChars(stats.totalChars) }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Avg chunk</div>
                      <div class="text-xl font-semibold">{{ formatChars(stats.avgChars) }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Min chunk</div>
                      <div class="text-xl font-semibold">{{ formatChars(stats.minChars) }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Max chunk</div>
                      <div class="text-xl font-semibold">{{ formatChars(stats.maxChars) }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">First fed</div>
                      <div class="text-lg font-semibold">{{ formatDate(stats.firstFedAt) }}</div>
                    </div>
                    <div>
                      <div class="text-xs" style="color: var(--p-text-muted-color)">Last fed</div>
                      <div class="text-lg font-semibold">{{ formatDate(stats.lastFedAt) }}</div>
                    </div>
                  </div>
                </template>
              </Card>

              <!-- Edit card: only Editor rights on this ks (Authors read, not edit). -->
              <Card v-if="canEditKs">
                <template #title><span class="text-base">Edit</span></template>
                <template #content>
                  <form class="flex flex-col gap-4 max-w-2xl" @submit.prevent="saveEdit">
                    <div class="flex flex-col gap-2">
                      <div class="field-label-row">
                        <label for="ks-description" class="font-semibold text-sm">Description</label>
                        <FieldTooltip
                          text="What lives in this source (max 2000 chars). Shown in the MCP discovery directory and named in the default MCP instructions template."
                        />
                      </div>
                      <Textarea
                        id="ks-description"
                        v-model="editDescription"
                        :maxlength="DESCRIPTION_MAX"
                        rows="3"
                        placeholder="What lives in this source?"
                        fluid
                        :disabled="saveBusy"
                      />
                    </div>
                    <div class="flex flex-col gap-2">
                      <div class="flex items-center justify-between gap-2">
                        <div class="field-label-row">
                          <label for="ks-instructions" class="font-semibold text-sm">Instructions</label>
                          <FieldTooltip
                            text="Optional guidance appended after the default template in the MCP initialize instructions on every connection (max 4000 chars).&#10;&#10;Empty = the default template only — it names the source, its description, the caller's role and the tool hints."
                          />
                        </div>
                        <span class="text-sm font-mono" style="color: var(--p-text-muted-color)">
                          {{ editInstructions.length }} / {{ INSTRUCTIONS_MAX }}
                        </span>
                      </div>
                      <Textarea
                        id="ks-instructions"
                        v-model="editInstructions"
                        :maxlength="INSTRUCTIONS_MAX"
                        rows="5"
                        placeholder="Optional — appended after the MCP default template"
                        fluid
                        :disabled="saveBusy"
                      />
                    </div>
                    <div class="flex flex-col gap-2">
                      <div class="flex items-center gap-2">
                        <ToggleSwitch id="ks-public" v-model="editIsPublic" :disabled="saveBusy" />
                        <div class="field-label-row">
                          <label for="ks-public" class="font-semibold text-sm">Public</label>
                          <FieldTooltip text="Public sources are served on /mcp and /mcp/ks/{alias} without authentication." />
                        </div>
                      </div>
                    </div>
                    <div class="flex items-center gap-2">
                      <Button type="submit" label="Save" size="small" :loading="saveBusy" :disabled="!editDirty" />
                      <span v-if="!editDirty" class="text-sm" style="color: var(--p-text-muted-color)">No changes.</span>
                    </div>
                  </form>
                </template>
              </Card>

              <Card>
                <template #title>
                  <span class="text-base" style="color: var(--p-red-400)">Danger zone</span>
                </template>
                <template #content>
                  <div class="flex items-center justify-between gap-4 flex-wrap">
                    <p class="m-0 text-sm max-w-2xl" style="color: var(--p-text-muted-color)">
                      Delete “{{ ks.alias }}” — the ks row and its whole entry table are dropped in one transaction, and the MCP
                      endpoint /mcp/ks/{{ ks.alias }} disappears. This cannot be undone from the UI.
                    </p>
                    <!-- no Admin role: the span carries the native tooltip a disabled button cannot show -->
                    <span v-if="!auth.isAdmin" :title="ADMIN_ONLY_HINT" class="inline-flex">
                      <Button icon="oi oi-trash" severity="danger" size="small" label="Delete knowledge source" disabled />
                    </span>
                    <Button
                      v-else
                      icon="oi oi-trash"
                      severity="danger"
                      size="small"
                      label="Delete knowledge source"
                      :loading="removing"
                      @click="removeKs"
                    />
                  </div>
                </template>
              </Card>
            </div>
          </TabPanel>

          <!-- ================= Feeding: file / URL / text / jobs as inner tabs
               (all four panels stay rendered at the same time — v-show, no
               lazy unmounting — so form and job state survives switching) -->
          <TabPanel value="feeding">
            <Tabs v-model:value="feedingTab" class="pt-2">
              <TabList>
                <Tab value="file">File</Tab>
                <Tab value="url">URL</Tab>
                <Tab value="text">Text</Tab>
                <Tab value="jobs">
                  Jobs
                  <Badge v-if="runningJobsCount > 0" :value="runningJobsCount" severity="info" class="ml-2" />
                </Tab>
              </TabList>
              <TabPanels>
                <TabPanel value="file">
            <div class="flex flex-col gap-4 pt-4">
              <Card>
                <template #title><span class="text-base">Upload file</span></template>
                <template #content>
                  <form class="flex flex-col gap-4 max-w-3xl" @submit.prevent="submitFile">
                    <input
                      ref="fileInputEl"
                      type="file"
                      class="hidden"
                      multiple
                      aria-label="Files to feed"
                      @change="onFileChange"
                    />
                    <div class="flex items-start gap-3 flex-wrap">
                      <FileDropZone :disabled="fileBusy" @pick="fileInputEl?.click()" @files="onFilesDropped" />
                      <!-- one wrapping line: names flow inline, comma-separated —
                       no per-row truncate. The comma glues to the × button
                       (-ml-1 cancels gap-x-1) so it reads `a.md ×, b.html ×`. -->
                      <div v-if="fileNames.length > 0" class="flex flex-wrap items-center gap-x-1 gap-y-1 min-w-0 text-sm">
                        <span v-for="(name, i) in fileNames" :key="name" class="inline-flex items-center gap-1 min-w-0">
                          <span class="font-mono break-all" :title="name">{{ name }}</span>
                          <Button
                            icon="oi oi-times"
                            severity="secondary"
                            text
                            rounded
                            size="small"
                            :aria-label="`Remove ${name}`"
                            :title="`Remove ${name}`"
                            :disabled="fileBusy"
                            @click="removeFile(name)"
                          />
                          <span v-if="i < fileNames.length - 1" class="-ml-1" style="color: var(--p-text-muted-color)">,</span>
                        </span>
                      </div>
                      <span v-else class="text-sm" style="color: var(--p-text-muted-color)">
                        Documents (md/html/txt/code/pdf/docx/doc/epub) and .zip archives — walked server-side like a folder.
                      </span>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="file-source-name" class="font-semibold text-sm">Source name</label>
                          <FieldTooltip
                            text="Optional — defaults to the upload filename.&#10;&#10;Write-once per source: an existing name rejects the feed with 400 document already exists unless Replace is on."
                          />
                        </div>
                        <InputText
                          id="file-source-name"
                          v-model="fileForm.sourceName"
                          maxlength="300"
                          placeholder="Defaults to the filename"
                          fluid
                          :disabled="fileBusy"
                          autocomplete="off"
                        />
                        <p class="text-sm m-0" style="color: var(--p-text-muted-color)">
                          Write-once per source: an existing name rejects the feed unless Replace is on.
                        </p>
                      </div>
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="file-tags" class="font-semibold text-sm">Tags</label>
                          <FieldTooltip
                            text="Comma-separated tags (max 50) — merged with tags harvested from the document (HTML keywords, og:article:tag)."
                          />
                        </div>
                        <InputText
                          id="file-tags"
                          v-model="fileForm.tags"
                          placeholder="comma,separated,tags"
                          fluid
                          :disabled="fileBusy"
                          autocomplete="off"
                        />
                      </div>
                    </div>
                    <div class="flex items-center gap-6 flex-wrap">
                      <div class="flex items-center gap-2">
                        <ToggleSwitch id="file-replace" v-model="fileForm.replace" :disabled="fileBusy" />
                        <div class="field-label-row">
                          <label for="file-replace" class="font-semibold text-sm">Replace</label>
                          <FieldTooltip
                            text="Clean re-ingest: the source's existing chunks are deleted first, then inserted.&#10;&#10;Also the override for the write-once rule — an existing name without Replace answers 400 document already exists."
                          />
                        </div>
                      </div>
                      <div class="flex items-center gap-2">
                        <ToggleSwitch id="file-skip-existing" v-model="fileForm.skipExisting" :disabled="fileBusy" />
                        <div class="field-label-row">
                          <label for="file-skip-existing" class="font-semibold text-sm">Skip existing</label>
                          <FieldTooltip
                            text="Resume: documents already fed into this source are skipped whole — no re-embedding — and only the missing ones are ingested. Re-run a failed upload with this on.&#10;&#10;Ignored when Replace is on."
                          />
                        </div>
                      </div>
                    </div>
                    <Accordion>
                      <AccordionPanel value="file-advanced">
                        <AccordionHeader>Advanced options</AccordionHeader>
                        <AccordionContent>
                          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="file-title" class="font-semibold text-sm">Title</label>
                                <FieldTooltip text="Document title (max 255 chars) — auto-derived from the first heading/line when empty." />
                              </div>
                              <InputText
                                id="file-title"
                                v-model="fileForm.title"
                                maxlength="255"
                                placeholder="Auto-derived when empty"
                                fluid
                                :disabled="fileBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="file-metadata" class="font-semibold text-sm">Metadata</label>
                                <FieldTooltip
                                  text="Custom metadata as comma-separated k=v pairs — the first '=' splits key and value."
                                />
                              </div>
                              <InputText
                                id="file-metadata"
                                v-model="fileForm.metadata"
                                placeholder="k=v, k2=v2"
                                fluid
                                :disabled="fileBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="file-chunk-size" class="font-semibold text-sm">Chunk size</label>
                                <FieldTooltip text="Max chunk length in chars (100–8000, server default 1200)." />
                              </div>
                              <InputNumber
                                id="file-chunk-size"
                                v-model="fileForm.chunkSize"
                                :min="100"
                                :max="8000"
                                :use-grouping="false"
                                placeholder="1200"
                                fluid
                                :disabled="fileBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="file-overlap" class="font-semibold text-sm">Overlap</label>
                                <FieldTooltip text="Chunk overlap in chars (0–4000, server default 180; clamped to chunkSize/4)." />
                              </div>
                              <InputNumber
                                id="file-overlap"
                                v-model="fileForm.overlap"
                                :min="0"
                                :max="4000"
                                :use-grouping="false"
                                placeholder="180"
                                fluid
                                :disabled="fileBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="file-batch-size" class="font-semibold text-sm">Batch size</label>
                                <FieldTooltip text="Documents per embedding call (1–256, server default 32)." />
                              </div>
                              <InputNumber
                                id="file-batch-size"
                                v-model="fileForm.batchSize"
                                :min="1"
                                :max="256"
                                :use-grouping="false"
                                placeholder="32"
                                fluid
                                :disabled="fileBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <span class="font-semibold text-sm">Switches</span>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="file-tags-from-path" v-model="fileForm.tagsFromPath" :disabled="fileBusy" />
                                <div class="field-label-row">
                                  <label for="file-tags-from-path" class="text-sm">tagsFromPath</label>
                                  <FieldTooltip text="Derive tags from the zip's folder segments + the file stem (zip/file feeds)." />
                                </div>
                              </div>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="file-dry-run" v-model="fileForm.dryRun" :disabled="fileBusy" />
                                <div class="field-label-row">
                                  <label for="file-dry-run" class="text-sm">dryRun</label>
                                  <FieldTooltip text="Parse + chunk only — no embeddings, no writes (dryRun + replace never deletes)." />
                                </div>
                              </div>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="file-fail-on-skip" v-model="fileForm.failOnSkip" :disabled="fileBusy" />
                                <div class="field-label-row">
                                  <label for="file-fail-on-skip" class="text-sm">failOnSkip</label>
                                  <FieldTooltip text="Fail the job when anything was skipped or nothing was ingested." />
                                </div>
                              </div>
                            </div>
                          </div>
                        </AccordionContent>
                      </AccordionPanel>
                    </Accordion>
                    <div>
                      <Button type="submit" label="Feed file(s)" size="small" :loading="fileBusy" :disabled="fileForm.files.length === 0" />
                    </div>
                  </form>
                </template>
              </Card>
            </div>
                </TabPanel>
                <TabPanel value="url">
            <div class="pt-4">
              <Card>
                <template #title><span class="text-base">Crawl URL</span></template>
                <template #content>
                  <form class="flex flex-col gap-4 max-w-3xl" @submit.prevent="submitUrl">
                    <div class="flex flex-col gap-2">
                      <div class="field-label-row">
                        <label for="url-seed" class="font-semibold text-sm">Seed URL</label>
                        <FieldTooltip text="Same-host crawl: sitemap discovery plus linked md/pdf/docx/doc/epub resources." />
                      </div>
                      <InputText
                        id="url-seed"
                        v-model="urlForm.url"
                        placeholder="https://example.com/docs"
                        fluid
                        :disabled="urlBusy"
                        autocomplete="off"
                      />
                      <p class="text-sm m-0" style="color: var(--p-text-muted-color)">
                        Page sources are write-once — re-crawling already-fed URLs fails the job unless Replace is on.
                      </p>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="url-source-name" class="font-semibold text-sm">Source name</label>
                          <FieldTooltip
                            text="Optional — defaults to each page's URL.&#10;&#10;Write-once per source: an existing name rejects the feed with 400 document already exists unless Replace is on."
                          />
                        </div>
                        <InputText
                          id="url-source-name"
                          v-model="urlForm.sourceName"
                          maxlength="300"
                          placeholder="Defaults to the page URL"
                          fluid
                          :disabled="urlBusy"
                          autocomplete="off"
                        />
                        <p class="text-sm m-0" style="color: var(--p-text-muted-color)">
                          Write-once per source: existing names reject the feed unless Replace is on.
                        </p>
                      </div>
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="url-tags" class="font-semibold text-sm">Tags</label>
                          <FieldTooltip text="Comma-separated tags (max 50) — merged with tags harvested from the pages." />
                        </div>
                        <InputText
                          id="url-tags"
                          v-model="urlForm.tags"
                          placeholder="comma,separated,tags"
                          fluid
                          :disabled="urlBusy"
                          autocomplete="off"
                        />
                      </div>
                    </div>
                    <div class="flex items-center gap-6 flex-wrap">
                      <div class="flex items-center gap-2">
                        <ToggleSwitch id="url-replace" v-model="urlForm.replace" :disabled="urlBusy" />
                        <div class="field-label-row">
                          <label for="url-replace" class="font-semibold text-sm">Replace</label>
                          <FieldTooltip
                            text="Clean re-ingest: each page's existing chunks are deleted first, then inserted.&#10;&#10;Also the override for the write-once rule — an existing name without Replace answers 400 document already exists."
                          />
                        </div>
                      </div>
                      <div class="flex items-center gap-2">
                        <ToggleSwitch id="url-skip-existing" v-model="urlForm.skipExisting" :disabled="urlBusy" />
                        <div class="field-label-row">
                          <label for="url-skip-existing" class="font-semibold text-sm">Skip existing</label>
                          <FieldTooltip
                            text="Resume: pages already fed into this source are skipped whole — no re-embedding — and only the missing ones are ingested. Re-run a failed crawl with this on.&#10;&#10;Ignored when Replace is on."
                          />
                        </div>
                      </div>
                    </div>
                    <Accordion>
                      <AccordionPanel value="url-advanced">
                        <AccordionHeader>Advanced options</AccordionHeader>
                        <AccordionContent>
                          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-title" class="font-semibold text-sm">Title</label>
                                <FieldTooltip text="Document title (max 255 chars) — auto-derived from the first heading/line when empty." />
                              </div>
                              <InputText
                                id="url-title"
                                v-model="urlForm.title"
                                maxlength="255"
                                placeholder="Auto-derived when empty"
                                fluid
                                :disabled="urlBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-metadata" class="font-semibold text-sm">Metadata</label>
                                <FieldTooltip
                                  text="Custom metadata as comma-separated k=v pairs — the first '=' splits key and value."
                                />
                              </div>
                              <InputText
                                id="url-metadata"
                                v-model="urlForm.metadata"
                                placeholder="k=v, k2=v2"
                                fluid
                                :disabled="urlBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-crawler" class="font-semibold text-sm">Crawler</label>
                                <FieldTooltip
                                  text="Crawler backend — auto (default), crawlee, playwright or puppeteer; playwright/puppeteer must be installed server-side."
                                />
                              </div>
                              <Select
                                id="url-crawler"
                                v-model="urlForm.crawler"
                                :options="CRAWLER_OPTIONS"
                                placeholder="auto"
                                fluid
                                :disabled="urlBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-sitemap" class="font-semibold text-sm">Sitemap</label>
                                <FieldTooltip
                                  text="Discovery mode: auto (default), sitemap-only, robots-only, html-only.&#10;&#10;CSS selector mode: type any selector not in that list — e.g. a.main-link or nav a[href*='/docs'] — and only the links it matches on each crawled page are followed (the dropdown is editable: pick a mode, or clear it and type the selector)."
                                />
                              </div>
                              <Select
                                id="url-sitemap"
                                v-model="urlForm.sitemap"
                                :options="SITEMAP_OPTIONS"
                                editable
                                placeholder="auto — or type a CSS selector"
                                fluid
                                :disabled="urlBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-max-pages" class="font-semibold text-sm">Max pages</label>
                                <FieldTooltip text="Max pages per crawl (1–100000, server default 999)." />
                              </div>
                              <InputNumber
                                id="url-max-pages"
                                v-model="urlForm.maxPages"
                                :min="1"
                                :max="100000"
                                :use-grouping="false"
                                placeholder="999"
                                fluid
                                :disabled="urlBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-depth" class="font-semibold text-sm">Depth</label>
                                <FieldTooltip text="Max link depth (0–50, server default 5; not used for sitemaps)." />
                              </div>
                              <InputNumber
                                id="url-depth"
                                v-model="urlForm.depth"
                                :min="0"
                                :max="50"
                                :use-grouping="false"
                                placeholder="5"
                                fluid
                                :disabled="urlBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-crawl-delay" class="font-semibold text-sm">Crawl delay</label>
                                <FieldTooltip
                                  text="Minimum gap between crawl HTTP requests in ms (0–60000, server default 0) — stays polite with small sites' rate limits; also pins the crawl concurrency to 1."
                                />
                              </div>
                              <InputNumber
                                id="url-crawl-delay"
                                v-model="urlForm.crawlDelay"
                                :min="0"
                                :max="60000"
                                :use-grouping="false"
                                placeholder="0"
                                fluid
                                :disabled="urlBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-filter" class="font-semibold text-sm">URL filter</label>
                                <FieldTooltip
                                  text="Comma-separated URL globs (any-of); '*' does not cross '/', '**' does. The seed is always fetched."
                                />
                              </div>
                              <InputText
                                id="url-filter"
                                v-model="urlForm.urlFilter"
                                placeholder="https://example.com/docs/*, **/guide/**"
                                fluid
                                :disabled="urlBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-html-filter" class="font-semibold text-sm">HTML filter</label>
                                <FieldTooltip
                                  text="CSS selector chain ('a -> b') scoping content extraction; Readability is bypassed when set."
                                />
                              </div>
                              <InputText
                                id="url-html-filter"
                                v-model="urlForm.htmlFilter"
                                placeholder="main -> article"
                                fluid
                                :disabled="urlBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="url-file-password" class="font-semibold text-sm">File password</label>
                                <FieldTooltip text="Password for encrypted PDF/Word resources linked from pages." />
                              </div>
                              <InputText
                                id="url-file-password"
                                v-model="urlForm.filePassword"
                                placeholder="for encrypted PDF/Word resources"
                                fluid
                                :disabled="urlBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <span class="font-semibold text-sm">Switches</span>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="url-dry-run" v-model="urlForm.dryRun" :disabled="urlBusy" />
                                <div class="field-label-row">
                                  <label for="url-dry-run" class="text-sm">dryRun</label>
                                  <FieldTooltip text="Parse + chunk only — no embeddings, no writes (dryRun + replace never deletes)." />
                                </div>
                              </div>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="url-fail-on-skip" v-model="urlForm.failOnSkip" :disabled="urlBusy" />
                                <div class="field-label-row">
                                  <label for="url-fail-on-skip" class="text-sm">failOnSkip</label>
                                  <FieldTooltip text="Fail the job when anything was skipped or nothing was ingested." />
                                </div>
                              </div>
                            </div>
                            <div class="flex flex-col gap-2 sm:col-span-2 sm:grid sm:grid-cols-3 sm:gap-4">
                              <div class="flex flex-col gap-2">
                                <div class="field-label-row">
                                  <label for="url-chunk-size" class="font-semibold text-sm">Chunk size</label>
                                  <FieldTooltip text="Max chunk length in chars (100–8000, server default 1200)." />
                                </div>
                                <InputNumber
                                  id="url-chunk-size"
                                  v-model="urlForm.chunkSize"
                                  :min="100"
                                  :max="8000"
                                  :use-grouping="false"
                                  placeholder="1200"
                                  fluid
                                  :disabled="urlBusy"
                                />
                              </div>
                              <div class="flex flex-col gap-2">
                                <div class="field-label-row">
                                  <label for="url-overlap" class="font-semibold text-sm">Overlap</label>
                                  <FieldTooltip text="Chunk overlap in chars (0–4000, server default 180; clamped to chunkSize/4)." />
                                </div>
                                <InputNumber
                                  id="url-overlap"
                                  v-model="urlForm.overlap"
                                  :min="0"
                                  :max="4000"
                                  :use-grouping="false"
                                  placeholder="180"
                                  fluid
                                  :disabled="urlBusy"
                                />
                              </div>
                              <div class="flex flex-col gap-2">
                                <div class="field-label-row">
                                  <label for="url-batch-size" class="font-semibold text-sm">Batch size</label>
                                  <FieldTooltip text="Documents per embedding call (1–256, server default 32)." />
                                </div>
                                <InputNumber
                                  id="url-batch-size"
                                  v-model="urlForm.batchSize"
                                  :min="1"
                                  :max="256"
                                  :use-grouping="false"
                                  placeholder="32"
                                  fluid
                                  :disabled="urlBusy"
                                />
                              </div>
                            </div>
                          </div>
                        </AccordionContent>
                      </AccordionPanel>
                    </Accordion>
                    <div>
                      <Button
                        type="submit"
                        label="Start crawl"
                        size="small"
                        :loading="urlBusy"
                        :disabled="urlForm.url.trim() === ''"
                      />
                    </div>
                  </form>
                </template>
              </Card>
            </div>
                </TabPanel>
                <TabPanel value="text">
            <div class="pt-4">
              <Card>
                <template #title><span class="text-base">Paste text</span></template>
                <template #content>
                  <form class="flex flex-col gap-4 max-w-3xl" @submit.prevent="submitText">
                    <div class="flex flex-col gap-2">
                      <div class="field-label-row">
                        <label for="paste-text" class="font-semibold text-sm">Text</label>
                        <FieldTooltip
                          text="The document text — chunked as Markdown.&#10;&#10;Feeds synchronously up to 200,000 chars; larger inputs run as a background job and answer 202."
                        />
                      </div>
                      <Textarea
                        id="paste-text"
                        v-model="pasteForm.text"
                        rows="8"
                        placeholder="Paste the document text — chunked as Markdown"
                        fluid
                        :disabled="textBusy"
                      />
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="paste-source-name" class="font-semibold text-sm">Source name</label>
                          <FieldTooltip
                            text="Required here — the source name is the document's idempotency key (file feeds default to the filename, URL feeds to the page URL).&#10;&#10;Write-once per source: an existing name rejects the feed with 400 document already exists unless Replace is on."
                          />
                        </div>
                        <InputText
                          id="paste-source-name"
                          v-model="pasteForm.sourceName"
                          maxlength="300"
                          placeholder="Required — e.g. handbook-2026"
                          fluid
                          :disabled="textBusy"
                          autocomplete="off"
                        />
                        <p class="text-sm m-0" style="color: var(--p-text-muted-color)">
                          Required. Write-once per source: an existing name rejects the feed unless Replace is on.
                        </p>
                      </div>
                      <div class="flex flex-col gap-2">
                        <div class="field-label-row">
                          <label for="paste-tags" class="font-semibold text-sm">Tags</label>
                          <FieldTooltip
                            text="Comma-separated tags (max 50) — merged with tags harvested from the document."
                          />
                        </div>
                        <InputText
                          id="paste-tags"
                          v-model="pasteForm.tags"
                          placeholder="comma,separated,tags"
                          fluid
                          :disabled="textBusy"
                          autocomplete="off"
                        />
                      </div>
                    </div>
                    <div class="flex items-center gap-2">
                      <ToggleSwitch id="paste-replace" v-model="pasteForm.replace" :disabled="textBusy" />
                      <div class="field-label-row">
                        <label for="paste-replace" class="font-semibold text-sm">Replace</label>
                        <FieldTooltip
                          text="Clean re-ingest: the source's existing chunks are deleted first, then inserted.&#10;&#10;Also the override for the write-once rule — an existing name without Replace answers 400 document already exists."
                        />
                      </div>
                    </div>
                    <Accordion>
                      <AccordionPanel value="text-advanced">
                        <AccordionHeader>Advanced options</AccordionHeader>
                        <AccordionContent>
                          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="paste-title" class="font-semibold text-sm">Title</label>
                                <FieldTooltip
                                  text="Document title (max 255 chars) — auto-derived from the first heading/line (max 80 chars) when empty."
                                />
                              </div>
                              <InputText
                                id="paste-title"
                                v-model="pasteForm.title"
                                maxlength="255"
                                placeholder="Auto-derived from the first heading/line"
                                fluid
                                :disabled="textBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="paste-metadata" class="font-semibold text-sm">Metadata</label>
                                <FieldTooltip
                                  text="Custom metadata as comma-separated k=v pairs — the first '=' splits key and value."
                                />
                              </div>
                              <InputText
                                id="paste-metadata"
                                v-model="pasteForm.metadata"
                                placeholder="k=v, k2=v2"
                                fluid
                                :disabled="textBusy"
                                autocomplete="off"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="paste-chunk-size" class="font-semibold text-sm">Chunk size</label>
                                <FieldTooltip text="Max chunk length in chars (100–8000, server default 1200)." />
                              </div>
                              <InputNumber
                                id="paste-chunk-size"
                                v-model="pasteForm.chunkSize"
                                :min="100"
                                :max="8000"
                                :use-grouping="false"
                                placeholder="1200"
                                fluid
                                :disabled="textBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="paste-overlap" class="font-semibold text-sm">Overlap</label>
                                <FieldTooltip text="Chunk overlap in chars (0–4000, server default 180; clamped to chunkSize/4)." />
                              </div>
                              <InputNumber
                                id="paste-overlap"
                                v-model="pasteForm.overlap"
                                :min="0"
                                :max="4000"
                                :use-grouping="false"
                                placeholder="180"
                                fluid
                                :disabled="textBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <div class="field-label-row">
                                <label for="paste-batch-size" class="font-semibold text-sm">Batch size</label>
                                <FieldTooltip text="Documents per embedding call (1–256, server default 32)." />
                              </div>
                              <InputNumber
                                id="paste-batch-size"
                                v-model="pasteForm.batchSize"
                                :min="1"
                                :max="256"
                                :use-grouping="false"
                                placeholder="32"
                                fluid
                                :disabled="textBusy"
                              />
                            </div>
                            <div class="flex flex-col gap-2">
                              <span class="font-semibold text-sm">Switches</span>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="paste-dry-run" v-model="pasteForm.dryRun" :disabled="textBusy" />
                                <div class="field-label-row">
                                  <label for="paste-dry-run" class="text-sm">dryRun</label>
                                  <FieldTooltip text="Parse + chunk only — no embeddings, no writes (dryRun + replace never deletes)." />
                                </div>
                              </div>
                              <div class="flex items-center gap-2">
                                <ToggleSwitch id="paste-fail-on-skip" v-model="pasteForm.failOnSkip" :disabled="textBusy" />
                                <div class="field-label-row">
                                  <label for="paste-fail-on-skip" class="text-sm">failOnSkip</label>
                                  <FieldTooltip text="Fail the job when anything was skipped or nothing was ingested." />
                                </div>
                              </div>
                            </div>
                          </div>
                        </AccordionContent>
                      </AccordionPanel>
                    </Accordion>
                    <div>
                      <Button type="submit" label="Feed text" size="small" :loading="textBusy" />
                    </div>
                  </form>
                </template>
              </Card>
            </div>
                </TabPanel>

                <TabPanel value="jobs">
            <div class="flex flex-col gap-4 pt-4">

              <!-- active/last job: polled every 2 s while running -->
              <Card v-if="currentJob">
                <template #title>
                  <div class="flex items-center gap-3 flex-wrap">
                    <span class="text-base">Feed job</span>
                    <Tag :value="currentJob.status" :severity="jobSeverity(currentJob.status)" rounded />
                    <Tag v-if="currentJob.dryRun" value="dry run" severity="secondary" rounded />
                    <span class="font-mono text-xs" style="color: var(--p-text-muted-color)">
                      {{ currentJob.kind }} · {{ currentJob.jobId }}
                    </span>
                  </div>
                </template>
                <template #content>
                  <div class="flex flex-col gap-3">
                    <ProgressBar :value="currentJob.progress" />
                    <div class="flex items-center gap-3 flex-wrap text-sm">
                      <span
                        v-if="currentJob.status === 'running' && formatEta(currentJob.etaSeconds)"
                        style="color: var(--p-text-muted-color)"
                      >
                        {{ formatEta(currentJob.etaSeconds) }}
                      </span>
                      <span style="color: var(--p-text-muted-color)">{{ currentJob.message }}</span>
                      <span v-if="currentJob.startedAt" style="color: var(--p-text-muted-color)">
                        started {{ formatDate(currentJob.startedAt) }}
                      </span>
                    </div>
                    <p
                      v-if="currentJob.error"
                      class="m-0 text-sm"
                      style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400))"
                    >
                      {{ currentJob.error }}
                    </p>

                    <!-- scroll cap: a big crawl's item list must not stretch the card (and the page) -->
                    <DataTable
                      v-if="currentJob.items.length > 0"
                      :value="jobItemsNewestFirst"
                      size="small"
                      data-key="source"
                      scrollable
                      scrollHeight="400px"
                    >
                      <Column header="Document">
                        <template #body="{ data }">
                          <span class="font-mono text-sm block max-w-md truncate" :title="data.source">{{ data.source }}</span>
                        </template>
                      </Column>
                      <Column header="State" style="width: 7rem">
                        <template #body="{ data }">
                          <Tag :value="data.state" :severity="jobSeverity(data.state)" rounded />
                        </template>
                      </Column>
                      <Column header="Chunks" style="width: 6rem">
                        <template #body="{ data }">{{ data.chunks.toLocaleString("en-US") }}</template>
                      </Column>
                      <Column header="Chars" style="width: 7rem">
                        <template #body="{ data }">{{ formatChars(data.chars) }}</template>
                      </Column>
                    </DataTable>

                    <div v-if="currentJob.summary">
                      <dl class="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
                        <div>
                          <dt style="color: var(--p-text-muted-color)">Documents</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.documents.toLocaleString("en-US") }}</dd>
                        </div>
                        <div>
                          <dt style="color: var(--p-text-muted-color)">Inserted</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.inserted.toLocaleString("en-US") }}</dd>
                        </div>
                        <div>
                          <dt style="color: var(--p-text-muted-color)">Unchanged</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.unchanged.toLocaleString("en-US") }}</dd>
                        </div>
                        <div>
                          <dt style="color: var(--p-text-muted-color)">Skipped</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.skipped.toLocaleString("en-US") }}</dd>
                        </div>
                        <div v-if="currentJob.summary.skippedExisting > 0">
                          <dt style="color: var(--p-text-muted-color)">Already fed</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.skippedExisting.toLocaleString("en-US") }}</dd>
                        </div>
                        <div v-if="currentJob.summary.deletedForReplace > 0">
                          <dt style="color: var(--p-text-muted-color)">Deleted for replace</dt>
                          <dd class="font-semibold m-0">{{ currentJob.summary.deletedForReplace.toLocaleString("en-US") }}</dd>
                        </div>
                        <div v-if="currentJob.dryRun">
                          <dt style="color: var(--p-text-muted-color)">Would insert</dt>
                          <dd class="font-semibold m-0">{{ (currentJob.summary.wouldInsert ?? 0).toLocaleString("en-US") }}</dd>
                        </div>
                        <div>
                          <dt style="color: var(--p-text-muted-color)">Chars</dt>
                          <dd class="font-semibold m-0">{{ formatChars(currentJob.summary.chars) }}</dd>
                        </div>
                      </dl>
                    </div>

                    <div v-if="currentJob.skippedFiles.length > 0">
                      <p class="text-sm font-semibold m-0 mb-1">Skipped files</p>
                      <ul class="m-0 pl-5 text-sm flex flex-col gap-1">
                        <li v-for="skipped in currentJob.skippedFiles" :key="skipped.path" class="flex items-center gap-2 flex-wrap">
                          <Tag :value="skipped.severity" :severity="skipped.severity === 'failed' ? 'warn' : 'secondary'" rounded />
                          <span class="font-mono max-w-md truncate" :title="skipped.path">{{ skipped.path }}</span>
                          <span style="color: var(--p-text-muted-color)">{{ skipped.reason }}</span>
                        </li>
                      </ul>
                    </div>
                  </div>
                </template>
              </Card>

              <!-- this ks's recent jobs, newest first -->
              <Card>
                <template #title><span class="text-base">Recent jobs</span></template>
                <template #content>
                  <DataTable :value="recentJobs" :loading="recentLoading" size="small" data-key="jobId">
                    <Column header="Kind" style="width: 6rem">
                      <template #body="{ data }">{{ data.kind }}</template>
                    </Column>
                    <Column header="Status" style="width: 7rem">
                      <template #body="{ data }">
                        <Tag :value="data.status" :severity="jobSeverity(data.status)" rounded />
                      </template>
                    </Column>
                    <Column header="Progress" style="width: 7rem">
                      <template #body="{ data }">{{ Math.round(data.progress) }}%</template>
                    </Column>
                    <Column header="Started">
                      <template #body="{ data }">{{ formatDate(data.startedAt) }}</template>
                    </Column>
                    <Column header="Actions" style="width: 6rem">
                      <template #body="{ data }">
                        <Button label="View" size="small" text aria-label="View job" title="View job" @click="viewJob(data)" />
                      </template>
                    </Column>
                  </DataTable>
                  <p v-if="!recentLoading && recentJobs.length === 0" class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
                    No feed jobs for this source yet — the list fills as you feed it.
                  </p>
                </template>
              </Card>
            </div>
                </TabPanel>
              </TabPanels>
            </Tabs>
          </TabPanel>

          <!-- ================= Documents: the ks's ingested sources -->
          <TabPanel value="documents">
            <div class="pt-4">
              <Card>
                <template #title>
                  <div class="flex items-center justify-between gap-3 flex-wrap">
                    <span class="text-base">Documents</span>
                    <Button
                      label="Refresh"
                      icon="oi oi-loop-circular"
                      size="small"
                      severity="secondary"
                      :loading="documentsLoading"
                      @click="loadDocuments"
                    />
                  </div>
                </template>
                <template #content>
                  <DataTable
                    :value="documents"
                    :loading="documentsLoading"
                    size="small"
                    data-key="source"
                    paginator
                    :rows="10"
                    sort-field="first_fed_at"
                    :sort-order="-1"
                  >
                    <Column header="Source" sortable field="source">
                      <template #body="{ data }">
                        <span class="font-mono text-sm block max-w-xs truncate" :title="data.source">{{ data.source }}</span>
                      </template>
                    </Column>
                    <Column header="Title">
                      <template #body="{ data }">
                        <span v-if="data.title" class="block max-w-xs truncate" :title="data.title">{{ data.title }}</span>
                        <span v-else style="color: var(--p-text-muted-color)">—</span>
                      </template>
                    </Column>
                    <Column header="Chunks" sortable field="chunks" style="width: 6rem">
                      <template #body="{ data }">{{ data.chunks.toLocaleString("en-US") }}</template>
                    </Column>
                    <Column header="Chars" sortable field="chars" style="width: 7rem">
                      <template #body="{ data }">{{ formatChars(data.chars) }}</template>
                    </Column>
                    <Column header="Tags" style="width: 16rem">
                      <template #body="{ data }">
                        <div v-if="data.tags.length > 0" class="flex items-center gap-1 flex-wrap">
                          <Tag
                            v-for="tag in data.tags.slice(0, 3)"
                            :key="tag"
                            :value="tag"
                            severity="secondary"
                            rounded
                            class="max-w-40 truncate"
                          />
                          <span v-if="data.tags.length > 3" class="text-sm" style="color: var(--p-text-muted-color)">
                            +{{ data.tags.length - 3 }}
                          </span>
                        </div>
                        <span v-else style="color: var(--p-text-muted-color)">—</span>
                      </template>
                    </Column>
                    <Column header="First fed" sortable field="first_fed_at" style="width: 8rem">
                      <template #body="{ data }">{{ formatDate(data.first_fed_at) }}</template>
                    </Column>
                    <Column header="Last fed" sortable field="last_fed_at" style="width: 8rem">
                      <template #body="{ data }">{{ formatDate(data.last_fed_at) }}</template>
                    </Column>
                    <Column header="Actions" style="width: 5rem">
                      <template #body="{ data }">
                        <Button
                          icon="oi oi-trash"
                          severity="danger"
                          size="small"
                          text
                          rounded
                          aria-label="Delete document"
                          title="Delete document"
                          :loading="pruning.has(data.source)"
                          @click="removeDocument($event, data)"
                        />
                      </template>
                    </Column>
                  </DataTable>
                  <p
                    v-if="!documentsLoading && documentsLoaded && documents.length === 0"
                    class="mt-3 text-sm"
                    style="color: var(--p-text-muted-color)"
                  >
                    No documents fed yet — use the Feeding tab.
                  </p>
                </template>
              </Card>
            </div>
          </TabPanel>
        </TabPanels>
      </Tabs>
    </template>

    <p v-else class="mt-2 text-base" style="color: var(--p-text-muted-color)">
      The source could not be loaded — see the notification above.
    </p>
  </section>
</template>
