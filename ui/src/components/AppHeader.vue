<script setup lang="ts">
// Two-zone top bar: logo left, theme toggle + Login button /
// signed-in avatar menu right. The login dialog lives here — one instance,
// opened by the Login button regardless of the routed view.
import Button from "openvue/button";
import { ref } from "vue";

import AppLogo from "@/components/AppLogo.vue";
import LoginDialog from "@/components/LoginDialog.vue";
import ThemeToggle from "@/components/ThemeToggle.vue";
import UserMenu from "@/components/UserMenu.vue";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const loginVisible = ref(false);
</script>

<template>
  <header
    class="app-header sticky top-0 z-4 border-b-1 border-solid"
    style="
      height: var(--gresy-header-height);
      background: var(--p-content-background);
      border-color: var(--p-content-border-color);
    "
  >
    <div class="app-container h-full flex items-center justify-between gap-3">
      <AppLogo />

      <div class="flex items-center gap-2">
        <ThemeToggle />
        <UserMenu v-if="auth.isAuthed" @signout="loginVisible = false" />
        <Button v-else label="Login" severity="primary" size="small" @click="loginVisible = true" />
      </div>
    </div>

    <LoginDialog v-model:visible="loginVisible" />
  </header>
</template>

<style scoped>
.app-header {
  backdrop-filter: blur(8px);
}
</style>
