import { defineConfig, presetWind3 } from "unocss";

// UnoCSS utilities on top of OpenVue's theming: layout/spacing/responsive
// classes here; colors come from OpenVue's semantic CSS variables (--p-*)
// so components follow the active preset + light/dark scheme automatically.
// Dark variant keys off the same .app-dark class OpenVue's darkModeSelector
// uses (deni pattern) — one class flip drives both systems.
export default defineConfig({
  presets: [presetWind3({ dark: { light: ".app-light", dark: ".app-dark" } })],
  shortcuts: {
    "app-container": "mx-auto w-full max-w-6xl px-4 sm:px-6",
  },
});
