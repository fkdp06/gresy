<script setup lang="ts">
// Signed-in corner of the header: Avatar (initials) + popup menu with Profile
// (every signed-in user), Sources (Admin/Editor roles — canManage; the /sources
// pages call Editor+ endpoints), Users (Admin only — the /users management
// pages call Admin-only endpoints) and Logout.
import Avatar from "openvue/avatar";
import Menu from "openvue/menu";
import type { MenuItem } from "openvue/menuitem";
import { useToast } from "openvue/usetoast";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";

import { useAuthStore } from "@/stores/auth";

const emit = defineEmits<{ signout: [] }>();

const auth = useAuthStore();
const router = useRouter();
const toast = useToast();

const menu = ref<{ toggle: (event: Event) => void; overlayVisible?: boolean } | null>(null);

const items = computed<MenuItem[]>(() => {
  const list: MenuItem[] = [];
  list.push({
    label: "Profile",
    icon: "oi oi-user",
    command: () => void router.push("/profile"),
  });
  if (auth.canManage) {
    list.push({
      label: "Sources",
      icon: "oi oi-database",
      command: () => void router.push("/sources"),
    });
  }
  if (auth.isAdmin) {
    list.push({
      label: "Users",
      icon: "oi oi-users",
      command: () => void router.push("/users"),
    });
  }
  list.push({
    label: "Logout",
    icon: "oi oi-sign-out",
    command: () => {
      auth.signOut();
      toast.add({ severity: "info", summary: "Signed out", detail: "You are now signed out.", life: 5000 });
      emit("signout");
      // Any page the user was on may be guarded (or assume a signed-in
      // caller) — the home page is the only view that works anonymously.
      void router.push("/");
    },
  });
  return list;
});

function toggle(event: Event): void {
  menu.value?.toggle(event);
}
</script>

<template>
  <div class="flex items-center">
    <button
      type="button"
      class="cursor-pointer border-none bg-transparent p-1 rounded-full"
      :aria-label="`Account menu for ${auth.user?.username}`"
      aria-haspopup="true"
      :aria-expanded="menu?.overlayVisible ?? false"
      @click="toggle"
    >
      <Avatar :label="auth.avatarLabel" shape="circle" class="block" />
    </button>
    <Menu ref="menu" popup :model="items" aria-id="user-menu" />
  </div>
</template>
