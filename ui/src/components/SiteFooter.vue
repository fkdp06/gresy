<script setup lang="ts">
// Site footer: copyright (+ app version) + a link to the Swagger UI at /docs
// (served by the gresy server — same origin in production; the dev proxy
// forwards it).
const year = new Date().getFullYear();
const appVersion = __APP_VERSION__;
</script>

<template>
  <footer class="border-t-1 border-solid" style="border-color: var(--p-content-border-color)">
    <div
      class="app-container flex flex-row gap-2 items-center justify-between py-4 text-sm"
      style="color: var(--p-text-muted-color)"
    >
      <span class="truncate">© {{ year }} gresy <span class="opacity-60">v{{ appVersion }}</span> — MIT</span>
      <a href="/docs" class="inline-flex items-center gap-1 whitespace-nowrap no-underline!">
        <i class="oi oi-file" aria-hidden="true"></i>
        API docs
      </a>
    </div>
  </footer>
</template>
