<script setup lang="ts">
// Manage Sources → Create: alias (slug, immutable — it names the entry table
// and the MCP endpoint), description, AI guidance (appended to the MCP
// instructions), the embedding model (a config registry entry fetched from
// GET /v1/models — its dim fixes the entry table's vector(dim)) and the public
// switch. Client-side checks mirror the server's zod rules so the common
// mistakes never leave the dialog: alias /^[a-z0-9]+(-[a-z0-9]+)*$/ 1–20 chars.
// Server 400/409 messages (alias taken, no embedding configuration) surface
// verbatim in the toast. Same dialog scaffolding as CreateUserDialog.vue.
import Button from "openvue/button";
import Dialog from "openvue/dialog";
import InputText from "openvue/inputtext";
import Select from "openvue/select";
import Textarea from "openvue/textarea";
import ToggleSwitch from "openvue/toggleswitch";
import { useToast } from "openvue/usetoast";
import { computed, ref, watch } from "vue";

import { ApiError, apiCreateKs, apiListModels, type EmbeddingModelInfo } from "@/api/client";
import { useAuthStore } from "@/stores/auth";
import FieldTooltip from "@/components/FieldTooltip.vue";

const visible = defineModel<boolean>("visible", { required: true });
const emit = defineEmits<{ created: [] }>();

const auth = useAuthStore();
const toast = useToast();

const ALIAS_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ALIAS_MAX = 20;
const DESCRIPTION_MAX = 2000;
const INSTRUCTIONS_MAX = 4000;

const alias = ref("");
const description = ref("");
const instructions = ref("");
const models = ref<EmbeddingModelInfo[]>([]);
const modelsLoading = ref(false);
const selectedModel = ref<EmbeddingModelInfo | null>(null);
const isPublic = ref(false);
const busy = ref(false);

const error = computed<string | null>(() => {
  if (alias.value !== "" && !ALIAS_RE.test(alias.value)) {
    return "Alias: 1–20 chars, lowercase letters and digits, single hyphens between parts (none leading or trailing).";
  }
  return null;
});

const valid = computed(
  () =>
    ALIAS_RE.test(alias.value) &&
    alias.value.length <= ALIAS_MAX &&
    description.value.length <= DESCRIPTION_MAX &&
    instructions.value.length <= INSTRUCTIONS_MAX &&
    selectedModel.value !== null,
);

watch(visible, async (open) => {
  if (!open) return;
  alias.value = "";
  description.value = "";
  instructions.value = "";
  selectedModel.value = null;
  isPublic.value = false;
  busy.value = false;
  if (!auth.token) return;
  modelsLoading.value = true;
  try {
    models.value = await apiListModels(auth.token);
  } catch {
    models.value = []; // the picker stays empty and the create stays disabled
  } finally {
    modelsLoading.value = false;
  }
});

function close(): void {
  if (busy.value) return;
  visible.value = false;
}

async function submit(): Promise<void> {
  if (busy.value || !valid.value || !auth.token || !selectedModel.value) return;
  busy.value = true;
  try {
    const created = await apiCreateKs(auth.token, {
      alias: alias.value,
      description: description.value,
      instructions: instructions.value,
      model: selectedModel.value.name,
      // explicit cross-check — the registry entry must still agree with the
      // dim this dialog displayed when the model was picked
      dim: selectedModel.value.dim,
    });
    emit("created");
    toast.add({ severity: "success", summary: "Source created", detail: `${created.alias} is ready — feed it over the REST API or MCP.`, life: 5000 });
    visible.value = false;
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Creating the knowledge source failed";
    toast.add({ severity: "error", summary: "Creating the knowledge source failed", detail: message, life: 5000 });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    :visible="visible"
    modal
    header="Create knowledge source"
    :style="{ width: '32rem' }"
    :closable="!busy"
    :dismissable-mask="!busy"
    @update:visible="(v: boolean) => (v ? (visible = v) : close())"
  >
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-ks-alias" class="font-semibold text-sm">Alias</label>
          <FieldTooltip
            text="1–20 chars: lowercase letters and digits, single hyphens between parts (none leading or trailing).&#10;&#10;It never changes — it names the entry table and the MCP endpoint /mcp/ks/{alias}."
          />
        </div>
        <InputText
          id="new-ks-alias"
          v-model="alias"
          maxlength="20"
          placeholder="e.g. product-docs"
          autocomplete="off"
          fluid
          :disabled="busy"
          autofocus
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-ks-description" class="font-semibold text-sm">Description</label>
          <FieldTooltip
            text="What lives in this source (max 2000 chars). Shown in the MCP discovery directory and named in the default MCP instructions template."
          />
        </div>
        <Textarea
          id="new-ks-description"
          v-model="description"
          :maxlength="DESCRIPTION_MAX"
          rows="3"
          placeholder="What lives in this source?"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-ks-instructions" class="font-semibold text-sm">Instructions</label>
          <FieldTooltip
            text="Optional guidance appended after the default template in the MCP initialize instructions on every connection (max 4000 chars).&#10;&#10;Empty = the default template only — it names the source, its description, the caller's role and the tool hints."
          />
        </div>
        <Textarea
          id="new-ks-instructions"
          v-model="instructions"
          :maxlength="INSTRUCTIONS_MAX"
          rows="3"
          placeholder="Optional"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-ks-model" class="font-semibold text-sm">Embedding model</label>
          <FieldTooltip
            text="A logical name from the instance's embeddingModels registry.&#10;&#10;Its dimension fixes the entry table's vector(dim); model and dim are stamped at create and immutable afterwards."
          />
        </div>
        <Select
          id="new-ks-model"
          v-model="selectedModel"
          :options="models"
          option-label="name"
          placeholder="Embedding model"
          fluid
          :disabled="busy || modelsLoading"
          :loading="modelsLoading"
        />
        <p v-if="selectedModel" class="text-sm" style="color: var(--p-text-muted-color)">
          {{ selectedModel.provider }} · dim {{ selectedModel.dim }} — stamped at create, immutable afterwards.
        </p>
        <p v-else-if="models.length === 0 && !modelsLoading" class="text-sm" style="color: var(--p-text-muted-color)">
          No embedding models are configured on this instance.
        </p>
      </div>

      <div class="flex flex-col gap-2">
        <div class="flex items-center gap-2">
          <ToggleSwitch id="new-ks-public" v-model="isPublic" :disabled="busy" />
          <div class="field-label-row">
            <label for="new-ks-public" class="font-semibold text-sm">Public</label>
            <FieldTooltip text="Public sources are served on /mcp and /mcp/ks/{alias} without authentication." />
          </div>
        </div>
      </div>

      <p v-if="error" class="m-0 text-sm" style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400))">
        {{ error }}
      </p>

      <div class="flex justify-end gap-2 mt-2">
        <Button type="button" label="Cancel" severity="secondary" :disabled="busy" @click="close()" />
        <Button type="submit" label="Create source" :loading="busy" :disabled="!valid" />
      </div>
    </form>
  </Dialog>
</template>
