<script setup lang="ts">
// Login dialog : opened from the header's Login
// button. Username + password, "Remember me" checkbox (stores the username), autofocus rules
// (username — or password when the username was prefilled), Enter submits,
// any failure toasts for 5 s (bottom-right, App.vue's <Toast />).
import Checkbox from "openvue/checkbox";
import Dialog from "openvue/dialog";
import InputText from "openvue/inputtext";
import Password from "openvue/password";
import Button from "openvue/button";
import { useToast } from "openvue/usetoast";
import { ref, watch } from "vue";

import { ApiError } from "@/api/client";
import { useAuthStore } from "@/stores/auth";

const REMEMBER_KEY = "gresy:username";

const visible = defineModel<boolean>("visible", { required: true });
const auth = useAuthStore();
const toast = useToast();

const username = ref("");
const password = ref("");
const remember = ref(false);
const busy = ref(false);
// Autofocus rule (username — or password when the username was prefilled) is
// expressed through the Dialog's own focus pass, not manual focus calls: the
// Dialog focuses the `[autofocus]` element after the open transition, so a
// nextTick() focus here would be overridden (falling back to the close button).
// TODO(openvue#753): revisit when openvue/dialog stops stealing focus from
// app-focused elements / ships focusOnShow + after-show — the autofocus
// bindings below are a workaround and can then be replaced with a plain
// focus() on open.
// https://github.com/openvi-foundation/openvue/issues/753
const focusPassword = ref(false);

function readRememberedUsername(): string | null {
  try {
    return localStorage.getItem(REMEMBER_KEY);
  } catch {
    return null;
  }
}

// Opening the dialog: prefill the remembered username, default the checkbox,
// and apply the autofocus rule — username field, unless it was prefilled
// (then the password field, per the task).
watch(visible, (open) => {
  if (!open) return;
  const remembered = readRememberedUsername();
  username.value = remembered ?? "";
  remember.value = remembered !== null;
  password.value = "";
  busy.value = false;
  focusPassword.value = remembered !== null;
});

async function submit(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    const result = await auth.signIn(username.value.trim(), password.value);
    // Remember-username is write-once per successful login: ticked stores,
    // unticked removes (next open then starts empty again).
    try {
      if (remember.value) localStorage.setItem(REMEMBER_KEY, username.value.trim());
      else localStorage.removeItem(REMEMBER_KEY);
    } catch {
      // storage unavailable — the login itself still stands
    }
    if (result.passwordChangeRequired) {
      // Seeded admin's first login — the API refuses nothing yet, but the
      // literal 'admin' password stops working after change-password (README ).
      toast.add({
        severity: "warn",
        summary: "Password change required",
        detail: "Set a real password before doing anything else — POST /v1/auth/change-password (Swagger at /docs).",
        life: 5000,
      });
    }
    visible.value = false;
  } catch (err) {
    // Any 400/401/429/5xx/network failure: one toast, 5 s, bottom-right.
    const message = err instanceof ApiError ? err.message : "Login failed";
    toast.add({ severity: "error", summary: "Login failed", detail: message, life: 5000 });
  } finally {
    busy.value = false;
  }
}

</script>

<template>
  <Dialog
    v-model:visible="visible"
    modal
    header="Sign in to gresy"
    :style="{ width: '25rem' }"
    :closable="!busy"
    :dismissable-mask="!busy"
  >
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <div class="flex flex-col gap-2">
        <label for="login-username" class="font-semibold text-sm">Username</label>
        <!-- TODO(openvue#753): the :autofocus bindings in this form work around
             openvue/dialog forcing focus onto the close button after the open
             transition. Revisit when the Dialog honours app-focused elements
             (or offers focusOnShow/after-show) — see the script comment above. -->
        <InputText
          id="login-username"
          v-model="username"
          autocomplete="username"
          :autofocus="!focusPassword"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <label for="login-password" class="font-semibold text-sm">Password</label>
        <Password
          id="login-password"
          v-model="password"
          autocomplete="current-password"
          :autofocus="focusPassword"
          :feedback="false"
          fluid
          :disabled="busy"
          toggle-mask
        />
      </div>

      <div class="flex items-center gap-2">
        <Checkbox v-model="remember" input-id="login-remember" binary />
        <label for="login-remember" class="text-sm">Remember me</label>
      </div>
      <div class="flex justify-end gap-2 mt-2">
        <Button type="button" label="Cancel" severity="secondary" :disabled="busy" @click="visible = false" />
        <Button type="submit" label="Sign in" :loading="busy" />
      </div>
    </form>
  </Dialog>
</template>
