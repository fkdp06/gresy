import { createRouter, createWebHistory, type RouteRecordRaw } from "vue-router";

import PublicLayout from "@/layouts/PublicLayout.vue";
import { useAuthStore } from "@/stores/auth";

// Public home page, the profile page, the admin Users pages (/users
// list, /users/:id edit user — Admin only) and the Manage Sources pages
// (/sources list — Admin|Editor; /sources/:alias per-ks page —
// Admin|Editor|Author, matching the server's ks.read). Unknown paths
// fall back to home.
const routes: RouteRecordRaw[] = [
  {
    path: "/",
    component: PublicLayout,
    children: [
      {
        path: "",
        name: "home",
        component: () => import("@/views/HomeView.vue"),
        meta: { title: "gresy" },
      },
      {
        path: "profile",
        name: "profile",
        component: () => import("@/views/ProfileView.vue"),
        meta: { title: "gresy — profile", requiresAuth: true },
      },
      {
        path: "users",
        name: "users",
        component: () => import("@/views/UsersView.vue"),
        meta: { title: "gresy — users", roles: ["Admin"] },
      },
      {
        // the user menu's "Users" item targets /users (not this per-user page)
        path: "users/:id",
        name: "user-edit",
        component: () => import("@/views/UserEditView.vue"),
        meta: { title: "gresy — user", roles: ["Admin"] },
      },
      {
        path: "sources",
        name: "sources",
        component: () => import("@/views/SourcesView.vue"),
        meta: { title: "gresy — sources", roles: ["Admin", "Editor"] },
      },
      {
        // the sources list's Alias column targets /sources (not this per-ks page)
        path: "sources/:alias",
        name: "source-edit",
        component: () => import("@/views/SourceEditView.vue"),
        // the list page stays Admin|Editor; this per-ks page also admits
        // Authors (server ks.read: Admin|Editor|Author)
        meta: { title: "gresy — source", roles: ["Admin", "Editor", "Author"] },
      },
    ],
  },
  {
    path: "/:pathMatch(.*)*",
    redirect: "/",
  },
];

export const router = createRouter({
  history: createWebHistory(),
  routes,
});

// Auth guard: the first navigation awaits restore() (re-validates a stored
// token via /v1/auth/me exactly once); role-restricted routes redirect
// signed-out / under-privileged users home; authed-only routes (profile)
// redirect signed-out users home too.
//
// Sign-out is a navigation concern: App.vue watches the store's session and
// sends the user home whenever it is dropped on a guarded page, so this guard
// (re-run on that push) sees the cleared state.
let restored = false;

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  if (!restored) {
    restored = true;
    await auth.restore();
  }
  const roles = to.meta?.roles;
  if (Array.isArray(roles) && roles.length > 0 && !roles.some((role) => auth.roles.includes(role))) {
    return "/";
  }
  if (to.meta?.requiresAuth === true && !auth.isAuthed) {
    return "/";
  }
});

router.afterEach((to) => {
  const title = to.meta?.title;
  document.title = typeof title === "string" && title.length > 0 ? title : "gresy";
});
