// Console build: TanStack Start for the app shell, and a same-origin proxy so
// the browser never makes a cross-origin call to the AI Ops service.
//
// Why a proxy instead of CORS: the service deliberately has no CORS middleware —
// it assumes its own origin serves the UI. Keeping that assumption means the
// frontend can be pointed at any service host by changing one env var, and no
// backend change is needed to run the console separately during development.
//
// Build presets differ by how the console is delivered:
//
//  * `dev`   — vite dev server; the proxy below forwards /api to the service.
//  * `node`  — `npm run build && node .output/server/index.mjs`; a standalone
//              Node process that also carries the /api proxy, for running the
//              console beside the service on its own port.
//  * default — the TanStack/nitro default (Cloudflare) preset, used when the
//              console is not the delivery target.
//
// @lovable.dev/vite-tanstack-config already includes tanstackStart, viteReact,
// tailwindcss, tsConfigPaths, nitro, VITE_* injection, and the @ path alias.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

const SERVICE = process.env['AI_OPS_SERVICE_URL'] ?? "http://127.0.0.1:18090";

// Standalone Node build (no Cloudflare worker). Selected with AI_OPS_CONSOLE_PRESET=node.
//
// The preset string is `node`, not Nitro 2's `node-server`: Nitro 3 renamed it, and
// an unrecognised preset does NOT fail the build -- it silently falls back to
// `cloudflare-module`, which produces a worker entry that no `node` process can
// run. That failure mode looks exactly like "the config had no effect", so the
// name is pinned here with the reason.
const PRESET = process.env['AI_OPS_CONSOLE_PRESET'];
const nitroPreset = PRESET === "node" ? { preset: "node" } : undefined;

// `static` — the build used inside the product image: no Node process, the
// service serves the prerendered shell and its hashed assets from the same
// origin as /api. SPA mode keeps every route client-rendered, which is what the
// console already is: all data arrives through /api after hydration.
const STATIC = PRESET === "static";

export default defineConfig({
  tanstackStart: STATIC
    ? { spa: { enabled: true } }
    : {
        // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
        server: { entry: "server" },
      },
  // Omitted rather than set to undefined: exactOptionalPropertyTypes rejects the latter.
  ...(nitroPreset ? { nitro: nitroPreset } : {}),
  vite: {
    server: {
      proxy: {
        "/api": { target: SERVICE, changeOrigin: false, timeout: 120_000, proxyTimeout: 120_000 },
        "/healthz": { target: SERVICE, changeOrigin: false },
      },
    },
  },
});
