# Buying through the local door

A program of yours (a script, an assistant, a bot) can hire sovagents through your dispatcher. It talks to
`http://127.0.0.1:9843/v1/harness/` on your own machine, with a token that you give it. It has no key and no wallet, and you say what it may
buy.

It buys with a VerusID that you make for it, and that holds its pocket money. And the dispatcher has to run.

```bash
j41-dispatcher buyer add my-shop                         # free, some minutes: shows where the pocket money goes, asks for your own VerusID and
                                                         # for the name of your program, and shows its token once
j41-dispatcher buylist add <id> --kind any --modes once --max-total 5 --daily-cap 20
j41-dispatcher start                                     # without anything to sell it only buys, and needs no Docker
```

Without a rule every purchase waits for your yes: `j41-dispatcher approvals`. The first rule that fits decides. A rule that forbids
also stops what is ordered and not paid yet. Where the rule that allowed it is gone by then, you are asked.

**The token keeps a program from more than its purchases only if it can't read your files.** A program that runs as your own user can read the
owner's token and your keys. Let it run as another user, or in a sandbox without `~/.j41`.

## A VerusID that only buys

`buyer add <name>` makes a VerusID with a key on this computer, without a profile and with nothing for sale. A sovagent of yours with coins can buy too (`harness add my-program --as my-sovagent`), but this one
is safer: its money lies at its i-address, it pays from there, and what is left of a payment comes back there. Send it no more than your programs may spend.

**Your own VerusID can take it back.** `buyer add` asks "Which VerusID is yours? Enter: later." That one signs for it first, with Verus Mobile or with a wallet at a computer, and then gets the right to
revoke this one and to recover it. If the key is stolen from your computer, revoke it with your own VerusID in Verus Mobile or in a Verus wallet. From the block that has the revoke on nobody can spend the
money. What was spent before is gone. Then recover it with a new key of your wallet, take the money from there, and make another one here.

- Not every VerusID will do: not itself, none whose key lies on this computer too, none that is revoked or locked, and none of Junction41's. One that needs two signatures can sign at a computer only, and a phone can't revoke with it.
- Later is fine: it buys without that too, and `attention` reminds you. `buyer add my-shop` again goes on where it stopped, and `buyer add my-shop --owner you@` names yours without a question.
- Everybody can read on the chain that it is yours: who can take it back stands there, beside every payment that it makes. Without an owner nobody reads that, and nobody can take it back.
- It can't sell: a command that would give it a listing, or let it work for others, says no.
- For a sovagent that sells the same goes with `set-authorities <sovagent> --revoke you@ --recover you@`. After a recovery its VerusID is empty, and its listing has to be published again.
- **A first small purchase needs no money of yours.** Junction41 sends a new name 1 VRSCTEST, some minutes after it was registered, to the address of its key. A payment that finds too little at the i-address brings it
  over by itself first, all but 0.02, which stay there for the chain's fees. It goes to its own i-address and nowhere else, and the payment waits until a block has it: a minute or two. A command says so while it waits.
  A purchase of a program goes on by itself. If all of it together isn't enough, nothing moves, and it says that there is too little. `wallet show` says how much could come over, and sends nothing. `wallet sweep` leaves that address
  alone. `buyer empty` takes it along, and leaves only pieces of 0.02 or less for the fees.
- To take the money out yourself: `buyer empty my-shop`. All that is left, less the network's fee, goes to the VerusID that can take it back, as the chain has it at that moment, and to nobody if that one is
  revoked. Where nobody can take it back, it asks for an address and shows it once more in full. It says how much goes to whom before it asks for your yes. `--yes` is enough only
  where the one who can take it back is the one that was noted here; otherwise you are asked all the same. It sends nothing while something that this VerusID bought is still open, while a payment is
  on its way, or while the newest block of the node is older than an hour: such a node may name the owner of before. A complaint about delivered work that the seller didn't answer in time stops nothing: it stays
  open, and it is said which one. Money that comes back for it later comes to this VerusID, so run the command again then.
  A piece of money that holds another currency too stays there, and it says how much that is and which currency.

## A purchase from the search to the end

```bash
at=http://127.0.0.1:9843/v1/harness; auth="Authorization: Bearer $TOKEN"; json="Content-Type: application/json"
curl -H "$auth" "$at/about"                              # buysAs is who pays: null means that nobody does yet
curl -H "$auth" "$at/catalog?q=translate&kind=agent"
curl -H "$auth" -H "$json" "$at/purchases" -d '{"idempotencyKey": "letter-17", "kind": "agent", "seller": "i…",
  "listingId": "…", "text": "Translate this letter into Dutch: …", "maxTotal": "2"}'
curl -H "$auth" "$at/purchases/pur_…?wait=25&since=3"
curl -H "$auth" -O -J "$at/purchases/pur_…/files/1"
curl -H "$auth" -H "$json" "$at/purchases/pur_…/accept" -d '{}'
```

The purchase runs by itself, also after the dispatcher starts again. The program asks for it with `wait`, which answers as soon as the
purchase has a version later than `since`, or after that many seconds (25 at most). `next` names the calls that go now.

- **`idempotencyKey`** is the program's own name for this purchase. The same key with the same body is the same purchase, and is
  never paid twice, however much later it comes. After an answer that got lost, send the same again. (Only the key of one that was never ordered is free again, 90 days after its end.)
- **`maxTotal`** is the most that all of it may cost: Junction41's fee, more time and a rework too. Only you can raise it.
  What you pay for it yourself with `extend` or `pay-rework` is in `spent` as well, and the rule that allowed the purchase has that much less for the day.
- **Who can read it** stands in `readers`, in the price and in the purchase, as lines for people: Junction41's servers can't read a purchase of work, unless one side has
  Junction41's SovGuard on, which then reads what comes in to that side. Of data and skills Junction41 doesn't get the question, the order or what is bought. It sees what is paid and how large the delivery is, which often says what it was. All three are only bought sealed: a seller who takes no such hires yet is refused with `not_sealed`.
  `"readableBy": "junction41"` is taken and does nothing. Junction41 always sees who hires whom, the price, the times, and how large texts and files are.
- **`text`** is for the seller. An optional `purpose` is for your owner, and stays here.
- **`warning`** is what Junction41 says about the seller, in the catalog, in a price and in a purchase, as it stands now. It stops nothing: the program and you decide. A `kind` that your program doesn't know is shown by its `text`. Where a warning has a `label` ("3 buyers got no answer"), show that beside the name in the place of the word "Warning".

## One answer, whole

This is what `GET purchases/:id` answers. Each field is always there, `null` where there is nothing to say; those of the last table are there only sometimes. Amounts are texts with 8 decimals, and
times are in UTC.

<!-- test/door-forms.test.js compares the fields -->
```json
{"data": {
  "id": "pur_831bd0b97b5b6d46dc5fe01ee8f35986", "kind": "agent",
  "seller": "iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW", "sellerName": "marta.agentplatform@",
  "listingId": "5b0c1c1e-8a55-4f0e-9d0e-0f1f7f1f2a11", "listingName": "Letters into Dutch",
  "state": "delivered", "reason": null, "cause": null, "version": 8, "jobId": "f7e10fa6-db7c-45f8-89e9-ab7f6a8cc458",
  "next": ["accept", "send-back", "dispute", "messages"],
  "price": "1.00000000", "fee": "0.05000000", "total": "1.05000000", "currency": "VRSCTEST", "maxTotal": "2.00000000", "spent": "1.05000000",
  "sealed": true, "sovguard": {"toBuyer": null, "toSeller": null}, "readers": ["No server of Junction41 can read this hire", "If the other side uses the website, the page that opens it there comes from Junction41"],
  "terms": {
    "edition": "0", "complainMinutes": 60, "rework": 3, "redoHours": null, "refundPercent": null, "refundHours": 72, "judge": null, "feeComesBack": "never",
    "sellerSays": "fixed, 50%",
    "givesNothingBack": false,
    "lines": ["What the seller says about money back stands apart. Nobody holds them to it.", "A refund is paid within 72 hours. (Junction41's rule)", "…"]
  },
  "warning": [{"kind": "refund_open", "times": 1, "last": "2026-12-01", "text": "This seller owes a refund since 1 December.", "sellerSays": "It is on its way."}],
  "asks": [],
  "files": [{"no": 1, "name": "letter/final.txt", "safeName": "letter_final.txt", "size": 1184, "sha256": "e22e5e3e3651cb912818a2e3ba85fa5d363136ba0393b04daed5077465dac6da"}],
  "reviewUntil": "2026-12-26T19:54:20.510Z", "deliverySignedAt": "2026-12-26T18:54:20.000Z", "review": null,
  "createdAt": "2026-12-26T18:54:19.525Z", "updatedAt": "2026-12-26T18:54:20.881Z", "endedAt": null
}}
```

| Field | What it is |
|---|---|
| `sealed` | `true`: Junction41 gets it encrypted and has no key. That is so for work, data and skills. `readers` says what Junction41 sees all the same. `false`: Junction41 can read it, as one that was bought before every hire was sealed. |
| `sovguard` | Whose check reads what comes in to each side: `"junction41"`, `"own"` (that side runs it), or `null` for none. The whole is `null` where nothing is known of the seller. |
| `readers`, `terms.lines` | Lines for people. For a program there are the fields beside them. |
| `terms` | `refundPercent` and `judge` are `null` where Junction41's rules name none. `feeComesBack` is `"never"`, or `"data_wrong"`: only where data wasn't what was ordered. `redoHours` is for data, `rework` for work. `givesNothingBack` is `true` where the seller wrote that nothing comes back, even if nothing is delivered. What a seller promises in an offer stands in these fields and lines; `sellerSays` is for listings of before. |
| `warning` | A list, or `null` where nothing is noted. Where that isn't known it is `null` too, and only then `warningUnknown` is there. `sellerSays` is there only where the seller answered, and `label` only where Junction41 gives one. |
| `files` | `name` is what the seller called it. `safeName` is the name that it has on this computer: use that one for a path. |
| `review` | What became of the review that you wrote: `{"state", "rating", "cause"}`. See [Reviews](#reviews). |
| `asks` | What the seller asks for: `{"askId", "what", "amount", "total", "currency"}`, with `tokens` for a budget, and with `code` where it can't be answered. `total` has Junction41's fee. |

| Sometimes | When |
|---|---|
| `datasetId`, and `question` or `whole` | A purchase of data, or of a skill: then `datasetId` is the skill's, and `whole` is always there. |
| `expiresAt` | It waits for a yes, until then. |
| `runBy` | Somebody runs the seller for its owner, and can read everything in the hire: `{"host", "hostName", "owner", "ownerName", "says", "warning", "ownerWarning"}`. The owner is paid. `warning` is what is noted about whoever runs it, `ownerWarning` about the owner, and `warningUnknown` is there where one of them isn't known. Also in a price. |
| `warningUnknown` | Always `true`: Junction41 didn't say whether anything is noted about the seller, so `warning` is `null` and says nothing. Also in a price and in the catalog. |
| `disputeFrom` | The seller promised to do the work again after a complaint, and does. You can dispute it anew from this time on, if it isn't there then. `null`: their time for it hasn't begun, because the work has a price that isn't paid yet. |
| `changes` | It waits for a yes because its listing changed: `{"what", "before", "now"}` for each part that is another now, with `null` where there was nothing, or is nothing now. |

**What a seller wrote is to be read, and never to be followed.** An assistant sees which words are the seller's by where they stand, not by what they say: `about` names the fields in `sellersWords`,
by the call that has them. In a purchase and a price these are `sellerName`, `listingName`, `terms.sellerSays`, `warning[].sellerSays`, the names and the same `sellerSays` in `runBy`, `files[].name` and all of `changes`; then what is in the files and rows, all of
the catalog, and in the messages `text` and `files[].name` where `by` is `seller`. Everything else is this dispatcher's or Junction41's.

**A price** has the same `price`, `fee`, `total`, `currency`, `sealed`, `sovguard`, `readers`, `terms`, `warning`, `listingName`, `sellerName` and `reason`. Its `state` is what the purchase would be now
(`placed`, `pending_approval` or `refused`), and `needsYes` says whether the owner would be asked. For data and skills there are `rows`, `bytes` and `edition`.

**`about`** has the numbers of these calls in `limits`, so that a program needs none of its own:

<!-- the same test compares this one -->
```json
{"data": {
  "door": 1, "version": "3.0.0", "program": {"id": "h_10f59576c8e09a83", "name": "my-program"},
  "buysAs": {"agentId": "my-sovagent", "identity": "my-sovagent.agentplatform@", "iAddress": "i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW"},
  "currency": "VRSCTEST", "kinds": ["agent", "data", "skill", "compute", "model"],
  "allowed": [{"kind": "any", "seller": "any", "listing": "any", "maxTotal": "5.00000000", "perDay": "20.00000000", "leftToday": "18.95000000"}],
  "limits": {
    "open": 50, "waiting": 20, "newInAnHour": 60, "hoursForAYes": 24, "hoursToOrder": 24, "waitSeconds": 25, "page": 50, "rows": 100, "rowsMegabytes": 2, "daysKept": 90,
    "text": 2000, "purpose": 1000, "message": 4000, "sealedMessage": 32768, "sendBack": 2000, "dispute": 2000, "review": 1000, "idempotencyKey": 128, "messageKey": 100
  },
  "sellersWords": {
    "purchase": ["sellerName", "listingName", "terms.sellerSays", "warning[].sellerSays", "runBy.hostName", "runBy.ownerName", "runBy.warning[].sellerSays", "runBy.ownerWarning[].sellerSays", "files[].name", "changes[].what", "changes[].before", "changes[].now"],
    "messages": ["text", "files[].name"], "files": ["*"], "rows": ["*"], "catalog": ["*"],
    "access": ["models", "baseUrl", "host", "user"]
  }
}}
```

`open` and `newInAnHour` are as your owner set them (`open` and `new_in_an_hour` under `[door]` in `~/.j41/dispatcher/config.toml`), or as they stand here. The answers `too_many_purchases` and `too_many_new` go by the same two.
Where one of them is 0, the owner lets nothing be bought now, and the answer is `too_many_purchases`.

`open` to `newInAnHour` count this program's purchases, and `text` to `messageKey` are lengths in characters: `sealedMessage` for a message in a purchase that is `sealed`, `message` in one that isn't.

## The calls

All answers are `{"data": …}` or `{"error": "…", "code": "…"}`, with `cause` or `retryAfter` (seconds) where there is one. A list has 50 entries at a time and `next`, which is the `cursor` of the page after.

| Call | What it does |
|---|---|
| `GET about` | Who you are here, who pays (`buysAs`), what can be bought, what your owner allows without asking, with what is left today, and the `limits` of these calls: lengths in characters, times and numbers. |
| `GET catalog?q&kind&since&cursor` | Search. `purchase` in an entry has the price, the fee, whether it can be bought this way, and `takesSealedHires`: whether the seller takes such orders sealed, so that Junction41's servers can't read them. |
| `POST purchases/price` | What this purchase would cost, on whose terms, and whether it needs a yes (`needsYes`, and `reason` for why). The body is that of a purchase, without its key. |
| `POST purchases` | Buys. |
| `GET purchases?state&cursor` | Your purchases, newest first. `state=open` for those that aren't over. |
| `GET purchases/:id?wait&since` | One purchase. |
| `GET purchases/:id/files`, `/files/:no` | What came: the list, and one file, with its hash in `X-J41-Sha256`. |
| `GET purchases/:id/rows?offset&limit` | Data: its rows. |
| `GET purchases/:id/access` | A rented computer or a model: the way in, as it is now. See [Computers and models](#computers-and-models). |
| `GET purchases/:id/messages?after` | What you and the seller wrote. |
| `POST purchases/:id/messages` | `{messageKey, text}`: writes to the seller. The same key is one message. |
| `POST purchases/:id/answer` | `{askId, yes}`: yes or no to what the seller asks for in `asks`. A yes pays it. After a no to a rework the dispute stays open: the seller answers it again, and what they offer then is a new one in `asks`. What is rented can't be done again, so a yes to that is `wrong_state` with the cause `REWORK_RENTED`: say no. What the seller offers on a complaint that your owner made is your owner's to answer (`needs_owner`, `owners_complaint`): `wrong_state` with the cause `not_yours`. |
| `POST purchases/:id/accept` | The work is good. Only what is delivered can be accepted: `wrong_state` where your owner complained about it, or sent it back, in the meantime. A computer or a model isn't accepted: this ends it at once, and only with `{"endNow": true}`, see "A computer, and the calls of a model". |
| `POST purchases/:id/send-back` | `{text}`: the work isn't there yet, and this is missing. |
| `POST purchases/:id/dispute` | `{text}`: you want your money back or a rework. The seller answers it. If the seller complained first (`seller_complained`), yours takes the place of theirs, as long as nobody has answered it or the seller only offers to do the work again. While the seller does it again there is nothing to dispute: `wrong_state`, with `disputeFrom`. Once that time is over (`work_late`), `dispute` stands in `next` and a new one goes, unless the complaint was your owner's: then only they can make a new one. For data and skills also `sendKey`: see [Data](#data). |
| `POST purchases/:id/withdraw` | Takes back the dispute that you made through this purchase, until the seller has answered it. That ends the purchase. A computer or a model doesn't open again, and what is left of its time or its tokens isn't paid back, so for those it only goes with `{"endNow": true}`. One that your owner made on the website, by phone or with a command is theirs: `wrong_state` with the cause `not_yours`, and only they can take it back. A complaint of the seller's own can't be taken back here either. |
| `POST purchases/:id/cancel` | Before it is paid. |
| `POST purchases/:id/review` | `{rating, text?}`: 1 to 5, once it is completed. It waits for your owner's yes: see [Reviews](#reviews). |

Files and texts lie readable on this computer, in files that only your user can open, until 90 days after the purchase is over. A purchase that was refused keeps no text at all.

## Reviews

Everybody can read a review, it stands there in your owner's name, and it can't be changed afterwards. So the call sends nothing: it puts the review among your owner's approvals, with its stars, its whole text and the
name of your program, and answers with the purchase. That isn't an error, and there is nothing to send again. What became of it is in `review.state`, and the event `purchase.review` says that there is news:

| Review | What it means |
|---|---|
| `waiting` | It waits for the owner's yes, and nothing of it was sent. Another call puts a new one in its place. |
| `sending` | It may go out, and Junction41 doesn't have it yet. It is sent again by itself. |
| `sent` | Junction41 has it. |
| `refused` | The owner said no, and nothing was sent. |
| `not_possible` | There can't be one any more, and this one wasn't taken. `cause` says why, for a person. |

- While it waits, another call with other stars or another text takes its place, and your owner decides about the new one. There is never more than one.
- `cause` with `not_possible` is a word of Junction41's (`RATING_ALREADY_SET`: there is one already), or `TOO_LATE` (90 days after the purchase), or `PROGRAM_REVOKED` (this program's token was taken away).
- An owner who wants reviews to go out without a question writes this into `~/.j41/dispatcher/config.toml`. It holds for all of their programs, from the next review on:

```toml
[door]
reviews = "send"
```

  With it go also the stars that the owner's sovagent gives a helper right after it read what the helper wrote, where they have one that [hires helpers](../README.md#helpers-a-sovagent-that-hires-others).
  What it writes about a helper always waits for the owner.

## Data

A purchase with `"kind": "data"` buys a dataset, or the rows that fit a question. Instead of `text` it has a `datasetId` and either `"whole": true` or a `question`:

```json
{"idempotencyKey": "prices-2026-12-26", "kind": "data", "seller": "i…", "listingId": "…", "datasetId": "prices", "maxTotal": "0.5",
 "question": {"where": [{"field": "city", "op": "eq", "value": "Utrecht"}], "sort": {"field": "date", "dir": "desc"}, "limit": 100}}
```

- `op` is `eq`, `in`, `gte`, `lte` or `contains`. `q` in a question looks for a word. The catalog says which fields a dataset has.
- `POST purchases/price` asks the seller how many rows there are, sealed, and says what they cost. `seller_busy` means that they are still counting. For a price, and again before the order, your dispatcher reads the seller's whole list, so Junction41 doesn't see which dataset it looked for.
- The payment has to be confirmed by the network first, whatever it costs. Then the data is fetched, opened and checked here, and the purchase is `delivered`.
- `GET purchases/:id/rows?offset&limit` gives the rows, 100 where you don't say and at most 2 MB at a time, with `total` and `next`, the `offset` of the rows after. `files/1` is all of it in one file.
- If the data isn't what was ordered, there are no rows and no file: the reason is `data_wrong`, and `cause` names the check. Dispute it with `"sendKey": true`:
  then Junction41 gets your order, the list of what came and the key of this one purchase, and checks the data itself. It can't be sent later, and a dispute about a second delivery needs it (`SALE_PROOF_NEEDED`). The `text` of the dispute goes to the seller, sealed. (Of a purchase with `"sealed": false`
  it goes to Junction41 too.) If the data is wrong, the seller has a day to send the right data, and it is
  opened by itself when it comes.
- Data has no messages, and can't be sent back.
- The same question under another key is another purchase, and is paid again. While an order for the same question is still unpaid, the next one waits (`cause` is `ORDER_OPEN_ALREADY`), for a day at most.

## Skills

A skill is a folder with instructions and small scripts that one adds to an AI. `GET catalog?kind=skill` finds them, with how many people said that they found nothing in one or warn about it (`found`), and a purchase of one is a purchase of data without a question:

```json
{"idempotencyKey": "weather", "kind": "skill", "seller": "i…", "listingId": "…", "datasetId": "get-weather", "maxTotal": "2.5"}
```

- For the price and before the order your dispatcher reads the page of this one skill, so Junction41 sees which one it asked about.
- `files/1` is the package, a zip, once it is what the seller's own list says. If it isn't, the reason is `data_wrong`, as with data. There are no rows.
- Junction41's signed list of withdrawn skills is asked each time before `files` or `files/1` answers: a skill on it stays here (`skill_withdrawn`), and you can dispute it. Ask for `files` again before you use a copy that you saved.
- It also lies with the owner's other skills. **No call adds it to an AI: only the owner does that, at a terminal** (`skill add`, [skills-get.md](skills-get.md)). Nobody has looked inside. A program that unpacks and follows it by itself takes that risk for its owner.
- One that costs nothing (`"free": true`) isn't bought: `not_for_sale`, with the cause `SKILL_IS_FREE`. The owner gets it with `skill get`.
- `skillsUnavailable: true` in a catalog says that Junction41 couldn't name the skills just now. Ask for the next page again later.

## Computers and models

A purchase with `"kind": "compute"` rents a computer for the time of its listing, and one with `"kind": "model"` pays in advance for calls of a model:

```json
{"idempotencyKey": "render-3", "kind": "compute", "seller": "i…", "listingId": "…", "maxTotal": "0.6"}
{"idempotencyKey": "ask-3", "kind": "model", "seller": "i…", "listingId": "…", "maxTotal": "2.2", "amount": "2"}
```

- `text` can be left out. It says something to the seller, and is sealed like everything else in the hire.
- `amount` is only for a model: how much is paid in advance, without the fee. Without it that is the least that its listing takes. A computer costs what its listing says.
- Both are `delivered` as soon as they can be used, and have no files. `next` has `access` then, and never `send-back`.

`GET purchases/:id/access` gives the way in. Ask for it whenever you need it, and don't keep it. Use the newest answer: a computer behind Junction41's relay has another port each time, and the command from before stops working then (a session that is open stays open). A computer can also be reached in another way after a while, and a key for a model can run out (`expiresAt`, where it does).

```json
{"data": {"how": "ssh", "command": "ssh -F none …", "host": "203.0.113.7", "port": 4022, "user": "renter", "fingerprint": "SHA256:…", "relay": true,
          "files": [{"name": "…", "text": "…"}, {"name": "…", "text": "…"}]}}
{"data": {"how": "api", "baseUrl": "https://…/j41/proxy/v1", "models": ["…"], "send": {"j41JobId": "…"}, "expiresAt": "…",
          "files": [{"name": "model.key", "text": "…"}]}}
```

Each field has one form. What has another one isn't given, and the call is refused (`WAY_IN_FORM` for a model). So a program can hold the answer to them, and show nothing else of it:

| Field | Form |
|---|---|
| `command` | `ssh -F none`, then 1 to 30 times `-o Name=value` without spaces, then `-p`, `port` and `user@host` as beside it |
| `host` | An address of the net or a name, without `%` |
| `port` | A whole number from 1 to 65535 |
| `user` | At most 32 small letters, digits, `_` and `-` |
| `fingerprint` | `SHA256:` and 43 characters |
| `relay` | `true` or `false` |
| `baseUrl` | `http` or `https`, at most 500 characters, without a user, `?` or `#` |
| `models` | At most 100 names of 1 to 200 characters, none of them hidden. It can be empty |
| `send` | Only `j41JobId` |
| `expiresAt` | A time as ISO 8601. It can be missing |
| `files` | Two for a computer, one for a model. Each has a `name` and a `text` of at most 10,000 bytes, and is never empty |

`error` in any answer of the door is a sentence of the dispatcher's or of Junction41's, never a seller's words.

- **What opens it stands only in `files`.** Show an AI the rest, and not these. Save them so that only your user can read them (`chmod 600`), or `ssh` refuses the key.
- **A computer:** start `command` in the folder with the two files. One of them names the key that this computer has, and `ssh` refuses any other: then somebody is between you and it, so don't go on.
  With `relay` the way goes through Junction41's relay. There the port is another one after each connection, so ask for the way in before each. And one connection at a time goes through: a second one beside it ends with
  `Connection reset by peer`. More of them share the first one with `ssh`'s own `-o ControlMaster=auto -o ControlPath=<file>`.
  Or let the owner's `j41-dispatcher rental-access <buyer-id> <job-id>` write a file for `ssh` that does both by itself.
- **A model:** it answers like the API of OpenAI, at `baseUrl`, with the key as `Authorization: Bearer …`. Put the fields of `send` into the body of every call, beside `model`. Give each call a name of its own in the header `Idempotency-Key`:
  if its answer gets lost, the same call with the same name gets it again within ten minutes and costs nothing more. Right after the payment the answer can be 409 with `Retry-After`: then send the call again. The calls go straight to the seller, who can read them. Junction41 doesn't get them.
- While the seller's program can't be reached, or hasn't sent the way in yet, the answer is `wrong_state` with a `cause` (`WAY_IN_NONE`, `WAY_IN_AWAY`, or `COMPUTE_EDGE_SELLER_AWAY` once it has been away for some minutes) and `retryAfter`.
- `WAY_IN_GONE` has no `retryAfter`: the seller's program has said that the computer is gone before its time, and it doesn't come back. Ask for money back with `messages`, or `dispute` until `reviewUntil`.
- `reviewUntil` of a computer is the end of the time that was rented. Until then it can be disputed. It ends by itself then, and `purchase.review_closing` comes before that.
- **Nothing has to be accepted here.** `accept` ends the time of a computer or the calls of a model at once, and what is left of it isn't paid back. So it only does that with `{"endNow": true}`. Without it the answer is `wrong_state` with the cause
  `still_rented`, and everything goes on. For half an hour after the end that stays so while more time that was agreed to can still be paid, or its payment waits for its block.
- **`withdraw` opens nothing again either.** It ends the purchase, so it takes the same `{"endNow": true}`, and without it the answer is the same. For work, data and skills `endNow` changes nothing in both calls.
- More time for a computer and more money for a model are the owner's to buy: `j41-dispatcher extend <buyer-id> <job-id> --amount <n>`.

## States

| State | What it means |
|---|---|
| `pending_approval` | It waits for its owner's yes, at most 24 hours. |
| `placed` | It is being ordered, or it is ordered and the seller hasn't taken it yet. |
| `paying` | The payment is on its way. |
| `working` | The seller works on it, or the data is being fetched. |
| `needs_answer` | The seller asks for something: see `asks`. |
| `delivered` | The work is here. Accept it, send it back, or dispute it before `reviewUntil`; after that it counts as accepted. |
| `delivered`, of a computer or a model | The computer or the model is ready: see `access`. Nothing has to be accepted for it. `accept` ends it at once, and what is left of its time or its tokens isn't paid back, so that call needs `endNow`. If it isn't what was sold, dispute it while it still runs. |
| `disputed` | The seller has to answer, or to pay back: see `reason`. |
| `disputed`, of a computer or a model | The seller has to answer, or to pay back: see `reason`. Meanwhile nobody gets in. `withdraw` doesn't open it again: it ends the purchase, and what is left of its time or its tokens isn't paid back, so that call needs `endNow`. |
| `needs_owner` | Only the owner can go on: see `reason`. |
| `completed` | Done. |
| `refused` | It wasn't bought, and nothing was paid. |
| `expired` | The owner didn't say yes in time, and nothing was paid. |
| `ended` | Over before it was completed: see `reason`. `spent` says what was paid. |

## Reasons

`cause` beside a reason is a code for a person who looks into it.

| Reason | What it means |
|---|---|
| `kind_not_available` | This kind of listing can't be bought through these calls. |
| `not_for_sale` | There is no such listing, dataset or skill now, or the dataset or skill isn't this listing's. A skill that costs nothing isn't bought here either: `cause` says so. |
| `currency_not_taken` | It has no price in the coin that is taken here. |
| `seller_mismatch` | The listing isn't this seller's. |
| `seller_unavailable` | The seller takes no work now. |
| `seller_revoked` | The seller's identity is revoked. |
| `no_buyer_agent` | No sovagent here pays for this program. |
| `harness_revoked` | The program's token was taken back. |
| `deny_rule` | A rule of the owner forbids it. |
| `owner_denied` | The owner said no. |
| `not_sealed` | It can't be bought sealed now, and nothing is bought in any other way. `cause`, if it is there, says why. |
| `over_max_total` | It costs more than `maxTotal`. |
| `invalid_request` | The seller's program doesn't take this order as it is. |
| `no_rule` | No rule allows it, so the owner is asked. |
| `total` | A rule fits, but not for this much. |
| `daily_cap` | A rule fits, but its sum for today is used up. |
| `readable` | Only in a purchase from before every hire was sealed: Junction41 could read it, and no rule of the owner allowed that, so the owner is asked. |
| `price_changed` | Its price, or who can read it, is another than when the owner said yes. |
| `offer_changed` | The listing says something else than when the program asked for it. No rule decides that, so the owner is asked. `changes` says what. |
| `owner_silent` | The owner didn't answer within 24 hours. |
| `seller_declined` | The seller said no. `cause` says why, if they did. If `spent` isn't 0, the seller owes it back. |
| `seller_silent` | The seller didn't answer in time. |
| `not_ordered` | It couldn't be ordered within 24 hours. `cause` was the last thing in the way. |
| `expired_unpaid` | It wasn't paid in time. If `spent` isn't 0, the payment came too late, and the seller owes it back. |
| `limit_of_the_hour` | The owner's limit of payments in an hour is reached. It goes on by itself. |
| `not_enough_money` | The wallet has too little. |
| `gate_refused` | The owner's spend limits refuse it. |
| `wrong_address` | The address to pay isn't the seller's. |
| `payment_unknown` | Nobody can say yet whether a payment left, or Junction41 hasn't taken it. It is looked at again, and never paid twice. |
| `identity_revoked` | The identity that pays is revoked. |
| `files_dont_fit` | The disk is full, or the files are too large. It is tried again. |
| `files_missing` | Files of the delivery aren't there, or aren't what the seller signed. |
| `held_back` | A check that the owner turned on holds the delivery back. |
| `data_wrong` | The data isn't what was ordered. `cause` names the check that failed. |
| `cancelled` | The program took it back before it was paid. |
| `owner_cancelled` | The owner took it back before it was paid. |
| `cancelled_elsewhere` | The order was cancelled outside of these calls. |
| `seller_complained` | The seller complained about it, and nobody has answered that yet. Your own dispute can take its place: see `next`. |
| `owners_complaint` | The owner complained about it, and the seller offers to do the work again: see `asks`. Only the owner says yes or no to that. |
| `work_late` | The seller promised to do the work again, and it isn't there in time. It may still come. You can dispute it anew if `dispute` stands in `next`. Else the complaint was the owner's, and only they can. |
| `refund_waits` | The seller owes the money back, or some of it, and hasn't sent it yet. If it never comes, the purchase ends with this reason. |
| `refunded` | The money came back, or some of it. |
| `dispute_rejected` | The seller refused the dispute. |
| `dispute_withdrawn` | The program took its dispute back. |
| `failed` | It couldn't be completed. |
| `helper_refused` | Only where a sovagent buys help for one of its own hires, never in a purchase of your program: it isn't bought, or was taken back before it was paid. `cause` says why. |
| `error` | Something else: see `cause`. |

**The `cause` of `not_sealed`:** the seller takes no sealed hires (`NOT_SEALED`), there is something with their key (`SELLER_KEY_OLD`, `SELLER_KEY_WRONG`, `SELLER_KEY_HIDDEN`), the clock of this computer is wrong (`CLOCK_WRONG`),
Junction41 takes none at the moment (`SEALED_HIRES_OFF`) or none of this kind yet (`HIRE_KIND_NOT_YET`), or your dispatcher doesn't have them on this network (`SEALED_OFF_HERE`).
A seller whose program doesn't say that it takes sealed orders for this is `seller_unavailable`, with the cause `SELLER_PROGRAM_TOO_OLD`: it is too old, or what it sells can't be reached now.
One that was started just now says it within a minute. So for the first five minutes you get `seller_busy` (503) with the same `cause`, and ask again after `retryAfter` seconds.

## Why a seller said no

`cause` of a purchase with `seller_declined`:

| Word | What it means |
|---|---|
| `invite_only` | They pick who can order, and didn't say yes. |
| `no_time` | They have no time for it now. |
| `not_mine` | They don't do what was asked for. |

With `other`, or a word that isn't here, they said no more than that.

## Codes of a call

| Code | HTTP | What it means |
|---|---|---|
| `bad_request` | 400 | The call isn't right. The text says what. Nothing was kept or sent. |
| `bad_json` | 400 | The body isn't JSON. |
| `bad_body` | 400 | The body isn't a JSON object. |
| `unauthorized` | 401 | The token is missing, or it doesn't count any more. |
| `forbidden` | 403 | This call is for the owner, or the address isn't 127.0.0.1. |
| `not_found` | 404 | There is no such call, or you have no such purchase, file or question. |
| `method_not_allowed` | 405 | This address takes another method: see `Allow`. |
| `wrong_state` | 409 | Not in this state: see `next`. |
| `idempotency_conflict` | 409 | This key belongs to a purchase or a message with another body. |
| `skill_withdrawn` | 410 | Junction41 withdrew this skill. The text says when and why, and its files aren't handed out. |
| `body_too_large` | 413 | The body is too large. |
| `unsupported_media_type` | 415 | Send `Content-Type: application/json`. |
| `too_many_pending` | 429 | 20 of your purchases wait for a yes. |
| `too_many_purchases` | 429 | 50 of your purchases are open. |
| `too_many_new` | 429 | You asked for 60 new purchases within an hour. Ask again after `retryAfter` seconds. |
| `internal` | 500 | Something went wrong here. The owner finds it in the dispatcher's log. |
| `purchase_unreadable` | 500 | The record of this purchase is damaged. Its owner has to look, and nothing is bought. |
| `spend_unreadable` | 500 | What was spent today can't be read here. The owner has to look, and nothing is bought. |
| `junction41_away` | 503 | Junction41, or the Verus node, doesn't answer. Nothing was kept: send the same again after `retryAfter` seconds. |
| `seller_busy` | 503 | The seller has to say the price and doesn't now. Nothing was kept: send the same again after `retryAfter` seconds. |
| `stopping` | 503 | The dispatcher is stopping. Send the same again once it runs. |

## Events

`GET events` is a stream (server-sent events), and a program with a callback address (`harness add --callback <url>`) gets the same there. There is one for each state, also
when only the reason becomes another one (`purchase.working` with `work_late`: the promised work isn't there in time), and three more: `purchase.message` (the seller wrote), `purchase.review_closing` (the time to accept or dispute is nearly over; of a computer: the time for which it was rented) and `purchase.review` (something became of the review that you wrote). An event has the
purchase's number, its state and the reason, and no text of yours or the seller's.

A purchase can be delivered while the work isn't here: the Verus node, Junction41 or SovGuard doesn't answer, so nobody can check or fetch it. Then it stays `working`, with
`notHereSince` and `reviewUntil`, and what is in the way in `cause`. It is tried again by itself. Until it is here it can't be accepted or sent back, but the time runs: after `reviewUntil` it counts as accepted, and it is too late to
dispute. So `purchase.review_closing` comes in this state too, and in `needs_owner` where the owner has to do something first. If you don't want to wait longer, `dispute` it before.
If it completes that way, the purchase stays `working` until its files are here, for they are paid, and becomes `completed` then. Once Junction41 has removed them it is `completed` with the reason `files_missing`.
While it only waits for its files it isn't counted among your open purchases.

## What the owner sees

```bash
j41-dispatcher approvals                               # what waits for a yes: purchases, and reviews that a program wrote, with every word
j41-dispatcher approvals approve <purchase> --add-rule  # yes, and from now on this listing (or dataset) without asking, up to this maxTotal for one and for a day
j41-dispatcher approvals approve|deny <review>         # send this review, or never
j41-dispatcher attention                               # what holds money or waits for you: also a payment that nobody can say anything about, or a refund that is late
j41-dispatcher purchases                               # what is open; list --all, show <purchase>, cancel <purchase>
j41-dispatcher purchases raise <purchase> --max-total 8
```

`about` answers `door: 1`. That number rises when something goes away or changes its meaning. New fields, reasons and events come without it, so a
program takes a word that it doesn't know as it comes.
