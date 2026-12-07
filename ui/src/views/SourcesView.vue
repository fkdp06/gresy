<script setup lang="ts">
// Admin/Editor → Manage Sources: every accessible knowledge source with its
// embedding model, entry count and visibility in a paginated table (fixed 10
// rows per page — `rowsPerPageOptions` deliberately omitted, same as every
// other table in the app). Rows come from GET /v1/ks, already filtered to the
// caller's permission rows. Edit opens the dedicated source page
// (/sources/:alias); Delete is a hard delete (ks row + entry table) behind a
// confirmation and Admin-only — for Editors the button renders disabled inside
// a tooltip span, the same native-title pattern as the self-row hint in
// UsersView.
import Button from "openvue/button";
import Card from "openvue/card";
import Column from "openvue/column";
import DataTable from "openvue/datatable";
import Tag from "openvue/tag";
import { useConfirm } from "openvue/useconfirm";
import { useToast } from "openvue/usetoast";
import { computed, nextTick, onMounted, ref } from "vue";
import { useRouter } from "vue-router";

import CreateKsDialog from "@/components/CreateKsDialog.vue";
import { ApiError, apiDeleteKs, apiListKs, type KsPublic } from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const router = useRouter();
const toast = useToast();
const confirm = useConfirm();

const ADMIN_ONLY_HINT = "Admin only";

const sources = ref<KsPublic[]>([]);
const loading = ref(false);
const createVisible = ref(false);
const removing = ref<Set<string>>(new Set());

// ---- in-card search -----------------------------------------------------------
// Same interaction as the Users page's search (and the home panel's before
// it): the icon swaps the title for an inline filter input, the "x" clears
// it, and clicking the icon again closes it. Client-side over the loaded
// rows — filters the alias, description, model name and entry count,
// case-insensitive. Filtering only hides rows, never changes the source list.

const searchVisible = ref(false);
const searchQuery = ref("");
const searchInput = ref<HTMLInputElement | null>(null);

/** Searched rows: the server order with a case-insensitive alias/description
 * filter layered on top (the Model column lives on the detail page only). */
const filteredSources = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return sources.value;
  return sources.value.filter(
    (s) =>
      s.alias.toLowerCase().includes(q) ||
      (s.description ?? "").toLowerCase().includes(q),
  );
});

/** Reveal the search field and focus it on the next frame (it renders in place
 * of the title). */
async function showSearch(): Promise<void> {
  if (searchVisible.value) {
    // Toggle off: the icon is the close button while the field is open.
    searchVisible.value = false;
    searchQuery.value = "";
    return;
  }
  searchVisible.value = true;
  await nextTick();
  searchInput.value?.focus();
}

/** Clear ("x") — empty the query, refocus and (re)apply the now-empty filter
 * (i.e. the full list comes back) without closing the field. */
function clearSearch(): void {
  searchQuery.value = "";
  searchInput.value?.focus();
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

function failToast(summary: string, err: unknown): void {
  const message = err instanceof ApiError ? err.message : "Request failed";
  toast.add({ severity: "error", summary, detail: message, life: 5000 });
}

async function load(): Promise<void> {
  if (!auth.token) return;
  loading.value = true;
  try {
    sources.value = await apiListKs(auth.token);
  } catch (err) {
    failToast("Loading sources failed", err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());

function edit(ks: KsPublic): void {
  void router.push(`/sources/${ks.alias}`);
}

function remove(event: Event, ks: KsPublic): void {
  if (!auth.isAdmin) return;
  confirm.require({
    target: event.currentTarget as HTMLElement,
    header: "Delete knowledge source",
    message: `Delete “${ks.alias}”? The entry table with every chunk is dropped and the MCP endpoint /mcp/ks/${ks.alias} disappears. This cannot be undone from the UI.`,
    icon: "oi oi-exclamation-triangle",
    rejectProps: { label: "Cancel", severity: "secondary", outlined: true },
    acceptProps: { label: "Delete", severity: "danger" },
    accept: async () => {
      if (!auth.token || removing.value.has(ks.alias)) return;
      removing.value = new Set(removing.value).add(ks.alias);
      try {
        await apiDeleteKs(auth.token, ks.alias);
        await load();
        toast.add({ severity: "success", summary: "Source deleted", detail: `${ks.alias} and its entry table are gone.`, life: 5000 });
      } catch (err) {
        failToast("Deleting the source failed", err);
      } finally {
        const next = new Set(removing.value);
        next.delete(ks.alias);
        removing.value = next;
      }
    },
  });
}
</script>

<template>
  <section class="app-container py-4 sm:py-6">
    <h1 class="text-2xl sm:text-3xl font-bold" style="color: var(--p-text-color)">Sources</h1>
    <p class="mt-2 text-base" style="color: var(--p-text-muted-color)">
      Create knowledge sources, edit their description and instructions, and control MCP visibility.
    </p>

    <Card class="mt-6">
      <template #title>
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <div v-if="!searchVisible" class="flex items-center gap-2">
            <span class="text-base">All sources</span>
            <Button
              type="button"
              text
              rounded
              size="small"
              icon="oi oi-search"
              aria-label="Search sources"
              @click="showSearch"
            />
          </div>
          <span
            v-else
            class="flex w-full items-center gap-2 rounded border-1 border-solid px-2 py-1 sm:w-72"
            style="border-color: var(--p-primary-color)"
          >
            <i class="oi oi-search text-sm" style="color: var(--p-text-muted-color)" aria-hidden="true" />
            <input
              ref="searchInput"
              v-model="searchQuery"
              type="text"
              class="ks-search-input flex-1"
              aria-label="Filter sources"
              placeholder="Filter by alias or description"
            />
            <Button type="button" text rounded size="small" icon="oi oi-times" aria-label="Clear the source filter" @click="clearSearch" />
          </span>
          <Button label="Create" icon="oi oi-plus" size="small" @click="createVisible = true" />
        </div>
      </template>
      <template #content>
        <DataTable
          :value="filteredSources"
          :loading="loading"
          size="small"
          data-key="alias"
          paginator
          :rows="10"
          sort-field="updatedAt"
          :sort-order="-1"
        >
          <Column header="Alias" sortable field="alias">
            <template #body="{ data }">
              <RouterLink :to="`/sources/${data.alias}`" class="font-mono">{{ data.alias }}</RouterLink>
            </template>
          </Column>
          <Column header="Description" field="description">
            <template #body="{ data }">
              <span v-if="data.description" class="block max-w-sm truncate" :title="data.description">{{ data.description }}</span>
              <span v-else style="color: var(--p-text-muted-color)">—</span>
            </template>
          </Column>
          <Column header="Entries" sortable field="entryCount" style="width: 6rem">
            <template #body="{ data }">{{ data.entryCount ?? 0 }}</template>
          </Column>
          <Column header="Public" style="width: 6rem">
            <template #body="{ data }">
              <Tag v-if="data.isPublic" value="public" severity="info" rounded />
            </template>
          </Column>
          <Column header="Updated" sortable field="updatedAt" style="width: 9rem">
            <template #body="{ data }">{{ formatDate(data.updatedAt) }}</template>
          </Column>
          <Column header="Actions" style="width: 8rem">
            <template #body="{ data }">
              <div class="flex gap-1">
                <Button
                  icon="oi oi-pencil"
                  size="small"
                  text
                  rounded
                  aria-label="Edit source"
                  title="Edit source"
                  @click="edit(data)"
                />
                <!-- no Admin role: the span carries the native tooltip a disabled button cannot show -->
                <span v-if="!auth.isAdmin" :title="ADMIN_ONLY_HINT" class="inline-flex">
                  <Button icon="oi oi-trash" severity="danger" size="small" text rounded aria-label="Delete source" disabled />
                </span>
                <Button
                  v-else
                  icon="oi oi-trash"
                  severity="danger"
                  size="small"
                  text
                  rounded
                  aria-label="Delete source"
                  title="Delete source"
                  :loading="removing.has(data.alias)"
                  @click="remove($event, data)"
                />
              </div>
            </template>
          </Column>
        </DataTable>
        <p v-if="!loading && filteredSources.length === 0" class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
          {{ sources.length === 0 ? "No knowledge sources yet." : "No sources match the search." }}
        </p>
      </template>
    </Card>

    <CreateKsDialog v-model:visible="createVisible" @created="load" />
  </section>
</template>
