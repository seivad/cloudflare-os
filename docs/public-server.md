# Running Gadgets as a public, multi-user service

By default the Workshop uses built-in username/password accounts (or Cloudflare Access) and gives
every user unlimited AI usage — ideal for self-hosting. It can optionally run as a public,
multi-user service instead: users sign in with Google, GitHub, or Cloudflare, every account gets a
free daily allowance of AI usage, and once that runs out they connect their own Cloudflare account
and top up credits in the Cloudflare dashboard (their account is then billed for further usage).

Sign-in is provided by **authentication gatekeepers**: each auth-capable gatekeeper (Google, GitHub,
Cloudflare) uses its single OAuth app both to authenticate the user (by verified email) and to
connect the account's capabilities. There's no single switch — the pieces turn on independently:

| Configure | Effect |
| --- | --- |
| `AUTH_GATEKEEPERS=cloudflare,google,github` | Allowlists which connected gatekeepers may be used to sign in. Each shows a "Continue with …" button alongside username/password. |
| Each gatekeeper's OAuth credentials (on the gatekeeper Worker) | Required for that gatekeeper to actually authenticate. In dev, seeded from `GOOGLE_*` / `GITHUB_*` / `CLOUDFLARE_OAUTH_*` shell vars (see `run-dev-server.ts`). |
| `ENABLE_CLOUDFLARE_LIMITS=true` | Enables the free daily limit + Cloudflare-credits top-up flow. Billing reads a token from the connected Cloudflare gatekeeper. |
| `DISABLE_PASSWORD_AUTH=true` | Hides username/password, leaving gatekeeper sign-in only (ignored unless `AUTH_GATEKEEPERS` is non-empty, to avoid lockout). |
| `ADMIN_WORKSPACE_ACCESS_MAX=off\|metadata\|content` | The most admins may inspect of a workspace and of a user's account (`AdminApi.inspectWorkspace()`, `AdminApi.inspectUser()`); `off` turns inspection off whatever admins choose in the admin panel, and `content` lets them choose the level that adds a gadget's code and stored data. Default `metadata`; any other value counts as `off`. Set on the backend Worker (its vars, or `.dev.vars` locally); a deploy tool that rewrites the backend's variables must carry it, or it falls back to its default. See [admin-access.md](admin-access.md), which says where each kind of deployment sets it. |
| `ADMIN_AUDIT_RETENTION_MIN_DAYS=90` | The fewest days the admin audit log keeps a record; admins choose at least this in the admin panel. Default 90; at most 3650, and a larger value counts as 3650. Set on the backend Worker (its vars, or `.dev.vars` locally); a deploy tool that rewrites the backend's variables must carry it, or it falls back to its default. See [admin-access.md](admin-access.md), which says where each kind of deployment sets it. |

The primary account key is always the user's **verified email**: signing in with any allowlisted
gatekeeper that yields the same verified email maps to the same account.

For local development, set the required variables in a root `.dev.vars` file (gitignored,
`KEY=VALUE` per line); `pnpm run dev-server` loads it automatically. A minimal example:

```
ENABLE_CLOUDFLARE_LIMITS=true
PUBLIC_BASE_URL=http://localhost:8787
AUTH_GATEKEEPERS=cloudflare,google,github

# Each gatekeeper's OAuth app (client id/secret). In dev these seed the gatekeeper Workers:
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
CLOUDFLARE_OAUTH_CLIENT_ID=...
CLOUDFLARE_OAUTH_CLIENT_SECRET=...

# Platform AI Gateway used for the free tier:
CF_AI_GATEWAY=your-gateway
# The providers that are always on (any of anthropic, openai, google, cloudflare,
# cloudflare-auto-router, openrouter, aws-bedrock, ai-gateway-catalog). An admin can turn on others
# on the Models tab of /admin:
CF_AI_GATEWAY_PROVIDERS=anthropic,openai,google

# Required whenever CF_AI_GATEWAY is set:
CF_AI_GATEWAY_ACCOUNT_ID=...
# Required unless the WORKERS_AI binding carries gateway traffic (see below); always required
# for the google provider, and no substitute for the binding for ai-gateway-catalog:
CF_AI_GATEWAY_API_TOKEN=...
```

Gateway mode always requires `CF_AI_GATEWAY_ACCOUNT_ID`, plus a transport for gateway requests.
When the `WORKERS_AI` binding is present, the binding is that transport by default: its requests
are pre-authenticated in-account, so inference and cost-log reads need no API token. This is only
valid when the Gateway lives in the Worker's **own** account — binding requests can't reach
another account's Gateway, and the Worker cannot verify where the Gateway lives at runtime — so
deployments whose Gateway is in a different account must set `CF_AI_GATEWAY_USE_BINDING=false` to
opt out and route over HTTPS instead. Keep `WORKERS_AI` bound when you do: it is also what the
webFetch tool's document-to-Markdown conversion runs on, so unbinding it opts out of far more than
the gateway transport. Without the binding transport, set
`CF_AI_GATEWAY_API_TOKEN` — a token with AI Gateway Run and Read permissions so Gadgets can
execute models and report their costs (over HTTPS the Gateway may live in the Worker's own
account or a different one). The token stays required for the `google` provider regardless of the
binding (the model SDK adapter refuses the binding's fetch — note the platform config above enables
it, so the platform server itself still needs the token). The `ai-gateway-catalog` provider is the
opposite case: its models are reached through the binding alone, so a deployment that routes over
HTTPS can't list it in `CF_AI_GATEWAY_PROVIDERS`, and refuses its models if an admin turns it on.
Every provider, Workers AI included, routes through the same Gateway.

Which models the Gateway offers is managed on the **Models** tab of `/admin`, not in the
environment. `CF_AI_GATEWAY_PROVIDERS` names the providers that are always on, and an admin can
turn on the others there. A provider whose key the Gateway holds under **Provider Keys** is on as
well, for as long as it holds it: the Workshop asks the Gateway every ten minutes, behind the
requests it serves, with a request that sends no prompt (OpenAI's and Anthropic's model lists, OpenRouter's key endpoint), and only
removing the key turns such a provider off. **OpenRouter** (`openrouter`) runs on its Chat
Completions API through the Gateway, which also lets a user add a model with an OpenRouter key of
their own outside AI Gateway mode. **Amazon Bedrock** (`aws-bedrock`) runs only through a Gateway
that holds AWS credentials as an Amazon Bedrock provider key, which signs each request with them,
on the Gateway's unified Chat Completions route (Claude and Amazon Nova models today, without
reasoning levels); the Gateway has no request that tells whether it holds them, so Bedrock is on
only when `CF_AI_GATEWAY_PROVIDERS` lists it or an admin turns it on. Its suggested models are
Bedrock's global cross-region inference profiles; a regional one (`us.`, `eu.`, `au.`) can be added
under it. **AI Gateway catalog** (`ai-gateway-catalog`) serves the models of the Gateway's own
model catalog, named `<author>/<model>` (`google/gemini-4-argon`, `xai/grok-4.7`), which Cloudflare
bills through Unified Billing with no provider key. The Gateway serves them on none of its HTTP
routes, so each request goes through the `WORKERS_AI` binding's `run()` in Chat Completions
format, with the same attribution metadata as the other providers' requests, and without
reasoning levels. With no key to check for, it is on only when `CF_AI_GATEWAY_PROVIDERS` lists it
or an admin turns it on. Its suggested models are Gemini 4, Kimi K3.1 Pro, Grok 4.7 and Muse; any
other catalog ID can be added under it by hand. Their names end "(Unified)", as do those of the
suggested Anthropic and OpenAI models, which Unified Billing pays for where the Gateway holds no
key of theirs.

A Gateway [dynamic route](https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/)
can decide which model answers a request for one of those "(Unified)" models: it can give each
user of an email domain a daily budget, for example, and answer with a Workers AI model once it
is spent. `CF_AI_GATEWAY_ROUTE` names the route (`workshop` for `dynamic/workshop`), and
`CF_AI_GATEWAY_ROUTE_DOMAINS` optionally lists the email domains, separated by commas, whose
users are sent through it; with a route and no domains, every user is, and with no route nothing
changes. A user's domain is read from their email, which is their ID when they sign in through
Cloudflare Access or a sign-in gatekeeper; a password account's ID is a username, so its requests
never go through the route. The route is asked for thirteen models, named in each request's
metadata as the Gateway's catalog names them: `anthropic/claude-haiku-5.5`,
`anthropic/claude-sonnet-5.5`, `anthropic/claude-opus-5.5`, `openai/gpt-6-luna`,
`openai/gpt-6.1-terra`, `openai/gpt-6.1-sol`, `google/gemini-4-hydrogen`,
`google/gemini-4-carbon`, `google/gemini-4-argon`, `moonshotai/kimi-k3.1-pro`, `xai/grok-4.7`,
`meta/muse-spark-1.3` and `meta/muse-wonder-1.0`. The first six are the suggested Claude and GPT
models of the `anthropic` and `openai` providers, and the rest the suggested AI Gateway catalog
models. Every other model goes as it does with no route, and so do decision models and requests
billed to a user's own Cloudflare account.

A routed request goes as a catalog model's does, through the `WORKERS_AI` binding's `run()` in
Chat Completions format, the only format a route takes, with `dynamic/<route>` as its model. A
route therefore needs the binding transport, as `ai-gateway-catalog` does, and a Claude or GPT
model takes no reasoning level while it is routed, nor the prompt-cache marks its own API takes
(a routed GPT-6 Luna or GPT-6.1 Terra request asks for no reasoning, without which a route's
OpenAI model refuses a request that has tools; GPT-6.1 Sol cannot be asked for none, so the
route runs it by its catalog ID and it reasons as that decides). Of what the Workshop sends, the route sees the request's metadata alone,
five entries at most: `user`, the user's email; `model`, the model wanted; `domain`, the part of
the email after the `@`, in lowercase; `source`; and `gadgetId`, or `chatId` where there is no
gadget. The route must have a branch for each of the thirteen IDs, which
`ROUTABLE_CATALOG_MODELS` in `packages/workshop-backend/src/ai-models.ts` lists: a `model` with
no branch falls to whatever the route answers everything else with, so a model added to one list
is added to the other. The chat shows the model that was asked for, at its own name and limits,
and the Gateway's log of each request prices the model that answered.

Adding a model starts from the provider's own list: the **Model ID** field on the Models tab, and in
a user's **Add AI Model** dialog while users may add their own models, searches the models the
provider lists through the Gateway as it is typed into (OpenRouter's, Anthropic's and OpenAI's
lists, read with the Gateway's stored key; Workers AI's catalog), each with its price per million
tokens, context window and, for Workers AI, its rate. A pick fills in the model's ID, name and
limits. Only models that call tools and answer in text are listed, each list is read at most every
ten minutes, and no prompt is sent. A provider whose key the Gateway lacks says so, and the admin's
models.dev suggestions, where they are on, stand in for a list that can't be read. Bedrock and the
AI Gateway catalog have no list behind the Gateway, so their suggested models are offered. Each model is **Enabled**, **Hidden** (out of the model pickers, still
works where it is already in use) or **Disabled** (stops working everywhere, including existing
chats, gadget model bindings and scheduled tasks). The tab also sets reasoning levels and
compaction budgets, adds models the catalog doesn't list, and tests a provider or a model with
one real request. A decision model (Clef) has only a mode there: the settings and the test
apply to language models. The tab also orders the providers, and each provider's models, added
ones among them; the pickers list them in that order, and the first enabled model is the default
for a new user or chat. A provider or model left out of an order, such as one a later release adds,
follows the ordered ones in catalog order, the added models last.

A deployment can start with Models tab settings already in place: `ADMIN_CONFIG_SEED` is a JSON
object of the admin config's model fields (`modelModes`, `addedProviders`, `providerOrder`,
`addedModels`, `modelOrder`, `modelSettings`, `defaultReasoning`, `userModelsEnabled` and
`modelsDevSuggestions`), set as a secret or a JSON var. It decides those settings until an admin
changes one of them on the Models tab. Until then, a changed seed applies on the next deploy, and
other admin settings leave it in force. The first change stores the seeded values with it, and from
then on the tab alone decides. A deployment that had a stored config before the seed was supported
counts as changed already, so a seed never overrides its admins' choices. A seed that is not a JSON
object, or that names any other field, is ignored whole and logged. Previews take theirs from the
`PREVIEW_ADMIN_CONFIG_SEED` repository secret, and fail to deploy if it is not a JSON object.

The **AI Gateway Auto Router** provider (`cloudflare-auto-router`) adds one model, **Auto**,
which has the Gateway's [Auto Router](https://developers.cloudflare.com/ai-gateway/features/auto-router/)
pick the model behind each request by its difficulty and each candidate's cost. While the
provider is on and the model enabled, Auto leads the model pickers and is the default for a new
user or chat, unless an admin moves another provider above it. It picks among the models of the
other providers that are on, from
[the Gateway's pool](https://developers.cloudflare.com/ai-gateway/features/auto-router/#models),
which can include models this catalog doesn't list. The model's settings can instead list the
models it may pick, as the Gateway names them (`anthropic/claude-sonnet-5.5`, `anthropic/*`,
`openai/gpt-6-luna`, `@cf/*/*` for Workers AI); only models of providers that are on are
accepted, and a listed model drops out of the pool if its provider is turned off. Disabling one
model doesn't take it out of Auto's pool; list the models Auto may pick to leave it out. A name the
Gateway doesn't know fails every request, so press Test after saving a list; a pass names the
model that answered. Within a chat turn Auto keeps the model its first request got, so the
prompt cache holds. It takes no reasoning level, and each chat is priced by the Gateway's log of
the model that answered. A provider that is on but has no key in the Gateway runs on the
account's Cloudflare credits (Unified Billing) unless the Gateway requires provider credentials.
Auto Router routes to Anthropic, OpenAI and Workers AI models; while none of those providers is
on, Auto is not offered.

Disabling a model or turning a provider off is not a spend control while **Users may add their
own models** is on: a user can still add a model under any provider that is on, and it runs
through the deployment's Gateway. Turn that switch off to make the listed models the only ones.
An admin session can turn on any provider the Gateway serves.

The **Web Search** gatekeeper (`packages/gatekeeper-websearch`) spends money outside these
controls. Each search spends the deployment account's AI Gateway credits, or bills the operator's
Ceramic account when the gateway holds a Ceramic key. That gateway is the one its Worker's
`CF_AI_GATEWAY` names: the instance's gateway when the deploy service installs it, `default`
otherwise, unless you set it on that Worker. The free daily allowance and top-up flow do not apply
to it. Every new deploy
installs it, and under the default mode, **Optional**, onboarding offers it switched on to every
new user. On a public server, set it to **Disabled** in the admin Gatekeepers panel unless you
accept that spend. A change applies to each workspace when it next opens; uninstalling the Worker
stops searches at once.

When using `CF_AI_GATEWAY*` in local development, start the server with
`pnpm run dev-server -- --use-workers-ai-binding` so the server has a `WORKERS_AI` binding for
the webFetch tool's document-to-Markdown conversion and for the gateway transport above (without
it, gateway traffic falls back to HTTPS with `CF_AI_GATEWAY_API_TOKEN`). If your dev Gateway
lives in a different account than the binding, also set `CF_AI_GATEWAY_USE_BINDING=false` — keep
`--use-workers-ai-binding` on, since the Markdown conversion still needs the binding.
The same flag gives the Web Search gatekeeper its own `AI` binding, which it needs for every search.

Each gatekeeper's OAuth app must be registered with that gatekeeper's redirect URI (replace the host
with `PUBLIC_BASE_URL`):

- GitHub: `${PUBLIC_BASE_URL}/gatekeeper/github/oauth`
- Google: `${PUBLIC_BASE_URL}/gatekeeper/google/oauth`
- Cloudflare: `${PUBLIC_BASE_URL}/gatekeeper/cloudflare/oauth`

See [docs/oauth-signin.md](oauth-signin.md) and [docs/ai-gateway-billing.md](ai-gateway-billing.md)
for the full list of options, the free-tier / top-up behavior, and the storage bindings involved.

## Password accounts and sessions

Built-in password accounts are for self-hosting and local use; behind Cloudflare Access, or with
`DISABLE_PASSWORD_AUTH=true`, `login()` and `createAccount()` refuse and none of this applies.

- **The password rule** is `passwordProblem()` in `packages/workshop-shared/src/api.ts`: at least
  8 characters, among them a letter, a number and a special character. The sign-up page, the
  change-password form and `cf-os api create-account` apply it. The server cannot: a client sends
  argon2id of the password and never the password, so someone who writes their own client can give
  their own account any password, the empty one included. The server refuses only what is
  plainly no hash (anything but 32 bytes). What protects every account, whatever its password, is
  the wait below.
- **Wrong passwords** are counted per account, for `login()` and for `changePassword()`'s old
  password alike. Five in a row are free; each further one makes the next attempt wait, 30 seconds
  doubling to 15 minutes, and an attempt made during the wait fails untested. A right password
  clears the count, as does an hour without a wrong one. During the wait `login()` answers as it
  does for a wrong password or a name nobody has, so its answer never says whether an account
  exists; `changePassword()`, whose caller is signed in, says how long is left. Someone can use
  the wait to keep an account's owner from signing in for up to 15 minutes at a time; sessions
  already open are not affected.
- **A browser session** ends 30 days after its last use, and at once when its browser signs out
  (`AuthenticatedApi.logout()`). Changing the password ends every session but the one that changed
  it. A session made before sessions expired gets its 30 days the next time it is used. Signing
  out stops the token authenticating again; a connection already open with it lasts until it
  closes.
