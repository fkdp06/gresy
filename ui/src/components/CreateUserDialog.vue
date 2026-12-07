<script setup lang="ts">
// Admin → Users → Create: username, password (with a confirmation field) and
// an optional full name, POSTed to /v1/users. Client-side checks mirror the
// server's zod rules so the common mistakes never leave the dialog: username
// /^[a-z0-9][a-z0-9_.-]{0,31}$/, password 8–72 chars. Roles are NOT part of
// creation — the new account starts with NO access (no permission row = 403
// everywhere, public ks included), and an Admin adds
// assignments from the user's own page (/users/:id). Same dialog scaffolding
// as CreateApiKeyDialog.vue.
import Button from "openvue/button";
import Dialog from "openvue/dialog";
import InputText from "openvue/inputtext";
import Password from "openvue/password";
import { useToast } from "openvue/usetoast";
import { computed, ref, watch } from "vue";

import { ApiError, apiCreateUser } from "@/api/client";
import { useAuthStore } from "@/stores/auth";
import FieldTooltip from "@/components/FieldTooltip.vue";

const visible = defineModel<boolean>("visible", { required: true });
const emit = defineEmits<{ created: [] }>();

const auth = useAuthStore();
const toast = useToast();

const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 72;

const username = ref("");
const password = ref("");
const passwordConfirm = ref("");
const fullName = ref("");
const busy = ref(false);

const error = computed<string | null>(() => {
  if (username.value !== "" && !USERNAME_RE.test(username.value)) {
    return "Username: 1–32 chars, a lowercase letter or digit first, then lowercase letters, digits, '_', '.' or '-'.";
  }
  if (password.value !== "" && (password.value.length < PASSWORD_MIN || password.value.length > PASSWORD_MAX)) {
    return `Password must be ${PASSWORD_MIN}–${PASSWORD_MAX} characters.`;
  }
  if (passwordConfirm.value !== "" && passwordConfirm.value !== password.value) {
    return "The two passwords do not match.";
  }
  return null;
});

const valid = computed(
  () =>
    USERNAME_RE.test(username.value) &&
    password.value.length >= PASSWORD_MIN &&
    password.value.length <= PASSWORD_MAX &&
    passwordConfirm.value === password.value &&
    fullName.value.length <= 200,
);

watch(visible, (open) => {
  if (!open) return;
  username.value = "";
  password.value = "";
  passwordConfirm.value = "";
  fullName.value = "";
  busy.value = false;
});

function close(): void {
  if (busy.value) return;
  visible.value = false;
}

async function submit(): Promise<void> {
  if (busy.value || !valid.value || !auth.token) return;
  busy.value = true;
  try {
    await apiCreateUser(auth.token, {
      username: username.value,
      password: password.value,
      fullName: fullName.value.trim(),
    });
    emit("created");
    toast.add({ severity: "success", summary: "User created", detail: `${username.value} can sign in now.`, life: 5000 });
    visible.value = false;
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Creating the user failed";
    toast.add({ severity: "error", summary: "Creating the user failed", detail: message, life: 5000 });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    :visible="visible"
    modal
    header="Create user"
    :style="{ width: '32rem' }"
    :closable="!busy"
    :dismissable-mask="!busy"
    @update:visible="(v: boolean) => (v ? (visible = v) : close())"
  >
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-user-username" class="font-semibold text-sm">Username</label>
          <FieldTooltip
            text="1–32 chars: a lowercase letter or digit first, then lowercase letters, digits, '_', '.' or '-'.&#10;&#10;It never changes."
          />
        </div>
        <InputText
          id="new-user-username"
          v-model="username"
          maxlength="32"
          placeholder="e.g. ada.lovelace"
          autocomplete="off"
          fluid
          :disabled="busy"
          autofocus
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-user-password" class="font-semibold text-sm">Password</label>
          <FieldTooltip text="8–72 characters, stored bcrypt-hashed (72 is the bcrypt input limit)." />
        </div>
        <Password
          id="new-user-password"
          v-model="password"
          :maxlength="PASSWORD_MAX"
          placeholder="At least 8 characters"
          :feedback="false"
          toggle-mask
          autocomplete="new-password"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <label for="new-user-password-confirm" class="font-semibold text-sm">Confirm password</label>
        <Password
          id="new-user-password-confirm"
          v-model="passwordConfirm"
          :maxlength="PASSWORD_MAX"
          placeholder="Repeat the password"
          :feedback="false"
          toggle-mask
          autocomplete="new-password"
          fluid
          :disabled="busy"
        />
      </div>

      <div class="flex flex-col gap-2">
        <div class="field-label-row">
          <label for="new-user-full-name" class="font-semibold text-sm">Full name</label>
          <FieldTooltip text="Optional display name (max 200 chars) — an Admin can edit it later." />
        </div>
        <InputText
          id="new-user-full-name"
          v-model="fullName"
          maxlength="200"
          placeholder="Optional"
          fluid
          :disabled="busy"
        />
      </div>

      <p v-if="error" class="m-0 text-sm" style="color: var(--p-form-field-invalid-placeholder-color, var(--p-red-400))">
        {{ error }}
      </p>
      <p class="m-0 text-sm" style="color: var(--p-text-muted-color)">
        New accounts start with no access — add roles from the user's page after creating it.
      </p>

      <div class="flex justify-end gap-2 mt-2">
        <Button type="button" label="Cancel" severity="secondary" :disabled="busy" @click="close()" />
        <Button type="submit" label="Create user" :loading="busy" :disabled="!valid" />
      </div>
    </form>
  </Dialog>
</template>
