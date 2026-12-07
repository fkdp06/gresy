<script setup lang="ts">
// Profile page (user menu -> Profile), three tabs:
//   Profile     — identity PREVIEW only (username, full name, roles, member
//                 since) + the self-service password change. The display name
//                 is not editable from the UI.
//   Permissions — the caller's permission rows (preview, paginated): role and
//                 scope ("Every ks" or the ks alias resolved server-side).
//   API keys    — the caller's keys (paginated): name, created, last used,
//                 expiry, overrides, and a Remove button per row. Create
//                 opens CreateApiKeyDialog; keys are never editable.
// Pagination is fixed at 10 rows per page everywhere (no page-size selector —
// `rowsPerPageOptions` is deliberately omitted).
import Button from "openvue/button";
import Card from "openvue/card";
import Column from "openvue/column";
import DataTable from "openvue/datatable";
import Password from "openvue/password";
import Tab from "openvue/tab";
import TabList from "openvue/tablist";
import TabPanel from "openvue/tabpanel";
import TabPanels from "openvue/tabpanels";
import Tabs from "openvue/tabs";
import Tag from "openvue/tag";
import { useToast } from "openvue/usetoast";
import { onMounted, ref, watch } from "vue";

import ApiKeysPanel from "@/components/ApiKeysPanel.vue";
import FieldTooltip from "@/components/FieldTooltip.vue";
import { ApiError, apiMe, type MePermission } from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const toast = useToast();

const activeTab = ref("profile");

function failToast(summary: string, err: unknown): void {
  const message = err instanceof ApiError ? err.message : "Request failed";
  toast.add({ severity: "error", summary, detail: message, life: 5000 });
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

// ---- identity (preview only) ------------------------------------------------

const fullName = ref("");
watch(
  () => auth.user?.fullName,
  (name) => {
    fullName.value = name ?? "";
  },
  { immediate: true },
);

// ---- permissions tab ---------------------------------------------------------

const permissions = ref<MePermission[]>([]);
const permsLoading = ref(false);

async function loadPermissions(): Promise<void> {
  if (!auth.token || permsLoading.value) return;
  permsLoading.value = true;
  try {
    const me = await apiMe(auth.token);
    permissions.value = me.permissions;
  } catch (err) {
    failToast("Loading permissions failed", err);
  } finally {
    permsLoading.value = false;
  }
}

onMounted(() => void loadPermissions());

// ---- password ---------------------------------------------------------------

const newPassword = ref("");
const pwBusy = ref(false);

async function savePassword(): Promise<void> {
  if (pwBusy.value) return;
  pwBusy.value = true;
  try {
    await auth.changePassword(newPassword.value);
    newPassword.value = "";
    toast.add({ severity: "success", summary: "Password changed", detail: "Use the new password at the next login.", life: 5000 });
  } catch (err) {
    failToast("Password change failed", err);
  } finally {
    pwBusy.value = false;
  }
}
</script>

<template>
  <section class="app-container py-6 sm:py-12">
    <h1 class="text-2xl sm:text-3xl font-bold" style="color: var(--p-text-color)">Profile</h1>
    <p class="mt-2 text-base" style="color: var(--p-text-muted-color)">
      Signed in as <strong>{{ auth.user?.username }}</strong> — the username never changes.
    </p>

    <Tabs v-model:value="activeTab" class="mt-6">
      <TabList>
        <Tab value="profile">Profile</Tab>
        <Tab value="permissions">Permissions</Tab>
        <Tab value="api-keys">API keys</Tab>
      </TabList>
      <TabPanels>
        <!-- Profile: identity preview + password -->
        <TabPanel value="profile">
          <div class="flex flex-col gap-4 pt-4">
            <Card>
              <template #title>
                <span class="text-base">Account</span>
              </template>
              <template #content>
                <dl class="grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
                  <dt style="color: var(--p-text-muted-color)">Username</dt>
                  <dd class="font-mono">{{ auth.user?.username }}</dd>
                  <dt style="color: var(--p-text-muted-color)">Full name</dt>
                  <dd>{{ fullName || "—" }}</dd>
                  <dt style="color: var(--p-text-muted-color)">Roles</dt>
                  <dd class="flex flex-wrap gap-2">
                    <Tag v-for="role in auth.roles" :key="role" :value="role" severity="info" rounded />
                    <span v-if="auth.roles.length === 0" style="color: var(--p-text-muted-color)">
                      No roles — no access to any knowledge source.
                    </span>
                  </dd>
                  <dt style="color: var(--p-text-muted-color)">Member since</dt>
                  <dd>{{ formatDate(auth.user?.createdAt) }}</dd>
                </dl>
              </template>
            </Card>

            <Card>
              <template #title>
                <span class="text-base field-label-row">
                  Change password
                  <FieldTooltip
                    text="8–72 characters — no current password is required; the new password applies at the next sign-in."
                  />
                </span>
              </template>
              <template #content>
                <form class="flex flex-col gap-3 max-w-md" @submit.prevent="savePassword">
                  <Password
                    v-model="newPassword"
                    placeholder="New password (8–72 chars)"
                    :feedback="false"
                    fluid
                    :disabled="pwBusy"
                    toggle-mask
                    autocomplete="new-password"
                  />
                  <div>
                    <Button type="submit" label="Change password" size="small" :loading="pwBusy" />
                  </div>
                </form>
              </template>
            </Card>
          </div>
        </TabPanel>

        <!-- Permissions: preview only, 10 rows per page -->
        <TabPanel value="permissions">
          <div class="pt-4">
            <Card>
              <template #title>
                <span class="text-base">Your permissions</span>
              </template>
              <template #content>
                <DataTable :value="permissions" :loading="permsLoading" size="small" data-key="id">
                  <Column header="Role" style="width: 10rem">
                    <template #body="{ data }">
                      <Tag :value="data.role" severity="info" rounded />
                    </template>
                  </Column>
                  <Column header="Scope">
                    <template #body="{ data }">
                      <template v-if="data.ksId">
                        <span class="font-mono">{{ data.ksAlias ?? data.ksId }}</span>
                      </template>
                      <template v-else>
                        <Tag value="Every ks" severity="secondary" rounded />
                      </template>
                    </template>
                  </Column>
                </DataTable>
                <p v-if="!permsLoading && permissions.length === 0" class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
                  No permission rows — no access to any knowledge source.
                </p>
                <p class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
                  Permissions are managed by an administrator.
                </p>
              </template>
            </Card>
          </div>
        </TabPanel>

        <!-- API keys: paginated list + create / remove -->
        <TabPanel value="api-keys">
          <div class="pt-4">
            <ApiKeysPanel />
          </div>
        </TabPanel>
      </TabPanels>
    </Tabs>
  </section>
</template>
