import { computed, readonly, shallowRef } from "vue";

// Light/dark scheme state, persisted in localStorage under "gresy:scheme".
// The selector class (.app-dark on <html>) is applied here at runtime and by
// the inline bootstrap script in index.html before first paint — this
// composable re-reads the stored value so both paths stay in sync.
export type Scheme = "light" | "dark";

const STORAGE_KEY = "gresy:scheme";

function readStoredScheme(): Scheme {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "dark" || raw === "light") return raw;
  } catch {
    // storage unavailable (private mode etc.) — fall through to default
  }
  return "light";
}

const scheme = shallowRef<Scheme>("light");

function apply(value: Scheme): void {
  scheme.value = value;
  document.documentElement.classList.toggle("app-dark", value === "dark");
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // non-fatal: the toggle still works for this session
  }
}

export function useTheme() {
  const isDark = computed(() => scheme.value === "dark");

  function restore(): void {
    apply(readStoredScheme());
  }

  function toggle(): void {
    apply(scheme.value === "dark" ? "light" : "dark");
  }

  return { scheme: readonly(scheme), isDark, restore, toggle };
}
