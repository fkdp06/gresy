# gresy ui

The [OpenVue](https://openvue.dev) SPA for gresy (Vue 3 + TypeScript + Vite + UnoCSS). What the REST API offers is documented in [README.md](../README.md).

- Served separately in dev (`npm run dev:ui` from the repo root, Vite on port 5173); in production the server serves the built `ui/dist` at `/` when config `uiDist` points at it (same origin, `index.html` fallback for client routes — see README.md "Deployment").
- Talks to the REST API in [server/](../server) (`/v1`, Swagger at `/docs`). The Vite dev server proxies `/v1`, `/docs`, `/docs-json`, `/health` and `/mcp` (every per-ks MCP endpoint under it) to `http://localhost:8080` (`GRESY_PORT` overrides the target port) — run `npm run dev` alongside, no CORS involved.
- Stack: [OpenVue](https://openvue.dev) 1.1 (community PrimeVue 4 fork, Aura preset) + UnoCSS (`presetWind3`, dark variant keyed off OpenVue's `.app-dark` selector). Colors in components come from OpenVue's semantic tokens (`--p-*`) so everything follows the active theme.

## Develop

```sh
npm install          # repo root — installs all workspaces
npm run dev:ui       # Vite dev server (http://localhost:5173)
npm run build:ui     # type-check (vue-tsc) + production build -> ui/dist
npm run typecheck    # server tsc + ui vue-tsc
```

## Layout

```
src/
├── main.ts            createApp -> Pinia -> OpenVue (Aura) -> ToastService -> router -> mount
├── App.vue            <Toast position="bottom-right" /> host + <RouterView />
├── api/               client.ts — typed fetch wrapper for /v1 (ApiError normalization)
├── stores/            auth.ts (Pinia) — token/user/roles, signIn/restore/signOut
├── router/            vue-router routes ('/', '/admin' placeholder w/ role guard; catch-all -> '/')
├── composables/       useTheme (light/dark, localStorage, .app-dark class)
├── layouts/           PublicLayout (header / view / footer)
├── components/        AppLogo, AppHeader, LoginDialog, UserMenu, ThemeToggle, SiteFooter, ApiKeysPanel, CreateApiKeyDialog
├── assets/styles/     base CSS on OpenVue's --p-* tokens
└── views/             HomeView (public home page), AdminView (placeholder), ProfileView (tabs: profile / permissions / API keys)
public/                favicon.ico, site.webmanifest; images/ (favicon PNG set, logo.png)
```

## Auth (SPA side)

- `POST /v1/auth/login` via `api/client.ts`; the JWT lives in `localStorage["gresy:token"]`
  (12 h lifetime) and is re-validated once per boot through `GET /v1/auth/me`
  (`stores/auth.ts` `restore()`, awaited by the router guard) — a stale token is dropped
  silently. Logout is local only (the JWT is stateless, no logout endpoint).
- "Remember me" (the login dialog checkbox) stores the username in
  `localStorage["gresy:username"]`, written on every successful login from the
  checkbox state (ticked = store, unticked = remove).
- The dialog toasts any failure (400/401/429/5xx/network) for 5 s, bottom-right; the
  seeded admin's `passwordChangeRequired` first login answers with a warn toast.
- The avatar menu (UserMenu.vue) lists Profile (every signed-in user), Admin
  (Admin/Editor) and Logout. The Profile page is three tabs: **Profile** —
  identity preview only (username, full name, roles, member since; the name is
  not editable from the UI) plus the password change
  (`POST /v1/auth/change-password`); **Permissions** — the caller's permission
  rows from `GET /v1/auth/me` (role + scope: "Every ks" or the server-resolved
  `ksAlias`), preview only; **API keys** — the caller's keys
  (`GET /v1/auth/api-keys`) with a Create dialog (`POST /v1/auth/api-keys`: name,
  optional expiry, optional permission overrides fed by the scoped `GET /v1/ks`;
  the plaintext is shown once with a copy button) and a Remove action behind a
  confirmation dialog (`POST /v1/auth/api-keys/{id}/delete`). Keys are never
  editable.
- Pagination is fixed at 10 rows per page on both tables — `rowsPerPageOptions`
  is deliberately omitted, so the paginator renders without a page-size selector.
