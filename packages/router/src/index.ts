// The public origin of a gadgets instance. Routes by path prefix to the workshop backend and
// whichever gatekeepers are bound, and serves the workshop frontend for everything else.
//
// Routing config IS the binding set: gatekeepers are discovered by scanning `GATEKEEPER_*` env
// keys, so installing a gatekeeper only requires re-deploying this worker with one more service
// binding — no code or config changes here.
//
// The same worker doubles as the dev router (`pnpm dev-server` at the repo root): dev has no
// `ASSETS` binding, so frontend requests fall through to the backend instead.

// gatekeeper-email's entrypoint: a WorkerEntrypoint whose optional email() handler is present.
type EmailEntrypoint = CloudflareWorkersModule.WorkerEntrypoint &
    Required<Pick<CloudflareWorkersModule.WorkerEntrypoint, "email">>;

export interface Env {
  WORKSHOP_BACKEND: Fetcher;
  /** Present in production (wrangler.jsonc assets stanza); absent in dev. */
  ASSETS?: Fetcher;
  /** Dormant until custom domains + Email Routing exist; the handler ships anyway. */
  GATEKEEPER_EMAIL?: Service<EmailEntrypoint>;
  /**
   * This Worker's version, injected by the service that installed the deployment (no config here
   * declares it). Typed structurally because its shape is not ours to guarantee.
   */
  CF_VERSION_METADATA?: { tag?: unknown };
  [key: string]: unknown;
}

/**
 * Carries the router's version tag to the backend, which reports it to admins as part of the
 * deployment's "modified" check. The backend's copy of this name is ROUTER_VERSION_HEADER in
 * packages/workshop-backend/src/deployment-updates.ts (the router does not depend on
 * workshop-shared). It is a display label, never authority: any request reaching the backend could
 * carry it, which is why the router overwrites whatever value a client sent.
 */
const ROUTER_VERSION_HEADER = "Cloudflare-OS-Router-Version";

/**
 * What workerd throws when a service binding's entrypoint is asked to `fetch` and defines none. A
 * runtime string nothing pins: should it drift, such a path goes back to failing as an uncaught
 * exception, as any other failure of a Gatekeeper's still does.
 */
const NO_FETCH_HANDLER = /does not define a fetch\(\) function|Handler does not export a fetch\(\) function/;

/** The content types `wrangler dev` gives the 500 it makes of a Worker's uncaught exception. */
const DEV_ERROR_TYPE = /^(?:text\/plain|application\/json)\b/;

/** Forwards `req` to the backend, stamped with this router's version tag. */
function forwardToBackend(req: Request, env: Env): Promise<Response> {
  const tag = env.CF_VERSION_METADATA?.tag;
  const headers = new Headers(req.headers);
  headers.set(ROUTER_VERSION_HEADER, typeof tag === "string" ? tag : "");
  return env.WORKSHOP_BACKEND.fetch(new Request(req, { headers }));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    for (const key of Object.keys(env)) {
      if (!key.startsWith("GATEKEEPER_")) continue;
      const suffix = key.slice("GATEKEEPER_".length).toLowerCase().replaceAll("_", "-");
      const prefix = `/gatekeeper/${suffix}`;
      if (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) {
        // A Gatekeeper that serves no pages has no fetch handler (it is reached over RPC alone),
        // and calling one fails. Its path is public, so that is a 404 like any other path nothing
        // serves, not an uncaught exception. The failure arrives thrown, or under `wrangler dev`
        // as the 500 it makes of the error, a JSON or plain text body that carries the message.
        let res: Response;
        try {
          res = await (env[key] as Fetcher).fetch(req);
        } catch (err) {
          if (err instanceof Error && NO_FETCH_HANDLER.test(err.message)) {
            return new Response("Not Found", { status: 404 });
          }
          throw err;
        }
        if (res.status === 500 && DEV_ERROR_TYPE.test(res.headers.get("Content-Type") ?? "") &&
            NO_FETCH_HANDLER.test((await res.clone().text()).slice(0, 2000))) {
          return new Response("Not Found", { status: 404 });
        }
        return res;
      }
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/") ||
        url.pathname === "/blueprint-screenshot" ||
        url.pathname.startsWith("/blueprint-screenshot/")) {
      return forwardToBackend(req, env);
    }

    // Note: gatekeeper OAuth redirects land on the gatekeeper Workers themselves, at
    // `/gatekeeper/<name>/oauth` (handled by the loop above) — there are no backend /auth
    // callbacks.

    if (env.ASSETS) {
      return env.ASSETS.fetch(req);
    }

    // Dev only: with no assets binding here, everything else goes to the backend.
    //
    // In `run-local` mode the backend has a static `assets` binding configured (with
    // `run_worker_first` for the API routes), so it serves the pre-built single-page app for these
    // frontend requests. In normal dev mode the backend has no assets and frontend requests aren't
    // expected here -- run the Vite dev server with `pnpm dev-client` and open localhost:3000
    // directly instead. (We don't try to forward to localhost:3000 becaues it doesn't work well:
    // Vite's HMR socket gets disconnected every time wrangler restarts workerd.)
    return forwardToBackend(req, env);
  },

  async email(message, env) {
    if (!env.GATEKEEPER_EMAIL) {
      message.setReject("No email gatekeeper is installed on this instance.");
      return;
    }
    await env.GATEKEEPER_EMAIL.email(message);
  },
} satisfies ExportedHandler<Env>;
