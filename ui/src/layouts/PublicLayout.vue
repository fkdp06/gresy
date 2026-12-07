<script setup lang="ts">
// Public shell: header (logo / title+slogan / actions), routed view, footer.
// A thin composition surface — the zones live in their own components.
import AppHeader from "@/components/AppHeader.vue";
import SiteFooter from "@/components/SiteFooter.vue";
</script>

<template>
  <AppHeader />

  <main class="flex-1">
    <RouterView />
  </main>

  <SiteFooter />
</template>
