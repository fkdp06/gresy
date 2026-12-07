<script setup lang="ts">
// Admin → Users: every active user with their roles in a paginated table
// (fixed 10 rows per page — `rowsPerPageOptions` deliberately omitted, same as
// every other table in the app). Roles come from GET /v1/permissions grouped by
// userId client-side (GET /v1/users carries no roles). Edit opens the dedicated
// user page (/users/:id); Delete is a soft delete behind a confirmation. The
// signed-in admin's own row has both actions disabled — self-management lives
// on the profile page, and the server answers 400 for it.
import Button from "openvue/button";
import Card from "openvue/card";
import Column from "openvue/column";
import DataTable from "openvue/datatable";
import Tag from "openvue/tag";
import { useConfirm } from "openvue/useconfirm";
import { useToast } from "openvue/usetoast";
import { computed, nextTick, onMounted, ref } from "vue";
import { useRouter } from "vue-router";

import CreateUserDialog from "@/components/CreateUserDialog.vue";
import {
  ApiError,
  apiDeleteUser,
  apiListPermissions,
  apiListUsers,
  type AuthUser,
  type UserPermissionRow,
} from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const router = useRouter();
const toast = useToast();
const confirm = useConfirm();

const SELF_HINT = "You cannot edit your own record here.";

const users = ref<AuthUser[]>([]);
const permissions = ref<UserPermissionRow[]>([]);
const loading = ref(false);
const createVisible = ref(false);
const removing = ref<Set<string>>(new Set());

// ---- in-card search -----------------------------------------------------------
// Same interaction as the home page's knowledge-sources panel search: the icon
// swaps the title for an inline filter input, the "x" clears it, and clicking
// the icon again closes it. Client-side over the loaded rows (10-ish users, no
// server round-trip needed) — filters the username and the full name,
// case-insensitive. Filtering only hides rows, never changes the user list.

const searchVisible = ref(false);
const searchQuery = ref("");
const searchInput = ref<HTMLInputElement | null>(null);

/** Searched rows: the server order with a case-insensitive username/full-name
 * filter layered on top. */
const filteredUsers = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return users.value;
  return users.value.filter(
    (u) => u.username.toLowerCase().includes(q) || u.fullName.toLowerCase().includes(q),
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

/** userId -> role names, in server order, duplicates dropped (one tag per role). */
const rolesByUser = computed<Map<string, string[]>>(() => {
  const map = new Map<string, Set<string>>();
  for (const row of permissions.value) {
    const set = map.get(row.userId) ?? new Set<string>();
    set.add(row.role);
    map.set(row.userId, set);
  }
  return new Map([...map].map(([id, set]) => [id, [...set]]));
});

function rolesOf(user: AuthUser): string[] {
  return rolesByUser.value.get(user.id) ?? [];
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
    // one round trip each — the list and the assignments land together
    const [userRows, permRows] = await Promise.all([apiListUsers(auth.token), apiListPermissions(auth.token)]);
    users.value = userRows;
    permissions.value = permRows;
  } catch (err) {
    failToast("Loading users failed", err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());

function isSelf(user: AuthUser): boolean {
  return user.id === auth.user?.id;
}

function edit(user: AuthUser): void {
  if (isSelf(user)) return;
  void router.push(`/users/${user.id}`);
}

function remove(event: Event, user: AuthUser): void {
  if (isSelf(user)) return;
  confirm.require({
    target: event.currentTarget as HTMLElement,
    header: "Delete user",
    message: `Delete “${user.username}”? The user can no longer sign in and disappears from every listing. This cannot be undone from the UI.`,
    icon: "oi oi-exclamation-triangle",
    rejectProps: { label: "Cancel", severity: "secondary", outlined: true },
    acceptProps: { label: "Delete", severity: "danger" },
    accept: async () => {
      if (!auth.token || removing.value.has(user.id)) return;
      removing.value = new Set(removing.value).add(user.id);
      try {
        await apiDeleteUser(auth.token, user.id);
        await load();
        toast.add({ severity: "success", summary: "User deleted", detail: `${user.username} can no longer sign in.`, life: 5000 });
      } catch (err) {
        failToast("Deleting the user failed", err);
      } finally {
        const next = new Set(removing.value);
        next.delete(user.id);
        removing.value = next;
      }
    },
  });
}
</script>

<template>
  <section class="app-container py-4 sm:py-6">
    <h1 class="text-2xl sm:text-3xl font-bold" style="color: var(--p-text-color)">Users</h1>
    <p class="mt-2 text-base" style="color: var(--p-text-muted-color)">
      Create accounts, edit display names and passwords, and manage role assignments.
    </p>

    <Card class="mt-6">
      <template #title>
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <div v-if="!searchVisible" class="flex items-center gap-2">
            <span class="text-base">All users</span>
            <Button
              type="button"
              text
              rounded
              size="small"
              icon="oi oi-search"
              aria-label="Search users"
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
              aria-label="Filter users"
              placeholder="Filter by username or full name"
            />
            <Button type="button" text rounded size="small" icon="oi oi-times" aria-label="Clear the user filter" @click="clearSearch" />
          </span>
          <Button label="Create" icon="oi oi-plus" size="small" @click="createVisible = true" />
        </div>
      </template>
      <template #content>
        <DataTable
          :value="filteredUsers"
          :loading="loading"
          size="small"
          data-key="id"
          paginator
          :rows="10"
          sort-field="createdAt"
          :sort-order="-1"
        >
          <Column header="Username" sortable field="username">
            <template #body="{ data }">
              <div class="flex items-center gap-2">
                <span class="font-mono">{{ data.username }}</span>
                <Tag v-if="data.id === auth.user?.id" value="you" severity="secondary" rounded />
              </div>
            </template>
          </Column>
          <Column header="Full name" sortable field="fullName">
            <template #body="{ data }">
              <span v-if="data.fullName">{{ data.fullName }}</span>
              <span v-else style="color: var(--p-text-muted-color)">—</span>
            </template>
          </Column>
          <Column header="Roles">
            <template #body="{ data }">
              <div class="flex flex-wrap gap-1">
                <Tag v-for="role in rolesOf(data)" :key="role" :value="role" severity="info" rounded />
                <span v-if="rolesOf(data).length === 0" class="text-sm" style="color: var(--p-text-muted-color)">
                  no ks access
                </span>
              </div>
            </template>
          </Column>
          <Column header="Created" sortable field="createdAt" style="width: 9rem">
            <template #body="{ data }">{{ formatDate(data.createdAt) }}</template>
          </Column>
          <Column header="Actions" style="width: 8rem">
            <template #body="{ data }">
              <!-- own row: the span carries the native tooltip a disabled button cannot show -->
              <span v-if="isSelf(data)" :title="SELF_HINT" class="inline-flex gap-1">
                <Button icon="oi oi-pencil" size="small" text rounded aria-label="Edit user" disabled />
                <Button icon="oi oi-trash" severity="danger" size="small" text rounded aria-label="Delete user" disabled />
              </span>
              <div v-else class="flex gap-1">
                <Button
                  icon="oi oi-pencil"
                  size="small"
                  text
                  rounded
                  aria-label="Edit user"
                  title="Edit user"
                  @click="edit(data)"
                />
                <Button
                  icon="oi oi-trash"
                  severity="danger"
                  size="small"
                  text
                  rounded
                  aria-label="Delete user"
                  title="Delete user"
                  :loading="removing.has(data.id)"
                  @click="remove($event, data)"
                />
              </div>
            </template>
          </Column>
        </DataTable>
        <p v-if="!loading && filteredUsers.length === 0" class="mt-3 text-sm" style="color: var(--p-text-muted-color)">
          {{ users.length === 0 ? "No users yet." : "No users match the search." }}
        </p>
      </template>
    </Card>

    <CreateUserDialog v-model:visible="createVisible" @created="load" />
  </section>
</template>
