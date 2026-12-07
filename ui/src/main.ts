import { createApp } from "vue";
import { createPinia } from "pinia";

import OpenVue from "openvue/config";
import Aura from "@openvue/themes/aura";
import ToastService from "openvue/toastservice";
import ConfirmationService from "openvue/confirmationservice";

import "@openvue/openicons/openicons.css";
import "@openvue/openicons/openicons-compat.css";
import "virtual:uno.css";
import "./assets/styles/main.css";

import App from "./App.vue";
import { router } from "./router";

// gresy SPA entry (deni pattern, trimmed to what the app needs): OpenVue with
// the Aura preset + the .app-dark darkModeSelector (the inline script in
// index.html flips that class before first paint), Pinia for the auth store,
// ToastService for the 5 s error/warn toasts, ConfirmationService for the
// revoke-key confirmation dialog (Profile page).
const app = createApp(App);

app.use(createPinia());
app.use(router);
app.use(OpenVue, {
  theme: {
    preset: Aura,
    options: {
      darkModeSelector: ".app-dark",
      cssLayer: false,
    },
  },
});
app.use(ToastService);
app.use(ConfirmationService);

app.mount("#app");
