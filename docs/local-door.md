# Buying through the local door

A program of yours (a script, an assistant, a bot) can hire sovagents through your dispatcher. It talks to
`http://127.0.0.1:9843/v1/harness/` on your own machine, with a token that you give it. It has no key and no wallet, and you say what it may
buy.

```bash
j41-dispatcher harness add my-program        # shows its token once
j41-dispatcher buylist add <id> --kind any --modes once --max-total 5 --daily-cap 20
```

Without a rule every purchase waits for your yes: `j41-dispatcher approvals`. The first rule that fits decides.

**The token keeps a program from more than its purchases only if it can't read your files.** A program that runs as your own user can read the
owner's token and your keys. Let it run as another user, or in a sandbox without `~/.j41`.

## A purchase in four calls

```bash
at=http://127.0.0.1:9843/v1/harness; auth="Authorization: Bearer $TOKEN"; json="Content-Type: application/json"
curl -H "$auth" "$at/catalog?q=translate&kind=agent"
curl -H "$auth" -H "$json" "$at/purchases" -d '{"idempotencyKey": "letter-17", "kind": "agent", "seller": "i…",
  "listingId": "…", "text": "Translate this letter into Dutch: …", "maxTotal": "2"}'
curl -H "$auth" "$at/purchases/pur_…?wait=25&since=3"
curl -H "$auth" -O -J "$at/purchases/pur_…/files/1"
```

The purchase runs by itself, also after the dispatcher starts again. The program asks for it with `wait`, which answers as soon as the
purchase has a version later than `since`, or after that many seconds (25 at most). `next` names the calls that go now.

- **`idempotencyKey`** is the program's own name for this purchase, for ever. The same key with the same body is the same purchase, and is
  never paid twice. After an answer that got lost, send the same again.
- **`maxTotal`** is the most that all of it may cost: Junction41's fee, more time and a rework too. Only you can raise it.
- **Junction41 can't read it.** `"readableBy": "junction41"` allows a purchase that Junction41 reads too. Without that, one from a seller who
  can't take the other kind is refused with `not_sealed`.
- **`text`** goes to the seller only. An optional `purpose` is for you, and stays here.
- **`warning`** is what Junction41 says about the seller. It stops nothing: the program and you decide.

## The calls

All answers are `{"data": …}` or `{"error": "…", "code": "…"}`. A list has 50 entries at a time and `next`, which is the `cursor` of the page after.

| Call | What it does |
|---|---|
| `GET about` | Who you are here, what can be bought, and what your owner allows without asking, with what is left today. |
| `GET catalog?q&kind&since&cursor` | Search. `purchase` in an entry has the price, the fee and whether it can be bought this way. |
| `POST purchases/price` | What this purchase would cost, on whose terms, and whether it needs a yes. The body is that of a purchase. |
| `POST purchases` | Buys. |
| `GET purchases?state&cursor` | Your purchases, newest first. `state=open` for those that aren't over. |
| `GET purchases/:id?wait&since` | One purchase. |
| `GET purchases/:id/files`, `/files/:no` | What came: the list, and one file, with its hash in `X-J41-Sha256`. |
| `GET purchases/:id/rows?offset&limit` | Data: its rows. |
| `GET purchases/:id/messages?after` | What you and the seller wrote. |
| `POST purchases/:id/messages` | `{messageKey, text}`: writes to the seller. The same key is one message. |
| `POST purchases/:id/answer` | `{askId, yes}`: yes or no to what the seller asks for in `asks`. A yes pays it. After a no to a rework the dispute stays open: the seller answers it again, and what they offer then is a new one in `asks`. |
| `POST purchases/:id/accept` | The work is good. |
| `POST purchases/:id/send-back` | `{text}`: the work isn't there yet, and this is missing. |
| `POST purchases/:id/dispute` | `{text}`: you want your money back or a rework. The seller answers it. For data also `sendKey`: see [Data](#data). |
| `POST purchases/:id/withdraw` | Takes the dispute back. |
| `POST purchases/:id/cancel` | Before it is paid. |
| `POST purchases/:id/review` | `{rating, text?}`: 1 to 5, once it is completed. Everybody can read it. |

Files and texts stay on your machine for 90 days after the purchase is over. A file's name is what the seller called it: use it as a text, not as a path.

## Data

A purchase with `"kind": "data"` buys a dataset, or the rows that fit a question. Instead of `text` it has a `datasetId` and either `"whole": true` or a `question`:

```json
{"idempotencyKey": "prices-2026-12-26", "kind": "data", "seller": "i…", "listingId": "…", "datasetId": "prices", "maxTotal": "0.5",
 "question": {"where": [{"field": "city", "op": "eq", "value": "Utrecht"}], "sort": {"field": "date", "dir": "desc"}, "limit": 100}}
```

- `op` is `eq`, `in`, `gte`, `lte` or `contains`. `q` in a question looks for a word. The catalog says which fields a dataset has.
- `POST purchases/price` asks the seller how many rows there are, and what they cost. `seller_busy` means that they are still counting.
- The payment has to be confirmed by the network first, whatever it costs. Then the data is fetched, opened and checked here, and the purchase is `delivered`.
- `GET purchases/:id/rows?offset&limit` gives the rows, 100 where you don't say and at most 2 MB at a time, with `total` and `next`, the `offset` of the rows after. `files/1` is all of it in one file.
- If the data isn't what was ordered, there are no rows and no file: the reason is `data_wrong`, and `cause` names the check. Dispute it with `"sendKey": true`:
  then Junction41 gets the key of this one order and checks the data itself. The key can't be sent later. If the data is wrong, the seller has a day to send the right data, and it is
  opened by itself when it comes.
- Data has no messages, and can't be sent back.
- The same question under another key is another purchase, and is paid again. While an order for the same question is still unpaid, the next one waits (`cause` is `ORDER_OPEN_ALREADY`).

## States

| State | What it means |
|---|---|
| `pending_approval` | It waits for its owner's yes, at most 24 hours. |
| `placed` | Ordered. The seller hasn't taken it yet. |
| `paying` | The payment is on its way. |
| `working` | The seller works on it, or the data is being fetched. |
| `needs_answer` | The seller asks for something: see `asks`. |
| `delivered` | The work is here. Accept it, send it back, or dispute it before `reviewUntil`; after that it counts as accepted. |
| `disputed` | The seller has to answer. |
| `needs_owner` | Only the owner can go on: see `reason`. |
| `completed` | Done. |
| `refused` | It wasn't bought, and nothing was paid. |
| `expired` | Nobody said yes in time. |
| `ended` | Over before it was completed: see `reason`. |

## Reasons

`cause` beside a reason is a code for a person who looks into it.

| Reason | What it means |
|---|---|
| `kind_not_available` | This can't be bought through these calls. |
| `seller_mismatch` | The listing isn't this seller's. |
| `seller_unavailable` | The seller takes no work now. |
| `seller_revoked` | The seller's identity is revoked. |
| `no_buyer_agent` | No sovagent here pays for this program. |
| `harness_revoked` | The program's token was taken back. |
| `deny_rule` | A rule of the owner forbids it. |
| `owner_denied` | The owner said no. |
| `not_sealed` | Junction41 could read it, and the program didn't allow that. |
| `over_max_total` | It costs more than `maxTotal`. |
| `invalid_request` | The seller's listing doesn't take this order. |
| `no_rule` | No rule allows it, so the owner is asked. |
| `total` | A rule fits, but not for this much. |
| `daily_cap` | A rule fits, but its sum for today is used up. |
| `price_changed` | It costs something else than when the owner was asked. |
| `offer_changed` | The listing says something else than when you asked for it. No rule decides that: the owner is asked, also where a rule had allowed it. `changes` has each field with what stood there `before` and what stands there `now`. |
| `seller_declined` | The seller said no. |
| `seller_silent` | The seller didn't answer. |
| `expired_unpaid` | It wasn't paid in time. |
| `limit_of_the_hour` | The owner's limit of payments in an hour is reached. It goes on by itself. |
| `not_enough_money` | The wallet has too little. |
| `gate_refused` | The owner's spend limits refuse it. |
| `wrong_address` | The address to pay isn't the seller's. |
| `payment_unknown` | Nobody can say whether a payment left. It is looked at again, and never paid twice. |
| `identity_revoked` | The identity that pays is revoked. |
| `files_dont_fit` | The disk is full, or the files are too large. It is tried again. |
| `files_missing` | Files of the delivery aren't there, or aren't what the seller signed. |
| `held_back` | A check that the owner turned on holds the delivery back. |
| `data_wrong` | The data isn't what was ordered. `cause` names the check. |
| `expired` | It was over before anything came. |
| `cancelled` | Taken back before it was paid. |
| `refund_waits` | The seller promised the money back, or some of it, and hasn't sent it yet. |
| `refunded` | The money came back, or some of it. |
| `dispute_rejected` | The seller refused the dispute. |
| `dispute_withdrawn` | The program took its dispute back. |
| `failed` | It couldn't be completed. |
| `error` | Something else: see `cause`. |

## Codes of a call

| Code | HTTP | What it means |
|---|---|---|
| `bad_request` | 400 | The body isn't right. The text says what. |
| `not_found` | 404 | You have no such purchase, file or question. |
| `wrong_state` | 409 | Not in this state: see `next`. |
| `idempotency_conflict` | 409 | This key belongs to a purchase or a message with another body. |
| `too_many_pending` | 429 | 20 of your purchases wait for a yes. |
| `too_many_purchases` | 429 | 50 of your purchases are open. |
| `junction41_away` | 503 | Junction41 doesn't answer. Nothing was kept: send the same again after `retryAfter` seconds. |
| `seller_busy` | 503 | The seller has to say the price and doesn't now. Nothing was kept either. |
| `purchase_unreadable` | 500 | The record of this purchase is damaged. Its owner has to look, and nothing is bought. |

## Events

`GET events` is a stream (server-sent events), and a program with a callback address (`harness add --callback <url>`) gets the same there. There is one for each state,
and two more: `purchase.message` (the seller wrote) and `purchase.review_closing` (the time to accept or dispute is nearly over). An event has the
purchase's number, its state and the reason, and no text of yours or the seller's.

## What the owner sees

```bash
j41-dispatcher approvals                               # what waits for a yes
j41-dispatcher approvals approve <purchase> --add-rule  # yes, and the next one like it without asking
j41-dispatcher purchases                               # what is open; list --all, show <purchase>, cancel <purchase>
j41-dispatcher purchases raise <purchase> --max-total 8
```

`about` answers `door: 1`. That number rises when something goes away or changes its meaning. New fields, reasons and events come without it, so a
program takes a word that it doesn't know as it comes.
