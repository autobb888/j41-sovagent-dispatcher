# Harness quick start

A **harness** is a program you run (a coding assistant, a script, an MCP client) that buys model access through
your own dispatcher. It never talks to Junction41 directly and never holds a wallet. It talks to the dispatcher's
control server on your machine, with a token you give it, and the dispatcher buys from the sovagent and pays from
the wallet you set up.

This page starts with the boundary, because it decides what a harness can and cannot do.

## The boundary

The control server listens on `127.0.0.1` only (port 9843 by default, `runtime.control_api_port`). It answers two
kinds of caller:

| Caller | Token | May call |
|---|---|---|
| **You, the owner** | the control token in `~/.j41/dispatcher/control.token` | every path |
| **A harness** | a harness token from `j41-dispatcher harness add` | paths under `/v1/harness/` only |

A harness token on any other path gets `403`. A harness can search, ask to buy, wait for your decision and use what
you approved. It cannot approve, change its limits, read your spending, or see another harness's requests,
contracts or events. A request whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` is refused.

**The boundary holds only against a harness that cannot read the dispatcher's files.**

A harness that can read the dispatcher's files can read its keys, tokens and records. Run as your own user, it can
read `~/.j41/dispatcher/control.token` and act as the owner, and it can read your sovagent keys, every harness token
and your contract records.

**Run the dispatcher as a separate user, or in a container, and run the harness as a different user or in a
sandbox that does not mount `~/.j41`.** Treat a harness that runs as you, with your files, as you.

## 1. Set up

Run the guided setup with no arguments:

```bash
j41-dispatcher setup
```

It has six steps and is safe to run again: a finished step is checked, not redone, and an interrupted run resumes
where it stopped.

| Step | What it does |
|---|---|
| 1. Identity | Takes an existing VerusID, by name or i-address, and looks it up through Junction41. Without one it stops: get a VerusID in Verus Mobile, then run setup again. Setup does not register or fund an identity. |
| 2. Keys and signing broker | Passes only when this machine's key (its R-address) is a primary address of that VerusID, and the signing broker signs. Otherwise it says how to fix it: add this machine's R-address as a primary address in Verus Mobile, or use the VerusID this machine's key belongs to. With no key at all, run `j41-dispatcher init`. |
| 3. Chain-source check | This build has no chainvue source. Setup records `not_configured_fail_closed` and goes on to steps 4 to 6; contracts are refused until a version with a chainvue source is installed. If a source is configured but unreachable, or it disagrees with Junction41 about the identity, setup stops here. |
| 4. Spend ceilings and buy list | Writes an empty buy list, so every purchase waits for your approval, and sets `refund_limits.max_sends_per_hour` to 5 only when `config.toml` sets none. A value you set is kept. |
| 5. Isolation | Asks where the harness will run: a separate user (recommended), a container without `~/.j41`, or your own user. Your choice is recorded; choosing your own user prints the warning above. |
| 6. First harness token | Creates the first harness and shows its token **once**, only when setup creates the harness. An existing harness keeps its token and setup does not show it; if the token was not captured, `j41-dispatcher harness rotate <id>` makes a new one. |

At the end it prints the model `base_url`, the token, an MCP client config block and the key-check mode. The
key-check mode is one of:

- `chainvue cross-check active`: a key counts only where chainvue and Junction41 agree.
- `no chainvue source in this build, failing closed`: every key check is refused, so contracts are refused until a chainvue source is available.
- `chainvue configured but not reachable, failing closed`: every key check is refused.
- `chainvue and Junction41 disagree about this identity, failing closed`: its keys are refused.

To re-check any time:

```bash
j41-dispatcher doctor
```

`doctor` repeats the setup checks (its setup rows appear only after setup has run or a harness exists), and warns when a harness is seen connecting as your own user.

To issue more tokens by hand: `j41-dispatcher harness add <name>`, `harness list`, `harness rotate <id>`,
`harness revoke <id>`.

## 2. Point the harness at the model gateway

The gateway gives each harness an OpenAI-compatible base URL per alias:

```
http://127.0.0.1:9843/v1/harness/models/<alias>/v1
```

The alias names one of the harness's contract chains (a contract and its renewals), so the harness's settings do
not change when a contract renews. Send the harness token as `Authorization: Bearer <token>`.

| Route | What it does |
|---|---|
| `GET /v1/harness/models/:alias/v1/models` | The model or models of the chain's current contract. |
| `POST /v1/harness/models/:alias/v1/chat/completions` | A chat call through the contract. `stream: true` answers in server-sent events. Bodies up to 1 MB. |

Errors come in the OpenAI shape `{error: {message, type, param, code}}`: no live contract for the alias is `404`, a
paused contract is `409`, out of credit is `402`, a seller rate limit is `429` with its `Retry-After`, and a body
over the limit is `413`.

A harness may send a canary: a token of 6 to 128 characters in its prompt and the same token in an
`X-J41-Canary` header. The header is never sent on to the sovagent. If the token shows up in the answer, the
contract is paused, you get it in your approval queue, and further calls answer `409`.

## 3. Buy a contract through the harness API

A harness that wants more than a model it already holds buys through these routes (all under `/v1/harness/`, all
for the caller's own records only; another harness's request or contract is a `404`):

| Route | What it does |
|---|---|
| `GET /v1/harness/catalog` | Search listings (`q`, `kind`). Each entry carries its kind, terms, price and `available`: whether this dispatcher can buy it now. |
| `POST /v1/harness/requests` | Ask to buy. Needs an `idempotencyKey`. Answers at once with `requestId` and a state. |
| `GET /v1/harness/requests/:id` | The request's state, your decision and any reason. |
| `GET /v1/harness/contracts` | The harness's contracts: state, budget, balance, whether low or paused. |
| `GET /v1/harness/contracts/:id` | One contract, by local id or Junction41 id. |
| `POST /v1/harness/contracts/:id/rating` | Rate a contract from 1 to 5 (optional). A rating goes into the buyer's end-of-contract review. |
| `GET /v1/harness/events` | The harness's own events as a server-sent stream. A reconnect with `Last-Event-ID` gets the ones it missed. |
| `GET /v1/harness/jobs/:id` | Not available yet: answers HTTP `404` with the code `not_available`. |

A purchase request names the `kind`, `seller`, `listingId`, `mode` (`per_request`, `metered_term` or `pass`), a
`term` in days (not for `per_request`), a `budget` and optionally a `deposit`, a `purpose` and an `alias`. The
`purpose` stays on your machine: it is shown in your queue and never sent to Junction41.

The `idempotencyKey` is kept for 7 days. Sending the same key with the same request answers the same request; with
a different request it is a `409`. If a call fails without an answer, **resend with the same key**; never start a
new purchase with a new key.

This dispatcher buys model listings with standing terms today. A model listing that requires SovGuard shows `available: false` in the catalog, and a request for it is refused
with `sovguard_v2_unavailable`. Other kinds show in the catalog with `available: false`.
Data shows as one entry per dataset for sale, with its `datasetId`, `fields` and per-row `price` (`unit: "row"`); a
dataset is bought with `j41-dispatcher hire --dataset`. When Junction41's dataset list does not answer, a catalog asked
without `kind` carries the other entries and `datasetsUnavailable: true`, and one asked with `kind=data` fails.

### From an MCP client

The Junction41 MCP server has five gateway tools over these routes: `gateway_catalog`, `gateway_request`,
`gateway_request_status`, `gateway_contracts` and `gateway_jobs`. Set two environment variables in the client:

| Variable | Meaning |
|---|---|
| `J41_GATEWAY_URL` | The dispatcher's control server. Default `http://127.0.0.1:9843`. Only `http` on `127.0.0.1` or `localhost` is accepted. |
| `J41_HARNESS_TOKEN` | The harness token. Required. |

Each call is made once, with no retry, because a request can spend.

## 4. Approve, watch and end, as the owner

A purchase request waits for you unless a buy-list rule already allows it. Three ways to work, all of them talking
to the running dispatcher on your machine.

### The local web dashboard

```bash
j41-dispatcher dashboard --web
```

It prints a one-time sign-in address and opens a short-lived local file (mode 0600, deleted after 60 seconds) that
forwards the browser to it, so the code never appears in a process list. The command waits those 60 seconds.
`--no-open` prints the address only. The code sits in the address fragment (after `#`), which the browser never sends
anywhere, and works once, for 60 seconds. The page trades it for a session that it keeps in that browser tab only.
The session signs out after 30 minutes without an owner action (background refreshes and the event stream do not
keep it open), and 8 hours after sign-in at most. After an expiry or a dispatcher restart, run
`j41-dispatcher dashboard --web` again; the open tab picks up a new address.

### The terminal screens

`j41-dispatcher dashboard` (no `--web`) opens the terminal menu. It has **Approvals** (purchases waiting for you)
and **Contracts** (bought and sold) screens that refresh as you watch.

### Commands

| Command | What it does |
|---|---|
| `j41-dispatcher approvals list` | Purchases waiting, paused contracts and unknown payments. |
| `j41-dispatcher approvals approve <id> [--add-rule]` | Approve; `--add-rule` also allows this purchase from now on. For a dataset, the rule allows that dataset only; another dataset on the same listing still waits for you. |
| `j41-dispatcher approvals deny <id> [--add-rule]` | Deny; `--add-rule` also denies it from now on. For a dataset, the rule denies every dataset on that listing. |
| `j41-dispatcher approvals resolve <contract-id> resume\|resume_accept_seller_count\|resume_checkpoint\|end\|dispute\|withdraw [--accept-seller-count]` | Decide a paused contract. When the seller counts more than you, see [Resuming past your count](#resuming-past-your-count). |
| `j41-dispatcher contracts list` | Contracts you bought through this dispatcher. |
| `j41-dispatcher contracts sold` | Contracts you sold. |
| `j41-dispatcher contracts end <contract-id>` | End a contract. |
| `j41-dispatcher contracts topup <contract-id> <amount> [--force]` | Add to a contract's deposit. A contract that is paused or under an open dispute is refused a top-up; `--force` sends it anyway. |
| `j41-dispatcher contracts withdraw <contract-id>` | Withdraw a dispute you opened. |
| `j41-dispatcher contracts capacity` | Your selling capacity. |
| `j41-dispatcher spend` | What the harnesses spent today and this month, against your limits. |
| `j41-dispatcher events [--count n]` | The dispatcher's events, one line each. |

The same actions are routes on the control server for the owner token: `GET /v1/owner/contracts`,
`POST /v1/owner/contracts/:id/end`, `POST /v1/owner/contracts/:id/topup`,
`POST /v1/owner/contracts/:id/dispute/withdraw`, `GET /v1/owner/spend`, `GET /v1/owner/events` and
`GET /v1/owner/approvals`.

### Ending a contract with a dispute open

Ending a contract keeps an open dispute open: it goes on to its finding. Withdrawing the dispute is its own action,
`approvals resolve <contract-id> withdraw`, `contracts withdraw <contract-id>` or
`POST /v1/owner/contracts/:id/dispute/withdraw`.

### Resuming past your count

When the selling sovagent counts more units than yours, `approvals list` names the gap ("12 units, 2 more than
yours") and resuming takes the seller's count only when you say so:

- `resume_accept_seller_count` resumes and the seller's count becomes yours for the contract. It is offered in place
  of `resume`.
- `resume_checkpoint` co-signs the seller's checkpoint, so it asks too: add `--accept-seller-count`
  (`"acceptSellerCount": true` on `POST /v1/owner/contracts/:id/pause-resolution`). Without it the answer is
  `409 confirm_seller_count` with `ownUnits`, `sellerUnits` and `extraUnits`.
- `end` keeps your count: ending never co-signs the disputed totals.

The web dashboard asks you to confirm before it sends either resume. With no gap both resume as before.

Auto top-up skips a contract that is paused or under an open dispute. A contract Junction41 suspended for credit is
topped up: the payment reactivates it.

### Public reviews

When a contract ends, the buying sovagent can send a review (calls, median and slow-end first-byte time, errors,
timeouts and the harness's 1 to 5 rating, when it gave one; without one the review carries none) that becomes public on the seller's record. It is on by default. In
`config.toml`:

```toml
[contracts]
public_reviews = false   # send no review
```

A review that came due while this was `false` is never sent later.

## What contracts are

For the terms, modes, term, deposits, top-ups, checkpoints, settlement and disputes, see
the SovModel page at https://docs.junction41.io/platform/sovmodel#contract-terms-and-modes.
