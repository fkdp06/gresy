<script setup lang="ts">
// App root: routing decides the layout; the <Toast /> and <ConfirmDialog />
// hosts live here once so every view (and the login dialog) shares the
// bottom-right toast stack and the confirmation dialog (Profile → API keys).
//
// Sign-out redirect: the router guard only runs on a NAVIGATION, so dropping
// the session (Logout, an expired token) while sitting on a guarded page would
// leave that page rendered. Watch the session here and leave such pages for the
// home page — guarded = requiresAuth (profile) or role-restricted (admin).
import ConfirmDialog from "openvue/confirmdialog";
import Toast from "openvue/toast";
import { watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const router = useRouter();
const route = useRoute();

function guarded(): boolean {
  const meta = route.meta;
  return meta.requiresAuth === true || (Array.isArray(meta.roles) && meta.roles.length > 0);
}

watch(
  () => auth.isAuthed,
  (authed) => {
    if (!authed && guarded()) void router.push("/");
  },
  { flush: "sync" },
);
</script>

<template>
  <Toast position="bottom-right" />
  <ConfirmDialog />
  <RouterView />
</template>
