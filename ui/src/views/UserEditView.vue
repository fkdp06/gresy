<script setup lang="ts">
// Admin → Users → one user (/users/:id): account facts (username read-only,
// member since), the display name (POST /users/{id}/update), a new password
// (POST /users/{id}/password, optional) and the role assignments
// (POST /users/{id}/permissions — full replace). The caller's own record is not
// editable here: it redirects to the list (the profile page owns self-service).
//
// The Admin role is an invariant, not a row to edit: a user holding it sees one
// fixed read-only row, "Admin — every ks". The server keeps it that way —
// Admin is always exactly one record with a nullable ks column ({ Admin, null }),
// and a replacement carrying Admin in any other shape is a 400.
import Button from "openvue/button";
import Card from "openvue/card";
import InputText from "openvue/inputtext";
import Password from "openvue/password";
import Select from "openvue/select";
import Tag from "openvue/tag";
import { useToast } from "openvue/usetoast";
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";

import {
  ApiError,
  ROLES,
  apiGetUser,
  apiGetUserPermissions,
  apiListKs,
  apiSetUserPermissions,
  apiSetUserPassword,
  apiUpdateUser,
  type AccessibleKs,
  type AuthUser,
  type UserPermissionAssignment,
} from "@/api/client";
import FieldTooltip from "@/components/FieldTooltip.vue";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToast();

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 72;
/** Assignable roles: Admin is granted by the fixed row, never picked per row. */
const ROLE_OPTIONS = ROLES.filter((role) => role !== "Admin");

interface KsOption {
  label: string;
  value: string | null;
}

/** One editable assignment row; ksId null = every ks. */
interface AssignmentRow {
  role: string;
  ksId: string | null;
}

const userId = computed(() => String(route.params.id ?? ""));

const user = ref<AuthUser | null>(null);
const loading = ref(false);
const notFound = ref(false);

const fullName = ref("");
const nameBusy = ref(false);
const nameSaved = ref(false);

const newPassword = ref("");
const passwordBusy = ref(false);

const assignments = ref<AssignmentRow[]>([]);
const hasAdmin = ref(false);
const permsBusy = ref(false);
const ksList = ref<AccessibleKs[]>([]);
const ksLoading = ref(false);

const ksOptions = computed<KsOption[]>(() => [
  { label: "Every ks", value: null },
  ...ksList.value.map((ks) => ({ label: ks.alias, value: ks.id })),
]);

function failToast(summary: string, err: unknown): void {
  const message = err instanceof ApiError ? err.message : "Request failed";
  toast.add({ severity: "error", summary, detail: message, life: 5000 });
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

function ksOptionFor(ksId: string | null): KsOption {
  return ksOptions.value.find((o) => o.value === ksId) ?? { label: ksId ?? "Every ks", value: ksId };
}

function ksLabel(ksId: string | null): string {
  if (ksId === null) return "Every ks";
  return ksList.value.find((ks) => ks.id === ksId)?.alias ?? ksId;
}

async function load(): Promise<void> {
  if (!auth.token) return;
  // the list rejects self-management too — never render an editable own record
  if (userId.value === auth.user?.id) {
    toast.add({
      severity: "info",
      summary: "That is your own account",
      detail: "Manage your own profile from the Profile page.",
      life: 5000,
    });
    void router.replace("/users");
    return;
  }
  loading.value = true;
  notFound.value = false;
  try {
    const [found, perms] = await Promise.all([
      apiGetUser(auth.token, userId.value),
      apiGetUserPermissions(auth.token, userId.value),
    ]);
    user.value = found;
    fullName.value = found.fullName;
    hasAdmin.value = perms.some((p) => p.role === "Admin");
    assignments.value = perms.filter((p) => p.role !== "Admin").map((p) => ({ role: p.role, ksId: p.ksId }));
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound.value = true;
    else failToast("Loading the user failed", err);
  } finally {
    loading.value = false;
  }
}

async function loadKs(): Promise<void> {
  if (!auth.token) return;
  ksLoading.value = true;
  try {
    ksList.value = await apiListKs(auth.token);
  } catch {
    ksList.value = []; // the picker just offers "Every ks"; existing rows keep their ids
  } finally {
    ksLoading.value = false;
  }
}

onMounted(() => {
  void load();
  void loadKs();
});

// ---- full name --------------------------------------------------------------

const nameDirty = computed(() => user.value !== null && fullName.value !== user.value.fullName);

async function saveName(): Promise<void> {
  if (nameBusy.value || !auth.token || !nameDirty.value) return;
  nameBusy.value = true;
  try {
    user.value = await apiUpdateUser(auth.token, userId.value, fullName.value);
    fullName.value = user.value.fullName;
    nameSaved.value = true;
    toast.add({ severity: "success", summary: "Full name saved", life: 5000 });
  } catch (err) {
    failToast("Saving the full name failed", err);
  } finally {
    nameBusy.value = false;
  }
}

// ---- password ---------------------------------------------------------------

const passwordError = computed<string | null>(() => {
  const len = newPassword.value.length;
  if (len === 0 || (len >= PASSWORD_MIN && len <= PASSWORD_MAX)) return null;
  return `Password must be ${PASSWORD_MIN}–${PASSWORD_MAX} characters.`;
});

async function savePassword(): Promise<void> {
  if (passwordBusy.value || !auth.token || passwordError.value !== null || newPassword.value.length === 0) return;
  passwordBusy.value = true;
  try {
    await apiSetUserPassword(auth.token, userId.value, newPassword.value);
    newPassword.value = "";
    toast.add({ severity: "success", summary: "Password set", detail: "The user signs in with the new password.", life: 5000 });
  } catch (err) {
    failToast("Setting the password failed", err);
  } finally {
    passwordBusy.value = false;
  }
}

// ---- permissions ------------------------------------------------------------

function addAssignment(): void {
  assignments.value.push({ role: "Reader", ksId: null });
}

function removeAssignment(index: number): void {
  assignments.value.splice(index, 1);
}

/** Client-side mirror of the server's NULL-safe uniqueness check. */
function duplicateRow(): AssignmentRow | null {
  const seen = new Set<string>();
  for (const row of assignments.value) {
    const key = `${row.role}|${row.ksId ?? ""}`;
    if (seen.has(key)) return row;
    seen.add(key);
  }
  return null;
}

const duplicate = computed(() => duplicateRow());

async function savePermissions(): Promise<void> {
  if (permsBusy.value || !auth.token || duplicate.value !== null) return;
  permsBusy.value = true;
  try {
    const wanted: UserPermissionAssignment[] = assignments.value.map((row) => ({ role: row.role, ksId: row.ksId }));
    // the Admin row is fixed: saving an Admin user keeps exactly that one row
    if (hasAdmin.value) wanted.unshift({ role: "Admin", ksId: null });
    const saved = await apiSetUserPermissions(auth.token, userId.value, wanted);
    hasAdmin.value = saved.some((p) => p.role === "Admin");
    assignments.value = saved.filter((p) => p.role !== "Admin").map((p) => ({ role: p.role, ksId: p.ksId }));
    toast.add({ severity: "success", summary: "Permissions saved", life: 5000 });
  } catch (err) {
    failToast("Saving permissions failed", err);
  } finally {
    permsBusy.value = false;
  }
}
</script>

<template>
  <section class="app-container py-6 sm:py-12">
    <div class="flex items-center gap-2">
      <Button
        icon="oi oi-arrow-left"
        severity="secondary"
        text
        rounded
        aria-label="Back to users"
        title="Back to users"
        @click="router.push('/users')"
      />
      <h1 class="text-2xl sm:text-3xl font-bold" style="color: var(--p-text-color)">
        {{ user ? user.username : "User" }}
      </h1>
    </div>

    <p v-if="loading" class="mt-2 text-base" style="color: var(--p-text-muted-color)">Loading…</p>
    <p v-else-if="notFound" class="mt-2 text-base" style="color: var(--p-text-muted-color)">
      This user does not exist or was deleted.
    </p>

    <div v-else-if="user" class="mt-6 flex flex-col gap-4">
      <Card>
        <template #title>
          <span class="text-base">Account</span>
        </template>
        <template #content>
          <dl class="grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
            <dt style="color: var(--p-text-muted-color)">Username</dt>
            <dd class="font-mono">{{ user.username }}</dd>
            <dt style="color: var(--p-text-muted-color)">Member since</dt>
            <dd>{{ formatDate(user.createdAt) }}</dd>
          </dl>
        </template>
      </Card>

      <Card>
        <template #title>
          <span class="text-base field-label-row">
            Full name
            <FieldTooltip
              text="Display name shown for the account (max 200 chars) — the only editable user field; the username never changes."
            />
          </span>
        </template>
        <template #content>
          <form class="flex flex-col sm:flex-row gap-2 max-w-xl" @submit.prevent="saveName">
            <InputText
              id="user-full-name"
              v-model="fullName"
              maxlength="200"
              placeholder="Display name"
              class="flex-1"
              :disabled="nameBusy"
              @input="nameSaved = false"
            />
            <Button type="submit" label="Save" size="small" :icon="nameSaved ? 'oi oi-check' : undefined" :loading="nameBusy" :disabled="!nameDirty" />
          </form>
        </template>
      </Card>

      <Card>
        <template #title>
          <span class="text-base field-label-row">
            Password
            <FieldTooltip
              text="8–72 characters. No current password is required — the user signs in with the new password at once."
            />
          </span>
        </template>
        <template #content>
          <form class="flex flex-col gap-3 max-w-md" @submit.prevent="savePassword">
            <Password
              v-model="newPassword"
              :maxlength="PASSWORD_MAX"
              placeholder="New password (8–72 chars)"
              :feedback="false"
              fluid
              toggle-mask
              autocomplete="new-password"
              :disabled="passwordBusy"
            />
            <p v-if="passwordError" class="m-0 text-sm" style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400))">
              {{ passwordError }}
            </p>
            <div>
              <Button
                type="submit"
                label="Set password"
                size="small"
                :loading="passwordBusy"
                :disabled="newPassword.length === 0 || passwordError !== null"
              />
            </div>
          </form>
        </template>
      </Card>

      <Card>
        <template #title>
          <div class="flex items-center justify-between gap-3 flex-wrap">
            <span class="text-base field-label-row">
              Permissions
              <FieldTooltip
                text="Saving replaces ALL assignments with the rows listed here (full replace).&#10;&#10;Admin is the fixed single row — “Admin — every ks” — it is never picked per row."
              />
            </span>
            <Button
              type="button"
              label="Add assignment"
              icon="oi oi-plus"
              size="small"
              text
              :disabled="permsBusy || hasAdmin"
              @click="addAssignment"
            />
          </div>
        </template>
        <template #content>
          <div class="flex flex-col gap-3">
            <!-- Admin: the fixed single row, read-only -->
            <div v-if="hasAdmin" class="flex flex-col gap-1">
              <div class="flex items-center gap-2">
                <Tag value="Admin" severity="info" rounded />
                <Tag value="Every ks" severity="secondary" rounded />
              </div>
              <p class="m-0 text-sm" style="color: var(--p-text-muted-color)">
                Admin is always one record with a nullable ks column — it cannot be scoped to a single ks or combined
                with other roles.
              </p>
            </div>

            <div
              v-for="(row, i) in assignments"
              :key="i"
              class="flex items-start gap-2"
            >
              <Select
                v-model="row.role"
                :options="[...ROLE_OPTIONS]"
                placeholder="Role"
                class="w-full"
                :style="{ maxWidth: '9rem' }"
                :disabled="permsBusy"
              />
              <Select
                :model-value="ksOptionFor(row.ksId)"
                :options="ksOptions"
                option-label="label"
                placeholder="Scope"
                class="w-full"
                :filter="ksOptions.length > 6"
                :loading="ksLoading"
                :disabled="permsBusy"
                @update:model-value="(opt: KsOption) => (row.ksId = opt?.value ?? null)"
              />
              <Button
                type="button"
                icon="oi oi-trash"
                severity="danger"
                text
                size="small"
                aria-label="Remove assignment"
                title="Remove assignment"
                :disabled="permsBusy"
                @click="removeAssignment(i)"
              />
            </div>

            <p v-if="!hasAdmin && assignments.length === 0" class="m-0 text-sm" style="color: var(--p-text-muted-color)">
              No assignments — the user has no access to any knowledge source.
            </p>
            <p v-if="duplicate" class="m-0 text-sm" style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400))">
              {{ duplicate.role }} on {{ ksLabel(duplicate.ksId) }} is listed twice.
            </p>

            <div>
              <Button
                type="button"
                label="Save permissions"
                size="small"
                :loading="permsBusy"
                :disabled="duplicate !== null"
                @click="savePermissions"
              />
            </div>
          </div>
        </template>
      </Card>
    </div>
  </section>
</template>
