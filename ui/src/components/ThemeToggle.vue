<script setup lang="ts">
// Light/dark toggle; the scheme lives in useTheme (persisted, applied to
// <html> as the .app-dark class OpenVue's darkModeSelector keys off).
import Button from "openvue/button";

import { useTheme } from "@/composables/useTheme";

const { isDark, toggle } = useTheme();
</script>

<template>
  <Button
    rounded
    text
    severity="secondary"
    :icon="isDark ? 'oi oi-sun' : 'oi oi-moon'"
    :aria-label="isDark ? 'Switch to light theme' : 'Switch to dark theme'"
    @click="toggle"
  />
</template>
