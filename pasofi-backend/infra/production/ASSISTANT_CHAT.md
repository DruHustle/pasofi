# AI Help through Onesa AI

This is an **unactivated integration candidate**. The ordinary reviewed FAQ and
WhatsApp help remain available independently. No provider, account, billing
change, private runtime inspection or live inference is performed by adding
this source. A successful fixture does not qualify production AI.

## Public contract and authority

| Public route | Assistant route | Meaning |
| --- | --- | --- |
| `GET /api/help` | `GET /v1/help` | Existing reviewed FAQ; no model dependency |
| `GET /api/help/chat/availability` | `GET /v1/help/chat/availability` | `{version:1,available:boolean}`; configured and explicitly qualified access only, **not a live inference/health probe** |
| `POST /api/help/chat` | `POST /v1/help/chat` | Bounded guest conversation through the dedicated Onesa consumer |

POST accepts only `message` (1–1000 Unicode code points, nonblank) and optional
`history` (at most six `{role,content}` messages, roles `user` or `assistant`).
The current message plus all history is at most 6000 code points. Each history
entry is nonblank. Control characters other than tab/newline/carriage return,
unpaired surrogates, additional fields and query parameters are rejected.
The chat-only body ceiling is 32 KiB, allowing 6000 ordinary four-byte Unicode
characters plus the small JSON envelope. Other assistant routes retain 16 KiB.
The Vercel/native transport ceiling remains 32 KiB. An unusually escaped wire
representation can hit the byte ceiling before the character ceiling.

Success is `{version:1,mode:"ai",answer,sources?}`. `answer` is actual plain text
from a completed, real Onesa inference, nonblank and at most 4000 code points.
The provider does not have to manufacture JSON inside its answer. Optional
`sources` contains at most three `{id,question}` entries from the server's
reviewed FAQ corpus (ID `[a-z][a-z0-9-]{0,63}`, question at most 200 characters).
The UI labels these **Related help**: they are selected by the server from
grounding, not supplied by the model, and are not proof for every generated claim.
HTML, Markdown links and instructions in model text grant no authority.

| Failure | Public response |
| --- | --- |
| Invalid body/query | 400 `invalid_help_chat_request` |
| Body too large | 413 `request_too_large` |
| Foreign or missing POST Origin | 403 `help_chat_unavailable` |
| Local capacity/rate limit or upstream admission limit | 429 `help_chat_rate_limited`, integer `Retry-After` bounded to 1–300 seconds |
| Disabled, unqualified, missing configuration, expired/revoked consumer, provider outage, bad response or deadline | 503 `help_chat_unavailable` |

Responses are `no-store`. There is no account prerequisite or customer lookup.
The native public-operation policy omits the customer cookie and permits these
routes during a pending logout; both native and Vercel policies reject chat
responses that try to set account cookies. Vercel and the private web gateway
strip browser account/staff cookies and Authorization on these routes. POST
requires one exact configured `PUBLIC_ORIGIN` or explicit
`PUBLIC_ORIGIN_ALIASES` entry; a query/body cannot choose an origin or provider.

The system grounding contains reviewed public product guidance, published map
facts and the shared support contact. History is untrusted conversation. There
are no tools, account/payment lookups, voucher redemption, network actions or
cross-service authority. Paper-cash voucher **purchase** retains its existing
guest path without account/email/phone; voucher **redemption** uses the existing
account flow when available. The model must not invent current availability,
prices or successful actions. This is a limited guidance feature, not an agent
with operational authority; model text can still be mistaken.

## Existing Onesa consumer contract

The fixed server-only destination is
`https://platform.onesa.eu/api/v1/inference/completions`. The adapter sends one
POST with exact Origin `https://platform.onesa.eu`, the dedicated
`onesa_session` cookie, its `X-CSRF-Token`, and only:

```json
{"messages":[{"role":"system","content":"reviewed grounding"},{"role":"user","content":"question"}],"model_id":"default"}
```

No browser cookie is imported, no provider API key is accepted, and no alternate
destination/model, redirect, tool, streaming option or automatic retry exists.
TLS verification is explicit. Only identity-encoded JSON up to 64 KiB is read.
The adapter requires `onesa-inference-v1`, `outcome: completed`, canonical UUID,
bounded model/usage metadata and `real_inference:true` with a supported real
backend (`ollama`, `vllm`, `cloudflare`). Mock or contradictory metadata, invalid
UTF-8, private credential reflection and oversized/partial text fail closed.
This validates the upstream contract; only live acceptance can confirm the
actual commissioned model and deployment state.

Reviewed upstream source is Onesa AI main
`7480f8220a42524c1c5230c12016e771575c2973`:
[consumer API](https://github.com/DruHustle/onesa-ai-platform/blob/7480f8220a42524c1c5230c12016e771575c2973/onesa-ai-platform-backend/app/consumer_api.py),
[portable consumer](https://github.com/DruHustle/onesa-ai-platform/blob/7480f8220a42524c1c5230c12016e771575c2973/onesa-ai-platform-backend/app/consumer.py),
[authentication](https://github.com/DruHustle/onesa-ai-platform/blob/7480f8220a42524c1c5230c12016e771575c2973/onesa-ai-platform-backend/app/auth.py),
and [configuration](https://github.com/DruHustle/onesa-ai-platform/blob/7480f8220a42524c1c5230c12016e771575c2973/onesa-ai-platform-backend/app/config.py).
This source exposes no application bearer-key provisioning contract. It requires
an active, approved dedicated identity, exact Origin/CSRF and the opt-in
`ONESA_CONSUMER_INFERENCE_ENABLED` route. It does not establish that a PasoFi
consumer or currently working default model already exists. Existing historical
provider acceptance is not current activation evidence.

## Deadlines and local admission

| Boundary | Chat POST | Other operations |
| --- | --- | --- |
| Assistant to Onesa | 20-second total, one attempt; abort on caller disconnect | No model call for FAQ/availability |
| Vercel proxy | 25-second total | Existing 8 seconds |
| Private web and public/Vercel/hotspot nginx | Exact chat location has 25-second upstream read/send | Existing settings unchanged |
| Web/mobile client | 30 seconds for exact chat POST | Existing 10 seconds |
| iOS URLSession | Separate ephemeral request/resource deadline of 30 seconds | Existing 10-second session |
| Android | 30-second total/read; existing connect/write limits | Existing 10-second total and 8-second connect/read/write |

The shared Vercel function's maximum duration is 30 seconds to accommodate this
route; it does not raise other proxy operation deadlines. Vercel's
[official duration documentation](https://vercel.com/docs/functions/configuring-functions/duration)
lists a 300-second Hobby limit with Fluid Compute as reviewed for this change;
the 30-second declaration is within that published limit. No plan upgrade or paid activation is
required for a 30-second declaration; actual deployment still needs verification.

Each assistant process admits at most eight chats per IP per minute, two active
chats per IP, two active chats globally and 30 chats globally per minute. The
availability route permits 60 reads per IP per minute. Address state is capped
at 2048 entries and expires after its minute window when idle. Only explicit
private proxy CIDRs can supply the client IP. No prompt/user identifier is stored
in the rate buckets. Cancellation/completion releases active slots; admitted
attempts still count against the minute budget.

These conservative, process-local limits protect a small deployment and are
not capacity qualification or globally distributed quotas. Customers behind one
hotspot/NAT share a budget and the active slots; when only a slot
is busy the refusal asks for a five-second wait, not a minute. Multiple replicas multiply the
local budget; coordinate any scaling with the upstream database-backed admission
limits. Adjust limits only after measured capacity, cost and shared-IP fairness
review; never treat the native marker as an authenticated quota exemption.

## Protected deployment configuration

The base stack stays disabled and internal. The optional
`assistant-chat.compose.yaml` overlay grants egress **only to assistant** and
mounts two explicit files. It preserves existing service/database networks and
adds no host port. An egress bridge provides connectivity; the code's fixed HTTPS
destination is not a substitute for an operator network allowlist if required.

| Setting or file | Requirement |
| --- | --- |
| `PASOFI_ASSISTANT_CHAT_ENABLED` | Exactly `true` only for approved activation; default `false` |
| `PASOFI_ASSISTANT_CHAT_QUALIFIED` | Exactly `true` only after current consumer/model acceptance; default `false` |
| `PASOFI_ASSISTANT_ONESA_SESSION_FILE` | `/run/secrets/assistant_onesa_session` |
| `PASOFI_ASSISTANT_ONESA_CSRF_FILE` | `/run/secrets/assistant_onesa_csrf` |
| Protected host files | `${PAMOFI_SECRETS_DIR}/assistant_onesa_session` and `assistant_onesa_csrf`, dedicated approved consumer values only |
| `PASOFI_ASSISTANT_EGRESS_SUBNET` | Explicit reviewed non-overlapping private IPv4 CIDR |
| `PUBLIC_ORIGIN`, `PUBLIC_ORIGIN_ALIASES` | Exact qualified PasoFi origins; hotspot origin must be explicitly listed |
| `PAMOFI_TRUST_PROXY_CIDRS` | Existing private services subnet, never arbitrary public forwarded headers |

Production `entrypoint.mjs` allowlists these two file-backed credentials and
rejects direct raw environment values. It reads the files only at process start;
they must remain outside Git/logs/public artifacts, with protected directory and
file access readable by the existing container identity. Do not put them in
Vercel, Vite, client bundles, account stores, diagnostic recordings or shell
arguments. The process receives loaded values internally; no endpoint returns
them. Do not reuse owner/browser sessions, MCP credentials, customer credentials
or provider API keys. The new adapter never provisions or refreshes credentials.

## Activation and renewal boundary

An authorized operator must complete these steps before either enabling flag is
set. If any prerequisite is unavailable, keep chat disabled and retain FAQ and
WhatsApp; do not route around identity, billing or infrastructure access checks.

1. Verify the current deployed Onesa source/contract and exact public origin,
   commissioned open-weight default model, consumer route enablement and limits.
   `/health` and `/ready` can support operational evidence but do not prove
   successful generation or consumer authorization. A signed-in owner browser
   does not prove a dedicated application credential exists.
2. Provision/approve a dedicated PasoFi consumer identity through Onesa's
   supported operator and shared-identity process. No credential-issuing endpoint
   or workload API key is supplied by this integration. Verify that this identity
   has only the access required for the consumer contract; do not copy an owner's
   cookie to fill a missing provisioning workflow.
3. Store the dedicated session and its matching CSRF token in the two protected
   files. Record expiry and a responsible renewal owner without recording values.
   Upstream sessions default to 24 hours (configured range 1–168), and shared
   identity can shorten that lifetime. A one-time copied token is not a durable
   operating plan.
4. Qualify synthetic public questions with the intended model and identity in an
   explicitly authorized environment. Retain sanitized status, source and model
   identity evidence, response bounds, actual real inference, cancellation,
   unavailability, expiry/revocation and 429 behavior. Verify no prompt or secret
   in application/gateway logs. Complete current data-processing/retention review
   for Onesa and its selected provider; do not assume zero retention.
5. Review/render the optional overlay with protected files, verify network/host
   scope and exact origins, then activate only the assistant deployment through
   the normal guarded release procedure. Verify real guest web and installed
   iOS/Android chat, FAQ/WhatsApp fallback, pending-logout access and unchanged
   account/payment deadlines before declaring the feature live.

For renewal, current upstream supports authenticated
`POST /api/v1/auth/refresh` with the existing dedicated session, exact Onesa Origin
and session-bound CSRF. It revokes the old session under a lock and issues a new
`onesa_session` plus matching `onesa_csrf` cookie. It still validates the identity;
an expired/revoked shared sign-in can require the approved sign-in process again.
It is **not** a key-generation or identity-bypass route. The upstream portable
consumer and this adapter do not automate renewal.

The authorized credential operator must serialize rotation, capture the new
pair directly into protected storage, replace both files as one coordinated
deployment change, and restart/recreate only the affected assistant through the
existing guarded procedure so it loads the matching pair. Do not log/echo cookie
headers, maintain two racing refreshers, or keep retrying a consumed token.
Until a supported provisioning and renewal workflow is commissioned, live AI
remains blocked. Roll back by setting `PASOFI_ASSISTANT_CHAT_ENABLED=false` and
redeploying the assistant; revoke the dedicated session through its owner when
appropriate. Existing FAQ and WhatsApp do not depend on those credentials.

## Retention and verification limits

PasoFi stores no chat transcript in its database or browser persistence and adds
no prompt/answer logging. Message history exists in the active UI and request
memory. The assistant uses `logger:false`, and the private web chat location
explicitly disables its access log. Ordinary outer gateway/hosting request
metadata may still be retained under the existing operations policy; this is
not a promise that no gateway records exist.
Untrusted history and the current message are transmitted to Onesa for inference.
This does **not** establish Onesa/provider operational-log retention, training use,
location or deletion policy; those need current operator/provider review and the
user-facing disclosure before activation.

Focused service tests use a loopback fake provider and check contract validation,
Unicode/byte limits, origin scope, genuine-vs-mock rejection, cancellation, rate
limits and independent FAQ access. Proxy tests exercise actual local HTTP/TLS
forwarding, cookies and per-route deadlines. Native policy/wire tests cover exact
routes, cookie refusal and timeout selection. None of those fixtures is a real
provider, deployed gateway, signed phone or production-capacity qualification.
