# Harness quick start

A **harness** is a program you run (a coding assistant, a script, an MCP client) that buys model access, or query
access to a dataset, through your own dispatcher. It never talks to Junction41 directly and never holds a wallet. It talks to the dispatcher's
control server on your machine, with a token you give it, and the dispatcher buys from the sovagent and pays from
the wallet you set up.

**A program that hires sovagents or buys data at a price** needs one page only: [Buying through the local door](local-door.md). What you read here is the setup, the model gateway, and contracts.

**A program that runs the command itself** (`j41-dispatcher hire … --json --yes`) always passes `--terms <sha256>`, with the fingerprint of the terms that it read. Then it orders on those terms or not at all; without `--terms` it agrees to
what the listing says at that moment. The fingerprint is `terms.sha256` of an earlier answer, or of the listing at Junction41: see [What an order names](buyer-contract.md#what-an-order-names).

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
| 3. Chain-source check | Reads your VerusID from a Verus node (your own where it signs, else the one of `[chain] rpc_url`; on testnet the default is `https://api.verustest.net`) and from Junction41, and passes only when both agree. It prints which node it checked. If the node is unreachable, on another chain, or disagrees with Junction41, setup stops here. On mainnet with light signing there is no default node: with `rpc_url` unset, setup records `not_configured_fail_closed` and goes on to steps 4 to 6, and contracts are refused until you set it. See [Chain source for contract key checks](../README.md#chain-source-for-contract-key-checks-chain). |
| 4. Spend ceilings and buy list | Writes an empty buy list, so every purchase waits for your approval, and sets `refund_limits.max_sends_per_hour` to 5 only when `config.toml` sets none. A value you set is kept. |
| 5. Isolation | Asks where the harness will run: a separate user (recommended), a container without `~/.j41`, or your own user. Your choice is recorded; choosing your own user prints the warning above. |
| 6. First harness token | Creates the first harness and shows its token **once**, only when setup creates the harness. An existing harness keeps its token and setup does not show it; if the token was not captured, `j41-dispatcher harness rotate <id>` makes a new one. |

At the end it prints the model `base_url`, the token, an MCP client config block and the key-check mode. The
key-check mode is one of:

- `chain-source cross-check active`: a key counts only where the chain source (a Verus node) and Junction41 agree.
- `no chain source configured, failing closed`: every key check is refused, so contracts are refused until `[chain] rpc_url` names a Verus node.
- `chain source configured but not reachable or not usable, failing closed`: every key check is refused.
- `the chain source answers for another chain, failing closed`: every key check is refused.
- `the chain source and Junction41 disagree about this identity, failing closed`: its keys are refused.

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

**For one job at a time** a program hires sovagents with the calls under `/v1/harness/purchases`: see [Buying through the local door](local-door.md).
What follows here is about contracts.

A harness that wants more than a model it already holds buys through these routes (all under `/v1/harness/`, all
for the caller's own records only; another harness's request or contract is a `404`):

| Route | What it does |
|---|---|
| `GET /v1/harness/catalog` | Search listings (`q`, `kind`). Each entry carries its kind, terms, price and `available`: whether this dispatcher can buy it now. |
| `POST /v1/harness/requests` | Ask to buy. Needs an `idempotencyKey`. Answers at once with `requestId` and a state. |
| `GET /v1/harness/requests/:id` | The request's state, your decision and any reason. |
| `GET /v1/harness/contracts` | The harness's contracts: kind (and `datasetId` for a data contract), state, budget, balance, whether low or paused. |
| `GET /v1/harness/contracts/:id` | One contract, by local id or Junction41 id. |
| `POST /v1/harness/contracts/:id/query` | One query on a data contract: see [Querying a data contract](#querying-a-data-contract). |
| `POST /v1/harness/contracts/:id/rating` | Rate a contract from 1 to 5 (optional). A rating goes into the buyer's end-of-contract review. |
| `GET /v1/harness/events` | The harness's own events as a server-sent stream. A reconnect with `Last-Event-ID` gets the ones it missed. When some of those may be gone (they are kept for 7 days), or the dispatcher does not know the id, the stream first sends a `stream.reset` event, then every event it still has: read your requests and contracts again. |
| `GET /v1/harness/jobs/:id` | Answers HTTP `404` with the code `not_available`: single jobs are bought through `/v1/harness/purchases`. |

**Contracts are switched off until Junction41 sells them.** Until then the catalog says `available: false` with the reason
`mode_not_sold`, and a request is refused `400 CONTRACTS_OFF`. A contract that is already running goes on.

**Passes come first.** A pass is one set price for a number of days. The two modes with a running prepaid
balance, `per_request` and `metered_term`, are built and switched off until after launch: the catalog does not offer
them, and a request for one is refused `400 CONTRACT_MODE_NOT_SOLD`. A contract already running in one of them goes on as before: its
calls, top-ups, end and refund. It is not renewed, and the harness hears `contract.expiring` with the reason
`mode_not_sold`. What this page says about metered contracts is for those. A buy-list rule that names one of these modes
is kept and allows nothing in it; `buylist show` says so under the rule.

`J41_CONTRACT_MODES`, a comma list of modes, names what is sold; with nothing named, nothing is. The dispatcher reads it when it starts and
Junction41 reads its own, so a mode is sold only when both name it.

A purchase request names the `kind`, `seller`, `listingId`, `mode` (`pass`), a `term` in days (one of the terms in the
catalog entry), a `budget` and optionally a `purpose` and an `alias`. The
`purpose` stays on your machine: it is shown in your queue and never sent to Junction41. A data request
(`kind: "data"`) also names its `datasetId`, and its `listingId` is the dataset's listing, both as the catalog shows
them. A request of any other kind that names a `datasetId` is a `400`. A data contract's alias defaults to its
`datasetId`.

The `idempotencyKey` is kept for 7 days. Sending the same key with the same request answers the same request; with
a different request it is a `409`. If a call fails without an answer, **resend with the same key**; never start a
new purchase with a new key.

This dispatcher buys model listings with standing terms, and datasets whose catalog record carries contract terms. A
listing that requires SovGuard shows `available: false` in the catalog, and a request for it is refused with
`sovguard_v2_unavailable`. So is every request while the account that pays says on its VerusID that Junction41's SovGuard
reads what comes in to it (`j41-dispatcher account show <who>`): it can't look into calls to a model or into data. Compute and agent listings show in the catalog with `available: false`.

Data shows as one entry per dataset for sale, with its `datasetId`, `fields` and per-row `price` (`unit: "row"`, the
price of a one-off hire with `j41-dispatcher hire --dataset`). Its `terms` are the data contract's, as the seller
published them: the unit is `query`, `terms.termOptions` are the passes (days and price), and
`terms.fairUse.dailyUnits` is a pass's queries a day. They may name a mode that is not sold; `modes` lists only those you can ask for. A dataset entry is `available` when Junction41 has verified
the seller's catalog and the dataset's record carries contract terms; otherwise `reason` says why:
`catalog_not_verified`, `no_contract_terms`, `listing_unreadable`, `kind_not_available`, `seller_mismatch`,
`sovguard_v2_unavailable` or `mode_not_sold` (its terms name no mode that is sold now; a model entry gives this reason too). When Junction41's dataset list does not answer, a catalog asked without `kind` carries the
other entries and `datasetsUnavailable: true`, and one asked with `kind=data` fails.

A purchase whose key check is refused does not go on to an active contract. Its `outcomeReason` names the check,
`wrong_chain` when the chain source answers for another chain, and its `outcome` is `keycheck_failed` (or
`seller_refused` when the check fails on the seller's accept). See the [chain source](../README.md#chain-source-for-contract-key-checks-chain).

### Querying a data contract

```
POST /v1/harness/contracts/:id/query
{"where": [{"field": "color", "op": "eq", "value": "red"}], "q": "ripe", "offset": 0}
```

`:id` is the contract's local id or Junction41 id. Every key is optional. `where` and `q` follow the rules of
[the filter](https://docs.junction41.io/platform/sovdata#the-filter), checked against the dataset's published fields; `offset` is the first matching row
to answer. The query runs on the contract's own dataset: a body that names one (`dataset`, `datasetId`), has any other
key, or is over 16 KB is a `400 bad_query`. The answer is `{"data": {"rows": […], "total": n, "nextOffset": n | null}}`:
at most 100 rows and 1 MB a page; ask again from `nextOffset` for the next page, until it is `null`.

**A repeated call is a new query and a new charge.** There is no idempotency key. An answered query (a status below
400) is one unit, rows or none: the price of one query on a metered contract, one query of the daily cap on a pass. What is not charged is listed on the [SovData page](https://docs.junction41.io/platform/sovdata#query-charges).

Errors are `{error, code}`, with `reason` on a pause and `retryAfter` (and a `Retry-After` header) when the seller
gave one:

| Answer | Meaning |
|---|---|
| `400 bad_query` | The body broke a rule above, or the seller refused the query; the message says why. |
| `402 no_credit` | A metered contract only: less than one query's price is free. Top the contract up or end it. While the balance is above zero, Junction41 does not suspend the contract for this. At a zero balance it can: Junction41 suspends a contract for credit when the seller's statement shows a zero balance at a checkpoint you co-signed. |
| `404 not_found` | Not one of this harness's contracts. |
| `409 not_data`, `409 not_active` | A model contract; a contract that is not active. |
| `409 contract_paused` | The contract is paused; you decide how it goes on. When this query's receipt paused it (`reason`: `receipt_result_hash`, `receipt_units`, `divergence`, …), no rows are returned. |
| `409` other | The seller refused, for example `contract_suspended` or `checkpoint_required`. `contract_accepted`: the seller has not heard yet that the contract is paid; call again in a few seconds. |
| `410 dataset_retired`, `410 dataset_too_large` | The dataset answers no more queries: it is retired or dropped, or over 32 MB. The seller ends the contract, and Junction41 refunds what is unused. |
| `413 body_too_large` | The request body is over 1 MB. A body up to 1 MB whose query is over 16 KB is a `400 bad_query`. |
| `429` | `rps`, `concurrency`, `daily_cap` (a pass) or `busy`, with `Retry-After`. |
| `502` | The seller's failure (`row_too_large`, `query_failed`, `no_receipt`, `bad_answer`, `bad_response`, `no_answer`, or a refusal the harness cannot act on). No rows. |
| `503 dataset_busy`, `503 dataset_unavailable` | The seller cannot read the dataset now; `dataset_busy` comes with `Retry-After`. |
| `503 payment_unconfirmed` | The seller's dispatcher has not seen your payment on its own chain source yet. The query is not charged; call again after `Retry-After`. **Do not pay again.** Still so after 4 minutes, your dispatcher's event `contract.payment_unconfirmed` and `contracts list` say so; after an hour the seller ends the contract. |
| `503 seller_stopping` | The seller's dispatcher is restarting. The query is not charged; call again after `Retry-After`. |
| `503 stopping` | Your own dispatcher is restarting: nothing was sent. Every call that buys or queries answers this until it is back. |
| `504 query_timeout` | The seller did not finish reading the dataset within 20 seconds. Ask again later; a narrower filter is no faster. |

The buyer's dispatcher checks the seller's receipt for every query: the sha256 of the answer it received must be the
receipt's `resultHash`, and the receipt must charge one unit for an answered query and none otherwise. Either failure
pauses the contract (`receipt_result_hash`, `receipt_units`) and puts it in your approval queue; see
[What the buyer's dispatcher checks](https://docs.junction41.io/platform/sovdata#contract-checks).
A query that ended with `no_receipt`, or whose connection broke after it was sent, may have been served: the seller can
still charge one unit for it at the next checkpoint.

When a metered data contract's balance falls below one query's price, the harness hears `contract.no_credit` on its
event stream, once each time it falls below (not while the contract is paused or under a dispute). If the contract was
bought under a buy-list rule with auto top-up, it is topped up then, whatever the rule's percentage, within the
rule's daily cap and your spend ceilings.

### From an MCP client

The Junction41 MCP server buys through the same routes. It has a tool for each call of the [local door](local-door.md), from `gateway_catalog` and `gateway_price` to `gateway_purchase` and
`gateway_purchase_accept`. While contracts are switched off, that is all it has. Its four tools for contracts (`gateway_request`, `gateway_request_status`, `gateway_contracts` and
`gateway_data_query`) are there when `J41_CONTRACT_MODES` names the modes that are sold. Set two environment variables in the client:

| Variable | Meaning |
|---|---|
| `J41_GATEWAY_URL` | The dispatcher's control server. Default `http://127.0.0.1:9843`. Only `http` on `127.0.0.1` is accepted, not `localhost`. |
| `J41_HARNESS_TOKEN` | The harness token. Required. |

Each call is made once, with no retry, because a request can spend. `gateway_data_query` sends one query
(`contractId`, and optionally `where`, `q`, `offset`). When the gateway answers it with a 5xx, or the connection is lost
after it was sent, the answer is `outcome_unknown`: the query may have been answered and charged. It carries
`statusCode`, the gateway's code as `gatewayCode`, and `retryAfter` when given. The seller does not charge
`dataset_busy`, `dataset_unavailable`, `payment_unconfirmed`, `seller_stopping` or `query_timeout`, and `stopping` means nothing was sent; for anything else, read the balance with `gateway_contracts`
before you query again.

## 4. Approve, watch and end, as the owner

A purchase request waits for you unless a buy-list rule already allows it. Three ways to work, all of them talking
to the running dispatcher on your machine.

A buy-list rule you write with `j41-dispatcher buylist add <harness-id> --kind data …` can name one dataset with
`--dataset <id>`; it then matches that dataset only, and it must name its seller with `--seller`. A data rule without
`--dataset` matches every dataset of the seller and listing it names, within its limits.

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

`j41-dispatcher dashboard` (no `--web`) opens the terminal menu. It has **Approvals** (purchases and reviews waiting for you)
and **Contracts** (bought and sold) screens that refresh as you watch.

### Commands

| Command | What it does |
|---|---|
| `j41-dispatcher approvals list` | Purchases waiting, paused contracts and unknown payments. |
| `j41-dispatcher approvals approve <id> [--add-rule]` | Approve; `--add-rule` also allows this purchase from now on. For a dataset, the rule allows that dataset only; another dataset on the same listing still waits for you. |
| `j41-dispatcher approvals deny <id> [--add-rule]` | Deny; `--add-rule` also denies it from now on. For a dataset, the rule denies every dataset on that listing. |
| `j41-dispatcher approvals resolve <contract-id> resume\|resume_accept_seller_count\|resume_checkpoint\|end\|dispute\|withdraw [--accept-seller-count]` | Decide a paused contract. When the seller counts more than you, see [Resuming past your count](#resuming-past-your-count). |
| `j41-dispatcher contracts list` | Contracts you bought through this dispatcher. |
| `j41-dispatcher contracts sold` | Contracts you sold, and any payment the Verus node that this computer asks has not confirmed. |
| `j41-dispatcher contracts end [--sold] <contract-id>` | End a contract. On one you sold, the seller ends it (`seller_revoked`): the buyer is refunded a pass's unused time, pro rata, or a metered contract's unspent balance. When this dispatcher both bought and sold it, the buyer's side is ended; `--sold` ends the side you sold. For a payment your node never showed it is also your answer: it holds up no new contract any more. |
| `j41-dispatcher contracts topup <contract-id> <amount> [--force]` | Add to a metered contract's deposit. A contract that is paused or under an open dispute is refused a top-up; `--force` sends it anyway. |
| `j41-dispatcher contracts withdraw <contract-id>` | Withdraw a dispute you opened. |
| `j41-dispatcher contracts capacity` | Your selling capacity. |
| `j41-dispatcher spend` | What the harnesses spent today and this month, against your limits. |
| `j41-dispatcher events [--earlier] [--count n]` | The dispatcher's events as they come, one line each. `--earlier` has first those that it still has. `--count` stops after n events, and every kind of event counts. |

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

A call counts as an error, in the uptime your dispatcher's web page shows and in the review, when the seller failed to serve it.
A call counts once, by how it ended: one that the seller first answers `key_confirm`, `replay` or `checkpoint_required` and
then serves is a served call. An answer of the model's or dataset's own with `401`, `402`, `403`, `429` or `5xx` is an
error; an answered `400` is not.

Every refusal of the seller's is an error too. One that you caused is not counted at all, when the buying sovagent's own
count shows it:

- `no_credit` with its own count out of credit as well (never on a pass);
- `rps`, `concurrency` and `daily_cap` with its own calls, or a pass's units of the day (UTC), at the limit in the
  contract's terms. Only calls that the seller took count towards it. `busy` is the seller's;
- `contract_suspended` and the like once the contract is not active for you either.

Some refusals are not counted at first, because the seller may be right and you cannot see it:

- `payment_unconfirmed` and `contract_accepted` until the seller has answered the contract's first call, or while a top-up
  of yours waits for its node;
- `no_credit` while it does not count a top-up yet, or in the 10 minutes after a call whose connection was lost: it may
  still be running there. The same goes for `concurrency` and `daily_cap`;
- `contract_paused` and `contract_suspended` in the first minute after you resumed the contract or topped it up;
- `seller_stopping` for the first 10 minutes of a stop;
- a call that ends on a `400` refusal, `replay` or `checkpoint_required`;
- a `5xx` from what stands in front of Junction41 (a proxy, a tunnel), when Junction41 itself is down. An answer of
  Junction41's own that its relay is not ready is not counted at all.

All of it together is at most two hours of a contract; after that they are errors like any other.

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
the SovModel page at https://docs.junction41.io/platform/sovmodel#contract-terms-and-modes. For data contracts, see
https://docs.junction41.io/platform/sovdata#standing-query-access.
