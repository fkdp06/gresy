<script setup lang="ts">
// Profile → API keys → Create: name (optional), expiry (optional DatePicker,
// past dates not pickable) and optional permission-override rows (role + ks
// scope; none = the key inherits the owner's roles). After a successful
// POST /v1/auth/api-keys the dialog flips to a result view holding the
// plaintext key — shown exactly once, with a copy button — and the keys list
// is refreshed on close.
import Button from "openvue/button";
import DatePicker from "openvue/datepicker";
import Dialog from "openvue/dialog";
import InputText from "openvue/inputtext";
import Message from "openvue/message";
import Select from "openvue/select";
import { useToast } from "openvue/usetoast";
import { computed, ref, watch } from "vue";

import {
  ApiError,
  apiCreateApiKey,
  apiListKs,
  type AccessibleKs,
  type ApiKeyPermission,
} from "@/api/client";
import { useAuthStore } from "@/stores/auth";
import FieldTooltip from "@/components/FieldTooltip.vue";

const visible = defineModel<boolean>("visible", { required: true });
const emit = defineEmits<{ created: [] }>();

const auth = useAuthStore();
const toast = useToast();

const ROLE_OPTIONS = ["Admin", "Editor", "Author", "Reader"] as const;

interface KsOption {
  label: string;
  value: string | null;
}

interface OverrideRow {
  role: string;
  ksOption: KsOption | null;
}

const name = ref("");
const expiry = ref<Date | null>(null);
const overrides = ref<OverrideRow[]>([]);
const ksList = ref<AccessibleKs[]>([]);
const ksLoading = ref(false);
const busy = ref(false);
/** Plaintext key after a successful create — null until then (result view). */
const createdKey = ref<string | null>(null);
const copied = ref(false);

const ksOptions = computed<KsOption[]>(() => [
  { label: "Every ks", value: null },
  ...ksList.value.map((ks) => ({ label: ks.alias, value: ks.id })),
]);

const today = new Date();

watch(visible, async (open) => {
  if (!open) return;
  name.value = "";
  expiry.value = null;
  overrides.value = [];
  createdKey.value = null;
  copied.value = false;
  busy.value = false;
  if (!auth.token) return;
  ksLoading.value = true;
  try {
    ksList.value = await apiListKs(auth.token);
  } catch {
    ksList.value = []; // the picker just offers "Every ks" — the create still works
  } finally {
    ksLoading.value = false;
  }
});

function addOverride(): void {
  overrides.value.push({ role: "Reader", ksOption: ksOptions.value[0] ?? null });
}

function removeOverride(index: number): void {
  overrides.value.splice(index, 1);
}

function close(): void {
  if (busy.value) return;
  visible.value = false;
}

async function submit(): Promise<void> {
  if (busy.value || !auth.token) return;
  busy.value = true;
  try {
    const permissions: ApiKeyPermission[] = overrides.value.map((row) => ({
      role: row.role,
      ksId: row.ksOption?.value ?? null,
    }));
    // duplicate (role, ksId) pairs are rejected server-side — check here first
    const seen = new Set<string>();
    for (const p of permissions) {
      const id = `${p.role}|${p.ksId ?? ""}`;
      if (seen.has(id)) {
        toast.add({
          severity: "error",
          summary: "Duplicate permission",
          detail: `${p.role}${p.ksId ? ` on ${rowLabel(p.ksId)}` : " (every ks)"} is listed twice`,
          life: 5000,
        });
        return;
      }
      seen.add(id);
    }
    const res = await apiCreateApiKey(auth.token, {
      name: name.value.trim(),
      permissions,
      expiryDate: expiry.value ? expiry.value.toISOString() : null,
    });
    createdKey.value = res.apiKey;
    emit("created");
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Creating the key failed";
    toast.add({ severity: "error", summary: "Creating the API key failed", detail: message, life: 5000 });
  } finally {
    busy.value = false;
  }
}

function rowLabel(ksId: string): string {
  return ksList.value.find((ks) => ks.id === ksId)?.alias ?? ksId;
}

async function copyKey(): Promise<void> {
  if (!createdKey.value) return;
  try {
    await navigator.clipboard.writeText(createdKey.value);
    copied.value = true;
    toast.add({ severity: "success", summary: "Copied", detail: "The API key is on your clipboard.", life: 5000 });
  } catch {
    toast.add({ severity: "error", summary: "Copy failed", detail: "Select the key text and copy it manually.", life: 5000 });
  }
}
</script>

<template>
  <Dialog
    :visible="visible"
    modal
    :header="createdKey ? 'API key created' : 'Create API key'"
    :style="{ width: '32rem' }"
    :closable="!busy"
    :dismissable-mask="!busy"
    @update:visible="(v: boolean) => (v ? (visible = v) : close())"
  >
    <!-- Result view: the plaintext, exactly once -->
    <div v-if="createdKey" class="flex flex-col gap-3">
      <Message severity="warn" :closable="false">
        Copy this key now — it is shown only once. Only a hash is stored, so it cannot be recovered later.
      </Message>
      <code class="block break-all p-3 rounded text-sm font-mono" style="background: var(--p-content-hover-background)">
        {{ createdKey }}
      </code>
      <div class="flex justify-end gap-2">
        <Button :label="copied ? 'Copied' : 'Copy key'" :icon="copied ? 'oi oi-check' : 'oi oi-copy'" @click="copyKey" />
        <Button label="Done" severity="secondary" @click="close()" />
      </div>
    </div>

    <!-- Create form -->
    <form v-else class="flex flex-col gap-4" @submit.prevent="submit">
      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="api-key-name" class="font-semibold text-sm">Name</label>
          <FieldTooltip text="Display name for the key, e.g. 'my laptop', 'ci-bot' (max 100 chars, optional)." />
        </div>
        <InputText
          id="api-key-name"
          v-model="name"
          maxlength="100"
          placeholder="e.g. my laptop, ci-bot"
          fluid
          :disabled="busy"
          autofocus
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="api-key-expiry" class="font-semibold text-sm">Expires</label>
          <FieldTooltip
            text="Optional expiry date/time.&#10;&#10;Empty = never expires. A past expiry is inert: the key authenticates to nothing until it is updated."
          />
        </div>
        <DatePicker
          id="api-key-expiry"
          v-model="expiry"
          show-time
          hour-format="24"
          :min-date="today"
          :manual-input="false"
          placeholder="Never expires"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="font-semibold text-sm field-label-row">
            Permissions
            <FieldTooltip
              text="Optional override rows (role + ks scope) for this key.&#10;&#10;Rows REPLACE your roles for the key — capped by what you can do yourself; no rows = the key can do everything you can."
            />
          </span>
          <Button type="button" label="Add override" icon="oi oi-plus" size="small" text :disabled="busy" @click="addOverride" />
        </div>
        <div v-for="(row, i) in overrides" :key="i" class="flex items-start gap-2">
          <Select
            v-model="row.role"
            :options="[...ROLE_OPTIONS]"
            placeholder="Role"
            class="w-full"
            :style="{ maxWidth: '9rem' }"
            :disabled="busy"
          />
          <Select
            v-model="row.ksOption"
            :options="ksOptions"
            option-label="label"
            placeholder="Scope"
            class="w-full"
            :filter="ksOptions.length > 6"
            :loading="ksLoading"
            :disabled="busy"
          />
          <Button
            type="button"
            icon="oi oi-trash"
            severity="danger"
            text
            size="small"
            aria-label="Remove permission override"
            :disabled="busy"
            @click="removeOverride(i)"
          />
        </div>
      </div>

      <div class="flex justify-end gap-2 mt-2">
        <Button type="button" label="Cancel" severity="secondary" :disabled="busy" @click="close()" />
        <Button type="submit" label="Create key" :loading="busy" />
      </div>
    </form>
  </Dialog>
</template>
