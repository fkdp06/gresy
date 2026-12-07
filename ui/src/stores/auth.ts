// Auth store : the signed-in user's token + user
// snapshot. A Pinia store so the header, the dialog and the router guard share
// one source of truth. The JWT lives in localStorage under "gresy:token"
// (12 h lifetime — restore() re-validates via GET /v1/auth/me on boot; a
// stale/expired token is dropped silently). Logout is local only — the JWT is
// stateless and the API has no logout endpoint.
import { computed, ref, watch } from "vue";
import { defineStore } from "pinia";

import { apiLogin, apiMe, apiChangePassword, type AuthUser, type MePermission } from "@/api/client";

const TOKEN_KEY = "gresy:token";

function readStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null; // storage unavailable (private mode etc.)
  }
}

export const useAuthStore = defineStore("auth", () => {
  const token = ref<string | null>(readStoredToken());
  const user = ref<AuthUser | null>(null);
  const roles = ref<string[]>([]);
  /** The caller's permission rows (as the PRESENTED credential carries them —
   * a key with overrides shows the key's set); the Profile page previews them. */
  const permissions = ref<MePermission[]>([]);

  const isAuthed = computed(() => token.value !== null && user.value !== null);
  const isAdmin = computed(() => roles.value.includes("Admin"));
  // Admin + Editor manage ks/users (Editor is feed/edit only) — both see the
 // admin entry in the user menu (user's note on .
  const canManage = computed(() => isAdmin.value || roles.value.includes("Editor"));

  /** First letters of the full name ("Ada B" for "Ada Byron"); the seeded
   * admin has an empty fullName, so fall back to the username's first letter. */
  const avatarLabel = computed(() => {
    const name = user.value?.fullName.trim();
    if (name) {
      return name
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => part[0]!.toUpperCase())
        .slice(0, 2)
        .join(" ");
    }
    const username = user.value?.username ?? "";
    return username.slice(0, 1).toUpperCase();
  });

  /** Login: exchange credentials for a JWT, hold the user snapshot in memory. */
  async function signIn(username: string, password: string): Promise<LoginResult> {
    const res = await apiLogin(username, password);
    token.value = res.token;
    user.value = res.user;
    // /v1/auth/login answers no roles — fetch them from /me so the menu and
    // the route guard know what this user may do.
    const me = await apiMe(res.token);
    roles.value = me.roles;
    permissions.value = me.permissions;
    try {
      localStorage.setItem(TOKEN_KEY, res.token);
    } catch {
      // non-fatal: the session still works until the page reloads
    }
    return { passwordChangeRequired: res.passwordChangeRequired === true };
  }

  /** Re-validate the stored token on boot; memoized so the router guard and
   * the header share one call. A dead/expired token clears silently. */
  async function restore(): Promise<void> {
    if (restored) return;
    restored = true;
    const stored = token.value;
    if (!stored) return;
    try {
      const me = await apiMe(stored);
      user.value = me.user;
      roles.value = me.roles;
      permissions.value = me.permissions;
    } catch {
      signOut();
    }
  }

  let restored = false;

  /** Sign out: clear state + storage. No server call (stateless JWT). */
  function signOut(): void {
    token.value = null;
    user.value = null;
    roles.value = [];
    permissions.value = [];
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      // non-fatal
    }
    // Only a session OBSERVED being dropped counts as a sign-out (the home
    // page restores its chat context, which needs a successful /auth/me).
    if (wasAuthed) signedOut.value += 1;
    wasAuthed = false;
  }

  let wasAuthed = token.value !== null;
  watch(
    isAuthed,
    (authed) => {
      if (authed) wasAuthed = true;
    },
    { flush: "sync" },
  );
  /** Increments on every sign-out (expired token, logout, failed restore) — the
   * home page watches it to rebuild its chat context for the anonymous caller. */
  const signedOut = ref(0);

  /**
   * Refresh the permission snapshot from /v1/auth/me (the Profile page's
   * permissions tab re-reads on open — permissions change from the admin side).
   */
  async function refreshMe(): Promise<void> {
    if (!token.value) return;
    const me = await apiMe(token.value);
    user.value = me.user;
    roles.value = me.roles;
    permissions.value = me.permissions;
  }

  /** Profile edit: set own password (no current password required). */
  async function changePassword(newPassword: string): Promise<void> {
    await apiChangePassword(token.value!, newPassword);
  }

  return {
    token,
    user,
    roles,
    permissions,
    isAuthed,
    isAdmin,
    canManage,
    avatarLabel,
    signedOut,
    signIn,
    restore,
    signOut,
    refreshMe,
    changePassword,
  };
});

export interface LoginResult {
  /** True on the seeded admin's first login — the password must be changed. */
  passwordChangeRequired: boolean;
}
