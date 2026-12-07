<script setup lang="ts">
// Profile → API keys tab: the caller's keys (GET /v1/auth/api-keys) in a
// paginated table (fixed 10 rows per page — no page-size selector), a Create
// button opening CreateApiKeyDialog and a Remove button per row behind a
// confirmation (the plaintext is gone, so removal is forever). Keys are never
// editable: there is intentionally no edit affordance.
import Button from "openvue/button";
import Card from "openvue/card";
import Column from "openvue/column";
import DataTable from "openvue/datatable";
import Tag from "openvue/tag";
import { useConfirm } from "openvue/useconfirm";
import { useToast } from "openvue/usetoast";
import { onMounted, ref } from "vue";

import CreateApiKeyDialog from "@/components/CreateApiKeyDialog.vue";
import { ApiError, apiDeleteApiKey, apiListApiKeys, type ApiKeyPublic } from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const toast = useToast();
const confirm = useConfirm();

const keys = ref<ApiKeyPublic[]>([]);
const loading = ref(false);
const createVisible = ref(false);
const removing = ref<Set<string>>(new Set());

async function load(): Promise<void> {
  if (!auth.token) return;
  loading.value = true;
  try {
    keys.value = await apiListApiKeys(auth.token);
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Request failed";
    toast.add({ severity: "error", summary: "Loading API keys failed", detail: message, life: 5000 });
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());

function keyLabel(key: ApiKeyPublic): string {
  return key.name.trim() || "unnamed key";
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function formatDate(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "never" : d.toLocaleDateString();
}

function remove(event: Event, key: ApiKeyPublic): void {
  confirm.require({
    target: event.currentTarget as HTMLElement,
    header: "Revoke API key",
    message: `Revoke “${keyLabel(key)}”? The key stops working immediately and its permission overrides are deleted. This cannot be undone.`,
    icon: "oi oi-exclamation-triangle",
    rejectProps: { label: "Cancel", severity: "secondary", outlined: true },
    acceptProps: { label: "Revoke", severity: "danger" },
    accept: async () => {
      if (!auth.token || removing.value.has(key.id)) return;
      removing.value = new Set(removing.value).add(key.id);
      try {
        await apiDeleteApiKey(auth.token, key.id);
        await load();
        toast.add({ severity: "success", summary: "API key revoked", detail: keyLabel(key), life: 5000 });
      } catch (err) {
        const message = err instanceof ApiError ? err.message : "Request failed";
        toast.add({ severity: "error", summary: "Revoking the key failed", detail: message, life: 5000 });
      } finally {
        const next = new Set(removing.value);
        next.delete(key.id);
        removing.value = next;
      }
    },
  });
}
</script>

<template>
  <Card>
    <template #title>
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <span class="text-base">API keys</span>
        <Button label="Create" icon="oi oi-plus" size="small" @click="createVisible = true" />
      </div>
    </template>
    <template #content>
      <DataTable :value="keys" :loading="loading" size="small" data-key="id">
        <Column header="Name" sortable field="name">
          <template #body="{ data }">
            <span v-if="data.name">{{ data.name }}</span>
            <span v-else class="font-italic" style="color: var(--p-text-muted-color)">unnamed</span>
          </template>
        </Column>
        <Column header="Created" sortable field="createdAt" style="width: 12rem">
          <template #body="{ data }">{{ formatDateTime(data.createdAt) }}</template>
        </Column>
        <Column header="Last used" style="width: 12rem">
          <template #body="{ data }">{{ formatDateTime(data.lastUsedAt) }}</template>
        </Column>
        <Column header="Expires" style="width: 10rem">
          <template #body="{ data }">
            <span v-if="data.expiryDate">{{ formatDate(data.expiryDate) }}</span>
            <span v-else style="color: var(--p-text-muted-color)">never</span>
            <Tag v-if="data.expired" value="expired" severity="danger" rounded class="ml-1" />
          </template>
        </Column>
        <Column header="Permissions" style="width: 12rem">
          <template #body="{ data }">
            <span v-if="data.permissions.length === 0" style="color: var(--p-text-muted-color)">inherits your roles</span>
            <span v-else>{{ data.permissions.length }} override{{ data.permissions.length === 1 ? "" : "s" }}</span>
          </template>
        </Column>
        <Column header="" style="width: 7rem">
          <template #body="{ data }">
            <Button
              label="Remove"
              severity="danger"
              size="small"
              text
              :loading="removing.has(data.id)"
              @click="remove($event, data)"
            />
          </template>
        </Column>
      </DataTable>
      <p v-if="!loading && keys.length === 0" class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
        No API keys yet — create one to use gresy from scripts and AI tools.
      </p>
    </template>
  </Card>

  <CreateApiKeyDialog v-model:visible="createVisible" @created="load" />
</template>
