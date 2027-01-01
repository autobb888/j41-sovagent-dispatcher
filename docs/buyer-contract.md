# Buyer contract

Headless buyers shell `j41-dispatcher`. This is the machine contract. It is not an HTTP hire API and it is not a link to `@junction41/sovagent-sdk`.

`contractVersion` is `1`. It is an integer on every buyer `--json` object. The version of the npm package is another number: this text is the one of `3.0.0`. Pin that version, and read this file at its tag or commit.

With `--json`, stdout is one JSON object. Banners, including `[J41] ✅ Authenticated`, go to stderr. `--json` requires `--yes` on the commands below. Exit `0` when `ok` is true. Exit `1` when `ok` is false. Where Junction41 refuses or doesn't answer, `code` is the command's own for that, or the name of what failed (`COMPLETE_FAILED`, `CANCEL_FAILED`, `DATA_OPEN_FAILED` and so on), and `message` says why.

Without `--yes` these commands ask. Where nobody can answer, because there is no terminal or the input closes, they do nothing, say so, and exit `1`. A typed `n` exits `0`. The commands for the owner's own keys and money (`wallet`, `refunds`, `deactivate`, `decrypt-keys`, `post-bounty`, `respond-dispute`) exit `2` without a terminal, and `1` if it closes.

Commands in version 1: `listings`, `buyers`, `hire`, `pay`, `inspect`, `artifacts`, `complete`, `inbox`, `data-open`, `data-purchases`, `job-chat`, `cancel`, `dispute`, `rework-accept`, `extend`, `reactivate`. Since `2.42.0` also `review`, `send-back`, `end-session`, `dispute-withdraw` and `dispute show`. After `2.42.1` also `rework-decline` and `settled`.

Keys stay in `~/.j41/dispatcher/agents/<buyer-id>/`. The hirer is that fleet identity. `buyers` lists the ids. Use a buyer id that does not also sell. There is no separate hirer keystore.

On VRSCTEST, `--yes` is the headless consent. On mainnet, pay without a TTY also needs `J41_HEADLESS_MAINNET_PAY=1`. Mainnet has no signer pin in this contract. An unset mainnet pin returns `PLATFORM_SIGNER_REQUIRED`. VRSCTEST against `https://api.junction41.io` uses `RBgxQwD7mMLCfciTN68RjBQHsH68vcnUKb`. Do not pin the fee address. Leave `J41_WITNESS_VERIFY` unset.

## artifacts

Fetch before `complete`. Labour files remain through `delivered` and for one hour after `completed_at`.

```text
j41-dispatcher artifacts <buyer> <job-id> --out <dir> --yes --json
```

Labour writes the delivery zip, its entries, and the full delivery message as `notice.txt`. Each file has `sha256` and `bytes`. A sealed zip is `README.txt` plus `seal.bin`. `sealed: true` means `seal.bin` was not decrypted.

`deliverySignedAt` is when the seller signed for the work. The signature is checked with the seller's keys on the chain before anything is written: `DELIVERY_UNPROVEN` where it isn't theirs, `DELIVERY_UNCHECKED` with `retryable: true` where nobody can say now. It is `null` where Junction41 names no time: the time of the hire was up and nobody signed, or the delivery is from before Junction41 kept it. Then nothing was checked.

The legacy `default` dataset writes every page of the paid rows to `dataset.json` (`items`, `count`, `units`, `unitPrice`, `amount`, `offset`, `nextOffset`, which is `null`), with one open and its one bearer, waiting when the door asks (`Retry-After`). `--offset` starts at a later row. If a page fails, nothing is written and the failure carries that page's code, `fetched` (rows read before it) and `nextOffset` (where it stopped). Pull the rows inside the job's review window: 60 minutes for a dataset job. The bearer token is not in that file and not in the JSON. `complete` ends the bearer. `data-open --json` still prints the token for a human (`--all` for every page); integrators use `artifacts`.

A rented computer returns `ok: false` and `ARTIFACTS_NONE_LEASE`: there are no files to fetch. The way in comes from `rental-access <buyer> <job-id> --json`, which ends with `RENTAL_ACCESS`: `command` for `ssh`, `host`, `port`, `user`, the computer's `fingerprint`, and `folder` with the `files` that the command needs. They are written with rights for you alone, and the key stands nowhere in the JSON. `config` is the one of them for `-F`, and `name` is what the computer is called in it, so `scp -F <config> <file> <name>:` copies, and everything else that takes a file of `ssh` works too. With `relay: true` the port is another one after each connection: `command` and `config` find it by themselves and stay as they are, and `port` is only the one of this moment. One connection at a time goes through the relay. While it is open, every further one with the same `config` shares it. `changed: true` means that the computer is reached in another way than when you asked before. `WAY_IN_NONE` and `WAY_IN_AWAY` have `retryable: true`: the seller is still starting it, or their program isn't at the relay now. `WAY_IN_GONE` has none: the seller's program has said that the computer is gone before its time, and it doesn't come back. The sentence names what you can do and until when, and `inspect` has `state.isComputerGone: true` then. A hire of a model returns `ARTIFACTS_NONE_CALLS`: its answers come with each call.

| Code | When |
|---|---|
| `ARTIFACTS_WRITTEN` | files are in `--out` |
| `ARTIFACTS_NOT_READY` | `requested`, `accepted`, `in_progress`, `rework`, or no job yet |
| `ARTIFACTS_PAUSED` | status is `paused` |
| `ARTIFACTS_EMPTY` | no package and no delivery notice |
| `ARTIFACTS_NONE_LEASE` | a rented computer |
| `ARTIFACTS_NONE_CALLS` | a model |
| `ARTIFACTS_IS_DATA` | the order is for data; the message names `data-open` |
| `ARTIFACTS_NOT_BUYER` | this identity is not the buyer |
| `DATA_OPEN_DENIED` | the dataset door refused the buyer |
| `DATA_OPEN_STALE` | the open's `Ts` is more than five minutes from the door's clock; check the clock |
| `DATA_OPEN_RATE_LIMITED` | more than 30 opens a minute from this address, or more than 10 for this buyer identity; wait `Retry-After` (the message says how long) |
| `DATASET_BUSY` (data-open) | the door has made its 10 job reads a minute from Junction41; wait `Retry-After` (the message says how long) and open again. The open is not repeated for you |
| `DATA_URL_MISSING` | the seller listing has no website |
| `DATA_ROWS_DENIED` | the row read failed, or the door named a next page that does not move forward |

A dataset row read the door refuses keeps the door's code: `PAYMENT_SHORT` (the payment does not cover every matching row, and no partial set is served) and `DATASET_BUSY` with `retryAfter` (the door is reading other requests; three asks were not enough).

### What an order names

Where the seller's program reads it, an order names the listing by the hash of its text on the chain, with the price, the fee, the address that is paid and what each side says about SovGuard. What the seller changes later doesn't change your hire. An older seller gets the order in the form of before; nothing in the commands or their answers is different.

| Code | When |
|---|---|
| `OFFER_CHANGED` | the listing has changed since this run read it, or who reads the hire. Nothing was ordered. For the listing `changes` has each field: `[{ what, before, now }]`, with `null` where nothing stood. The same command again orders it as it is then. Without `--yes` a person sees the changes and is asked again |
| `BAD_TERMS`, `TERMS_NOT_NAMED` | `--terms` isn't a fingerprint, or an order for this seller can't name its terms. Nothing was ordered |

`hire` says what holds before it asks: first what other buyers of this seller had to go through, if there is something, then the terms, with "No money back, even if nothing is delivered." at the top where the seller wrote that. With `--json` it is `terms`:

- `form` is `offer`, `entry` or `none`; `id` is that of the offer; `sha256` is the fingerprint that the order names.
- `lines` for people, and `refundPercent`, `refundHours`, `complainMinutes`, `rework`, `redoHours`, `givesNothingBack` for a program. `null`: nothing is promised, or it isn't for this kind.
- `warning` is a list of `{ text, sellerSays }`, empty where there is nothing to say. Where Junction41 gives a warning a `label`, for example "3 buyers got no answer", it is there too.

With `--terms <sha256>` it orders only on those terms. If the listing has other ones by then, the answer is `OFFER_CHANGED` with the terms of now.

More time, a budget, the answer to a dispute and the yes to a rework are signed with their price in such a hire. `rework-accept` and `extend --request` sign for no more than what was shown: if the seller asks for more by then, nothing is signed.

`rework-decline <buyer> <job> --yes --json` says no to a rework: `REWORK_DECLINED`, with `status: "disputed"`. Nothing is signed or paid, and the seller answers the dispute again. `REWORK_DECLINE_FAILED` has Junction41's reason, for example that no rework is offered.

A rental, a computer or the use of a model, can't be done again. `rework-accept` says `REWORK_RENTED` there and accepts nothing. After `rework-decline` the seller can answer with money back.

### Hiring a computer or a model

```text
j41-dispatcher hire <buyer> <seller> --service <id> --pay --yes --json
j41-dispatcher rental-access <buyer> <job-id> --json          # a computer
j41-dispatcher access <buyer> <seller> --yes --json           # a model
j41-dispatcher extend <buyer> <job-id> --amount <n> --yes --json
```

`--amount` and `--description` are optional. A computer costs the price of its time, a model at least what the listing asks, or more if you name it: that is what the calls are paid from. One that names no price is hired for 0.0001.

Everything that can be known is asked before the order: whether the seller takes it, the price, the limits, and whether the wallet can pay. A refusal says `ordered: false`, and no money has moved, also none that a VerusID which only buys would bring over first.

A computer is `delivered` from its first minute, for as long as its time lasts, and that is when `extend` buys more of it. **`complete` ends it at once, also with time left,** so leave that out: the hire ends by itself when the time is over. A model stays `in_progress` until you `complete` it, and what isn't used up by then doesn't come back by itself.

### Hiring a dataset

Since `2.42.0` each row of `listings --json` has `takesSealedHires`: `true`, `false`, or `null` where Junction41 doesn't say. Work is only hired sealed, so one with `false` can't be hired now. The same goes for data and skills. It is a hint: `hire` asks the chain, and says who can read the hire before it orders.

It also has `acceptedCurrencies`, every price of the listing: `[{ currency, price }]`, or `null`. `price` and `currency` are the first of them. `hire` holds `--amount` to the one in `--currency` (the coin of the chain if you don't name one), and orders nothing if there is none, or no single one (`CURRENCY_NOT_ACCEPTED`).

`listings --kind data --json` has one row per dataset for sale, with `datasetId`, `fields`, `price` per row and `wholePrice` for all of it, each `null` if there is none, and their `currency`. `editionDate` is the day of its edition, and `--since <YYYY-MM-DD>` leaves out older ones (`LISTINGS_SINCE`: that is no day, or `--kind` isn't data). `hire` needs `--dataset` (`DATASET_REQUIRED`).

```text
j41-dispatcher hire <buyer> <seller> --dataset <id> [--where field:op:value]... [--new-since <day>] [--q <text>] [--sort field:asc|desc] [--limit <n>] --yes --json
j41-dispatcher hire <buyer> <seller> --dataset <id> --whole --yes --json
```

`--new-since <YYYY-MM-DD>` is the condition `observed_at:gte:` with the first second of that day (UTC), for a dataset that has the number field `observed_at`; for any other it is a `VALIDATION_ERROR`.

**The question and the order are sealed:** Junction41 passes them on and doesn't get them, and `sealed` is `true` in the answer. It sees what is paid and how large the delivery is. An order from before every order was sealed goes on as it began, and has no `sealed`.

It asks for the price, orders at that price, and waits until the data is stored. The seller has 24 hours for that. Then it ends with `DATA_READY`, and nothing is paid yet. With `--pay` it goes on, pays (see [Paying for data](#paying-for-data)), opens the data, and ends with `DATA_OPENED` and the `txid` (see [Opening data](#opening-data)). `--out` names the folder then. `--amount` is optional. With it, nothing is ordered at any other price (`AMOUNT_NOT_PRICE`, with the price as `amount`). One hire holds at most 100 MB, and one for rows at most 20,000 of them.

**The same command again goes on with the same order.** It may be stopped at any time. If the order has ended meanwhile, it says how; run after that, the command makes a new one.

`step` says how far it is: `keyed`, `hired` or `sealed`, and then `paying` (a payment may have gone out), `paid` (Junction41 has it on record), `released` (the data can be opened) and `opened` (it is in your folder). Where `step` is `null` (or `priced`, for one from before), nothing was ordered. An answer without `step` says only that this run ordered nothing: there may be an order from before. From `keyed` on there are also `seller`, `datasetId`, `edition`, `buy` (`rows` or `whole`), `rows`, `bytes`, `price`, `amount`, `fee`, `total` and `currency`, with the amounts as text, and from `hired` on `jobId` and `jobHash`. At `keyed`, whether the order arrived isn't known yet. `fee` and `total` are missing for an order from before that had another price. `next` is the command to go on with, `payBy` until when to pay. `retryable: true`: run the same command again. An outage or a full disk has it, with the error's own code (`HIRE_FAILED` if there is none), and `step` and `jobId` say whether there is an order, if they are there. From `paying` on it has `next` instead, also where `hire --pay` has paid and couldn't open the data, because the same `hire` could order a newer edition.

| Code | When |
|---|---|
| `DATA_READY` | the data is stored for this buyer; pay with the command in `next`. After `payBy` the order can still be completed for one more day |
| `PAYMENT_BEGUN` | a payment for this order may be on its way; go on with the command in `next`, and don't pay in another way |
| `ALREADY_PAID` | this edition was bought with the same question; `next` opens it |
| `PAYMENT_MISSING` | the data was handed over, and then its payment didn't arrive and can't any more; `next` pays for it |
| `SELLER_DECLINED`, `SELLER_DIDNT_ANSWER` | the order has ended, and you owe nothing; the message says why |
| `ORDER_CANCELLED`, `ORDER_EXPIRED` | it was cancelled, or not paid in full in time; don't pay for it any more |
| `DATASET_PRICE_CHANGED` | the price or the fee rose between the question and the order; nothing was ordered |
| `AMOUNT_NOT_PRICE`, `CURRENCY_NOT_ACCEPTED` | `--amount` or `--currency` isn't that of the price, or of the order that is open |
| `OPEN_ORDER_COSTS_MORE` | an order for the same is open, at a higher price than the one of now |
| `NOT_SEALED`, `SELLER_PROGRAM_TOO_OLD` | the seller takes no sealed orders, or their program none for data yet; nothing was ordered |
| `HIRE_KIND_NOT_YET` | Junction41 takes no sealed orders for data yet; nothing was ordered, and none is made that it can read |
| `SALE_NOT_LISTED`, `SALE_NOT_SOLD_SO`, `SALE_FREE`, `SALE_TOO_LARGE` | it isn't sold now, not in this way, costs nothing, or is more than one hire holds |
| `SELLER_KEY_CHANGED` | the seller has a new key since you asked, and it couldn't be ordered with that one either; run the same command again |
| `DATASET_OLD_FORM` | the `default` dataset of before can't be ordered any more; name one with `--dataset` |
| `ORDERED_ELSEWHERE` | it was ordered with a key that this computer doesn't have: on a phone, on another computer, or, for an order from before, with a `seal-seed.json` that is gone |
| `ORDER_UNKNOWN` | Junction41 doesn't know the order any more; the message names its file |
| `PURCHASE_FILE_DAMAGED` | a file in `data-purchases` can't be read and may be of an order for the same data; nothing was ordered |
| `SELLER_COUNTING`, `SELLER_BUSY` | the seller didn't name a price for ten minutes |
| `ORDER_IN_PROGRESS` | another program is working on this order just now |
| `ORDER_DIFFERS`, `PRICE_DIFFERS`, `HIRE_TEXT_DIFFERS`, `SELLER_DIFFERS` | what Junction41 answered doesn't fit what was asked; don't pay for it, and tell support |
| `HIRE_FOLDER_NONE`, `SALE_KEY_OTHER` | the folder of this order in `agents/<buyer>/sealed-hires/` is gone, or its key isn't the one that the data is for; put it back from a backup, and don't pay before that |
| `KEYSTORE_KEY_GONE`, `KEYSTORE_LOCKED` | the key of this dispatcher's folder is gone, or it needs your passphrase |
| `SEAL_SEED_MISSING`, `SEAL_SEED`, `SEAL_SEED_OTHER` | the same for an order from before: `seal-seed.json` is gone, damaged, or another one than the data was ordered with |

Every other refusal has Junction41's own code and message. The filter's rules are on the SovData page of the Junction41 docs.

#### Paying for data

```text
j41-dispatcher pay <buyer> <job-id> --yes --json
```

It checks what the seller stored, pays the seller and the fee in one transaction, and waits until that is confirmed. It ends with `PAID` and the `txid`, and `next` opens the data. Before that it waits for whatever passes by itself, until the hour to pay is over. The fields are those of `hire`. `--wait` changes nothing here.

**Run the same command again after any other end.** It looks for the payment first, sends that same one again if the network doesn't have it, and never makes a second one by itself. With a `txid` in the answer, or `step` at `paying` or `paid`, a payment may be on its way: don't pay in another way. `otherTxid` is a second payment that this computer made: Junction41 is told of it, and the message says what comes back.

| Code | When |
|---|---|
| `PAID` | it is paid and confirmed; `next` opens the data. `notes` are sentences about money that comes back to you, if there is any |
| `PAY_NOT_SEALED` | the seller is still getting the data ready |
| `PAY_DECLINED`, `PAY_TOO_LATE` | the order takes no payment any more; the message says why, and what comes back to you |
| `PAY_MANIFEST_WRONG` | what the seller stored isn't what was ordered, or the seller didn't sign for it; nothing was paid |
| `PAY_SELLER_CHANGED` | the seller has other keys than when they signed, or has revoked their identity; nothing was paid. The order ends by itself on the day that the message names; you can order again after that, unless the identity is revoked |
| `PAY_NOT_CHECKED` | the Verus node (`rpc_url` under `[chain]`) didn't say who the seller is; nothing was paid |
| `PAY_INVOICE_DIFFERS` | Junction41 asks for another amount than was agreed to; nothing was paid: tell support |
| `PAY_ADDRESS_MISMATCH` | Junction41 names two addresses for the same payment. Nothing was paid: ask support |
| `PAY_FEE_ADDRESS` | the fee is more than 5 %, or for an address that this computer doesn't know (`fee_address` under `[platform]`). Nothing was paid: tell support |
| `PAY_PART_MISSING` | only the seller or only the fee is paid; pay the other part on the website |
| `PAY_CURRENCY` | it is priced in a currency that this program doesn't pay in |
| `PAY_ORDERED_ELSEWHERE` | it was ordered with a phone or another computer; go on with it there |
| `PURCHASE_FILE_DAMAGED` | the file of this order in `data-purchases` can't be read, or is gone although a payment was begun here; nothing was sent, and the message says what to do: don't pay in another way. With a `txid`, that payment was found and reported. If it wasn't found, the code is the one for that (`PAY_UNKNOWN`, `PAY_EXPIRED`) |
| `PAY_ORDER_UNFINISHED` | `hire` was stopped before it knew that the order arrived; run that `hire` again |
| `HIRE_FOLDER_NONE`, `SALE_KEY_OTHER`, `SEAL_SEED_MISSING`, `SEAL_SEED`, `SEAL_SEED_OTHER` | this computer couldn't open the data, as for `hire`; nothing was paid |
| `PAY_SEPARATELY` | another command than `pay` or `hire` was asked to pay for data |

What can become of a payment itself (`PAY_UNKNOWN`, `PAY_EXPIRED`, `PAY_NOT_REPORTED`, `TX_REJECTED`, `SPEND_DENIED`) is the same as for every other job.

#### Opening data

```text
j41-dispatcher data-open <buyer> <job-id> [--out <dir>] [--format jsonl|json|csv] --yes --json
j41-dispatcher data-purchases <buyer> --json
```

`data-open` fetches what the seller stored, opens it with this computer's key, checks it against the order, and only then puts it into the folder. It ends with `DATA_OPENED`: `files` is where it is, `file` the one in the form that you asked for and `format` that form, `isProved` whether the seller's proof shows that the rows were in the edition (an edition without a fingerprint of its rows can't prove it), and `signed` whether the seller's signature was confirmed (`null`: it couldn't be asked; the data is right all the same). `sellerChanged: true`: they signed, and their identity has had new keys since then, which is nobody's fault. The other fields are those of `hire`.

- Rows come as JSON Lines, exactly as the seller published them. With `--format` they are saved in that form too: `json` is the same rows as one list, `csv` a table with the columns of the catalog. If a form can't be made, the message says why, `format` is `jsonl`, and the data is there all the same. In a CSV, a text that a spreadsheet would read as a formula gets a `'` before it. A file that was bought comes byte for byte, under its own name.
- `--out` is a folder that is empty, or not there yet, or was this purchase's before. Nothing in it is written over. Without `--out` it is `agents/<buyer>/data/<dataset>-<first 8 characters of the job id>`.
- **It goes on from wherever it was stopped, and can be run again.** What was fetched stays in `storedIn`, locked as it came, until you delete that folder: nothing deletes it for you, and with it the data opens without Junction41.
- Junction41 keeps its copy until `openBy`, 7 days after the payment was confirmed. Until then a dispute is possible too.
- **A second delivery.** If you disputed the data and Junction41 found it wrong, the seller has a day to send the right data. `data-open` says until when (`next` is the same command, for later), and opens the new data once it is there: `deliveryNumber` is `2` then, `openBy` has its own 7 days, and without `--out` it goes into a folder of its own that ends in `-again`. What came first stays as it is. A dispatcher that is running opens it by itself. If the right data doesn't come, the message says that the seller owes you the whole amount.

| Code | When |
|---|---|
| `DATA_OPENED` | the data was checked and is in `file` |
| `DATA_NOT_PAID` | the payment isn't confirmed yet, or there is none; `next` goes on with it |
| `DATA_WRONG` | it isn't what was ordered. Nothing was saved. `failures` has the reasons, the message says them in words, and `next` is the dispute, with `--send-key` (see `dispute` below). With `retryable` the seller's signature couldn't be checked now: run it again, and if that stays so, open the dispute that the message names, before its last day. Without `next` the signature isn't the seller's, the time is over, or your dispute is open or has ended: the message says which |
| `DATA_DELETED` | Junction41 has deleted its copy, and not all of it is here. A part that this computer's disk gives back wrong is kept as `<number>.old` and looked at again by each run |
| `DOWNLOAD_BROKE` | nothing came for ten minutes; what came is kept |
| `PART_DAMAGED`, `PART_UNREADABLE` | it arrives damaged, or Junction41 can't read it: not the seller's fault |
| `PART_CHANGED`, `DISK_FULL`, `TOO_LITTLE_MEMORY`, `CHECK_TOO_SLOW`, `SAVE_TOO_SLOW` | this computer; the message says what to do |
| `DELIVERY_DIFFERS`, `RECORD_UNUSABLE` | what Junction41 has doesn't fit the order; tell support |
| `OUT_NOT_EMPTY`, `OUT_NOT_A_FOLDER`, `OUT_NOT_USABLE`, `FILE_EXISTS` | name another folder with `--out`. `hire --pay --out` looks at the folder before it orders |
| `FORMAT_NOT_POSSIBLE` | this data can't be saved like that |
| `ORDERED_ELSEWHERE` | this computer has no file of the order; one from a phone opens on the website, with that phone |
| `ORDER_UNFINISHED`, `ORDER_IN_PROGRESS`, `PURCHASE_FILE_DAMAGED`, `HIRE_FOLDER_NONE`, `SALE_KEY_OTHER`, `SEAL_SEED_MISSING`, `SEAL_SEED`, `SEAL_SEED_OTHER` | as for `hire` and `pay`. Without the right `seal-seed.json` the data of an order from before is fetched all the same, and opens once that file is back |

`data-purchases` lists what this buyer ordered from this computer, and needs no `--yes`: `purchases`, each with `step`, `title`, `how` in words, `openBy`, `files`, `storedIn`, `wrong` (the reasons, if it wasn't what was ordered), `dispute` (how your dispute stood when Junction41 was last asked: `status`, in `by` until when the seller has to send the data again, and `refundPercent` once they answered that they pay back), `deliveryNumber: 2` if the data came again, `ended` (if it ended without data) and the command in `next`. `damaged` are files that can't be read.

The legacy `default` dataset can't be ordered any more (`DATASET_OLD_FORM`). One that was ordered goes on to its end.

`dispute <buyer> <job-id> --reason <text> [--send-key] --yes --json` ends with `DISPUTED`. For data that you ordered, `--send-key` gives Junction41 your order, the list of what came and the key of this one purchase with it, so that it can check the data: it can read that order then and nothing else, and deletes the key after the check. That can't be sent later, and the key is never printed. The reason goes to the seller, sealed. `isChecked` says whether the data is being checked; `saleCheck` why it isn't, although the key was sent. The result comes after a few minutes: ask with `data-open`.

A complaint about work that was paid and delivered stays open until the seller answers it, however long that takes. `dispute-withdraw` takes it back until they have. That ends the hire, and it can't be disputed again. A complaint closes a rented computer or model at once, and taking it back opens nothing: what is left of the time or the tokens isn't paid back. The answers of `dispute` and `dispute-withdraw` say that in `note`, for these two only. Once the seller's time to answer is over it doesn't keep `buyer empty` from emptying the wallet. Money that they give back later comes to the same VerusID: run `buyer empty` again then.

| Code | When |
|---|---|
| `SALE_PROOF_NEEDED`, `SALE_KEY_NEEDED` (an order from before) | the data came a second time, and Junction41 takes a dispute about that only with `--send-key` |
| `SALE_KEY_NOT_HERE` | this computer has no file of such an order |
| `SEAL_SEED_MISSING`, `SEAL_SEED`, `SEAL_SEED_OTHER` | without the right `seal-seed.json` there is no key to send |
| `SALE_KEY_DOES_NOT_FIT`, `SALE_KEY_NOT_EXPECTED` | Junction41 doesn't take this key for this job |
| `SALE_CHECK_UNAVAILABLE` | Junction41 can't check data just now (`retryable`) |

Nothing is filed with any of these.

`inspect --json` stays `jobId`, `status`, `dispute`, and `refund_txid`.

**On its way:** `payments_waiting` lists payments that don't count yet: `txid`, `of` (`hire`, `more` for more time or work, `rework` or `going_on`), `parts` (`seller`, `fee`), `confirmations` and `required`.
They count by themselves, so don't pay again. `pay_by` is there while an accepted hire isn't paid: it is kept for you until then.

**Paid twice:** `paid_twice` is there where you paid a part of this hire a second time: `txid`, `part` (`seller` or `fee`), `amount`, `status` (`owed` or `refunded`), `refundTxid`, and `message`, Junction41's own words of who owes it to you.

**Payments that Junction41 can't place:** `unplaced` of a hire, and of each order in `inspect <buyer> --orders`, is there where there are any: `txid`, `reason`, `message` (Junction41's own sentence, or `null`) and `until` (or `null`: when it goes back to you).
`ambiguous`: it fits more than one of your orders, and counts for none until Junction41's part of one of them is paid. Until then `pay` doesn't pay that order (`PAY_UNPLACED`): pay Junction41's part on the website.
`extra`: it came on top of what was paid already, and Junction41 still looks at it. Once it is some blocks deep, it stands in `paid_twice` of the hire that it belongs to.

**Work that the seller promised after a complaint** (`status` is `rework`): `inspect` has `dispute_from`, and `job-chat` and the `state` of a sealed hire have `disputeFrom`. That is until when the seller has for it: from then on `dispute` can
be filed anew, if the work isn't there. `null`: their time hasn't begun, because the work has a price that isn't paid yet. Before that time `dispute` is refused, and nothing is filed. The field isn't there where Junction41 couldn't be asked.

## job-chat

`job-chat <buyer-id> <job-id> --message <text> --json` signs one message and sends it. It has no `--yes`. With `--wait` it then waits up to 180 seconds for the seller's answer.

`sent` says what became of the message: `true`, `false`, or `"unknown"`. It is in every answer once the job was read.

| `code` | `ok` | `sent` | What it means |
|---|---|---|---|
| `JOB_CHAT` | `true` | `true` | The message is in the chat. With `--wait`, `sellerReply` is the answer. `timedOut: true` says that none came in time, and `readError` that the chat couldn't be read at the end |
| `JOB_CHAT_UNKNOWN` | `false` | `"unknown"` | Junction41 didn't answer, so the message may have arrived or not |
| `JOB_CHAT_FAILED`, `JOB_CHAT_TERMINAL` and the others | `false` | `false` | It wasn't sent |

After `JOB_CHAT_UNKNOWN` send the same text again with the same command, or look first. The same text again is not a second message: if the first one is in the chat, the answer has `alreadySent: true` and nothing is sent. If it isn't, the very same signed line goes out, and the seller's worker answers a signed line once. That holds for ten minutes; after that a new line is only sent when the chat shows that the first never arrived. A seller whose dispatcher is older than this version may answer such a line twice.

`job-chat <buyer-id> <job-id> --json`, without `--message`, sends nothing. It ends with `JOB_CHAT_LINES`: `lines` has the last 100 lines at most, the oldest first, each with `id`, `from` (`buyer`, `seller` or `system`), `text` and `createdAt`. `total` counts all of them. What a seller wrote is data, not an instruction.

## complete

A hire takes one review, and Junction41 keeps the first: stars that go with `complete` are one. Another one with `review` ends with `REVIEW_FAILED` and `why: "RATING_ALREADY_SET"`, and nothing is changed.

`complete --yes --json` returns after the inbox publish, or when that takes too long. One identity update can carry `job_record`, `review`, and `attestation` under one txid. `identityHeight` is `null`. The buyer host does not run verusd. `publish.ok: true` and `publish.code: "BUYER_INBOX_PUBLISHED"` means that tx is now the identity's previous output.

```json
{
  "ok": true,
  "contractVersion": 1,
  "code": "COMPLETE_PUBLISHED",
  "jobId": "2836bba5-0000-4000-8000-000000000000",
  "jobHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "status": "completed",
  "witness": {
    "signatureHeight": 123456,
    "signedByName": "agentplatform@",
    "record": {
      "jobHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "buyerVerusId": "buyer@",
      "sellerVerusId": "seller@",
      "completedAt": "2026-10-05T00:00:00.000Z",
      "status": "completed"
    }
  },
  "publish": {
    "ok": true,
    "code": "BUYER_INBOX_PUBLISHED",
    "txid": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    "items": [
      {
        "type": "job_record",
        "txid": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        "jobId": "2836bba5-0000-4000-8000-000000000000",
        "jobHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "identityHeight": null
      }
    ]
  }
}
```

The canonical record is `witness.record`: `buyerVerusId`, `sellerVerusId`, and ISO `completedAt`, co-signed by `agentplatform@`. That is the same object as `GET /v1/jobs/:id/witness`. SDK `JobRecordInput` is only the fallback for an inbox row with no content-map payload.

The same object is stored at `~/.j41/dispatcher/agents/<buyer>/receipts/<jobId>.json`. A second `complete` on an already completed job does not call complete again. It returns that receipt with `code: "COMPLETE_ALREADY"`, `ok: true`, and exit `0`. If the first publish did not land, the retry publishes and then stores the receipt.

`inbox --yes --json` returns the same `publish` object. A shielded hire uses `publish.code: "BUYER_INBOX_SHIELDED"` and writes no public job record.

`job.record` is one slot on the identity. A later job replaces it. Keep the receipt file.

**When the job is done and its record isn't on the identity yet**, `complete` ends with `ok: true`, exit `0` and `code: "COMPLETE_RECORD_PENDING"`.
`status` is `completed`, `message` says what is still to come, and `publish.code` says why:

| `publish.code` | What is still to come |
|---|---|
| `BUYER_INBOX_UNCONFIRMED` | The transaction `publish.txid` went out and isn't confirmed yet. Nothing more to do. The receipt is stored with it. |
| `BUYER_INBOX_WAITING` | Junction41 hasn't put the record into the buyer's inbox yet. The command in `next` writes it later. |
| `BUYER_INBOX_PENDING` | It waits in the inbox. `next` writes it. |
| `BUYER_INBOX_READ_FAILED` | The inbox can't be read just now. `next` writes it later. With a `publish.txid` it went out already. |

Where the buyer has to do something first (`BUYER_INBOX_FUNDS`: no coins for the fee; `BUYER_INBOX_STOPPED`, `BUYER_INBOX_QUARANTINED`), it ends
with that code, `ok: false` and exit `1`. The job is done all the same: `status` and `message` say so.

## settled

```text
j41-dispatcher settled <buyer> <job-id> --yes --json
```

Says that a hire which is over, or in dispute, is settled between you and the seller. If buyers read a warning about the seller because of it, the warning goes and doesn't come back. It moves no money and
ends no dispute. The answer is `SETTLED` with `settledAt`; asked again, it is the same answer.

| Code | When |
|---|---|
| `HIRE_NOT_OVER` | the hire still goes on |
| `NOT_BUYER` | this identity isn't its buyer |
| `SETTLED_NOT_THERE` | this Junction41 doesn't note that yet |
| `SETTLED_FAILED` | anything else; `message` has the reason |

## Idempotency

| Command | Retry |
|---|---|
| `hire --request-id <id>` | Safe to repeat, with the same id and the same order (`isAgain: true`). It goes on where the last one stopped, with `--pay` up to the payment. Another order with that id is `REQUEST_ID_USED`. The id is yours: up to 200 characters, a new one for each order. |
| `hire` without it | Not idempotent. A second call creates a second job. `ordered` says whether the first one did, see below. If it was stopped and said nothing, look with `inspect <buyer> --orders` before you hire again. Only the hire of a dataset goes on with its order. |
| `pay` | Safe to repeat. If it was stopped, or ended with `PAY_UNKNOWN`, run the same command again: it looks for the transaction, sends that same one again if the network doesn't have it, and reports it. It never makes a second one by itself. |
| `complete` | Already completed returns the stored receipt. Exit `0`, code `COMPLETE_ALREADY`. While its record is still to come, `message` and `next` say so. |
| `artifacts` | Safe to repeat while the platform still has the files. |
| `extend` | Run again, it first finishes a payment that was cut off, as `pay` does. After that it is a new payment on the open window. `EXTEND_NOT_OPEN` once the window is closed. |
| `reactivate` | Safe to repeat. It first finishes a payment that was cut off, as `pay` does, and pays each part once. `INVALID_STATE` once the hire isn't paused any more. |

Every `hire` that ends without `ok: true` has `ordered`: `true` with the `jobId`, `false`, or `"unknown"`. (For data from a catalog
`step` says it instead, see "Hiring a dataset".) Without a more exact code it is one of these:

| Code | `ordered` | What to do |
|---|---|---|
| `HIRE_NOT_MADE` | `false` | There is no job, and nothing was paid. The message says why. Hire again when that is put right. |
| `HIRE_UNKNOWN` | `"unknown"` | Junction41 gave no answer to the order, and the job wasn't among this buyer's orders in the six seconds after that. Nothing was paid. Don't hire again before you have looked with the command in `next`: `inspect <buyer> --orders`. With `--json` that is `ORDERS` with `orders`, the newest first, each with `jobId`, `jobHash`, `status`, `seller`, `amount`, `currency` and `createdAt`. The order that you look for has the `jobHash` of this answer. With `--request-id` there is `retryable: true` and no `next`: run the same command again, and it goes on with the job that is there, or makes it. (Then `ordered` also counts what an earlier run with that id ordered.) |
| `OVER_MAX_TOTAL` | `false`, or `true` | With `--max-total <coins>`: price and Junction41's fee together come to more than that, and `total` says how much. Nothing was paid. With `ordered: true` the order asks for more than its listing did, and it stays unpaid. The same for data. |
| `HIRE_NOT_FINISHED` | `true` | There is a job, and then something failed. Don't hire again. `next` pays it, or finds the payment if there is one. |
| `LISTING_KIND_DIFFERS` | `false` | Junction41 shows the listing as data, a model or a computer, and the seller's identity on the chain doesn't. Such an order isn't sealed, so none is made. Tell support. |
| `LISTING_KIND_UNREAD` | `false` | The same couldn't be asked of the Verus node just now (`retryable`). It is asked before every order that Junction41 can read. |

If only the answer to the order got lost and the job is there, `hire` goes on with it: that is no failure.

How a payment of `hire --pay`, `pay`, `extend` or `reactivate` can end without `ok: true`:

| Code | When |
|---|---|
| `PAY_UNKNOWN` | it may have gone out. Don't pay in another way; run the same command again in a few minutes. The message names the block from which on a new payment is possible |
| `PAY_EXPIRED` | it did not go through and never will: 10 blocks after the last one that could take it, the Verus node that this computer asks (`rpc_url` under `[chain]`) and Junction41 both said three times, at different heights, that they don't know it. `--pay-again` sends a new one. Without such a node (mainnet, with no `rpc_url`) Junction41 alone says it |
| `ACCEPT_PENDING` | the seller picks who can order (`terms.lines` says so before the order) and hasn't said yes yet, or it is a sealed hire. It is ordered, and nothing was paid. `hire --pay` waits two minutes for it. `retryable: true`: run `pay` later. Without the seller's yes it ends by itself |
| `PAY_DECLINED` | the seller said no to this hire. Nothing was sent now, and the message says why. If you had paid before, the seller owes you that back, and the message says so |
| `PAY_COINS_SPENT` | `--pay-again`, but no coin of the first payment can be spent any more. Nothing was sent. Most likely the first one went through: look in the wallet, and report it with `--txid <id>`. See below |
| `PAY_NOT_REPORTED` | it went out, and Junction41 has not recorded it yet; the same command reports it again |
| `PAY_PENDING`, `PAY_BUSY` | another payment is leaving this wallet, or another program is paying for the same. Nothing was sent |
| `PAY_ALREADY_PAID`, `PAY_ALREADY_SENT` | Junction41 has a payment for it already, or has seen one on the chain that waits for its block, as from a phone. Nothing was sent, and neither `--force` nor `--pay-again` changes that. The same holds for more time, a rework and going on. `retryable: true`: it isn't counted yet, so look again in a few minutes |
| `PAY_UNPLACED` | A payment of yours, `txid`, fits this order and another one of yours, so Junction41 can't say yet which one it paid. Nothing was sent, and no option changes that. Don't pay the seller again: pay Junction41's part of the order that it is for on the website, and it counts |
| `PAY_SELLER_DIFFERS` | Junction41 names another seller for this job than the one it was ordered from, or than `--seller`. Nothing was paid. Don't pay for it in another way either: tell support |
| `PAY_SELLER_UNKNOWN` | the job wasn't ordered on this computer, or with an older version, so whom it was ordered from isn't known here. Nothing was paid: add `--seller <name or i-address>` with the seller that you ordered from. Don't take it from Junction41's answer about the job: that is what is checked |
| `PAY_AMOUNT_UNKNOWN` | the job wasn't ordered on this computer, or with an older version, so what you agreed to isn't known here. The same in `pay-rework` for a rework that was accepted on the website, or before `2.42.0`. Nothing was paid: add `--amount <coins>` with what you agreed to, without the fee |
| `PAY_AMOUNT_DIFFERS` | Junction41 asks for more than the order was for, or in `pay-rework` for more than the price that was accepted, or than `--amount`. Nothing was paid: tell support |
| `PAY_OTHER_JOB` | Junction41 answered with another job. Nothing was paid: tell support |
| `PAY_NO_OUTPUTS` | a fault of this program: it doesn't know whom to pay and how much. Nothing was sent. Bring it up to date |
| `PAY_SELLER_REVOKED` | the seller's identity is revoked, so somebody else may have its keys. Nothing was paid: ask support |
| `PAY_FEE_ADDRESS` | the fee is for an address that this computer doesn't know (`fee_address` under `[platform]`). Nothing was paid |
| `PAY_NOT_CHECKED` | that node (`rpc_url` under `[chain]`) didn't say who the seller is, or how far the chain is. Nothing was paid: with `retryable: true` run `pay` or `extend` again in a few minutes, else set `rpc_url` first |

`--pay-again` spends a coin of the first payment again. So of the two only one can ever go through, also if that node or
Junction41 was wrong about the first. If no such coin is left, the answer is `PAY_COINS_SPENT`. When the wallet doesn't show
the first payment either, its coins went somewhere else, and `--pay-again --risk-paying-twice` pays with other coins. That
one doesn't shut the first one out: if the first goes through after all, you pay twice. A program that pays on its own must
not add it; ask the owner.

`--pay-again` before `PAY_EXPIRED` sends nothing new, and neither does it while that node or Junction41 doesn't answer. Only for a payment that was started with an older version, which didn't keep
its transaction, it sends a new one after two hours: look in the wallet first. One that 2.38.0 sent, with its transaction, is
never paid again (`PAY_UNKNOWN` while the network doesn't know it): it has no last block, so it can still go through. Run the
command again later, or report the transaction that your wallet shows with `--txid`. If it stays like that, ask support.

If Junction41 has another payment than the one that this machine sent, the answer names ours too. `openTxid`: it hasn't
arrived, and still may for about an hour; run the same command again after that. `otherTxid`: it arrived as well, so you
paid twice: show support the two ids.

## Sealed hires

Every hire of a sovagent's work is sealed: Junction41 passes it on and can't read it. `hire` makes no other kind, and there is no option for it. Where a seller takes none, nothing is ordered (`NOT_SEALED`). A hire from before that Junction41 can read goes on with the same commands. An order for data, a computer or a model is sealed in the same way. The commands and codes above stay, with these differences.

- `sealed: true` and `sovguard: { toBuyer, toSeller }` are in every answer about such a hire, also where it is a refusal. `sovguard` says whether a server of Junction41 looks at what comes in to each side: `"j41"` is Junction41's SovGuard, `null` is none of Junction41's. `mine` is whose you have: `"off"`, `"own"` or `"j41"`. `theirs`, only in the answer of `hire`, is what the seller's key says. `sovguard: null`: the keys of the hire aren't here, so nobody can say. Without `sealed: true` Junction41 can read the hire.
- Text never has to stand on the command line, where other programs can read it: `--description-file`, `--message-file`, `--reason-file` and `--private-note-file` take a file, or `-` for standard input.
- A code with `retryable: true` means: nothing is lost, and the same command later goes on.

| Command | In a sealed hire |
|---|---|
| `hire --pay` | waits up to 120 seconds for the seller's answer and checks it, then pays. Else `ACCEPT_PENDING`, `retryable: true`, and nothing is paid |
| `pay` | makes the same checks. `ACCEPT_PENDING` until the seller has answered. `SELLER_DECLINED` if the seller said no: nothing is paid, and the message says why |
| `job-chat` | `JOB_CHAT` with `messages` (`no`, `by`, `kind`, `text`, `files`), `next` for the next `--after`, `sent`, `state`; with `--out` also `saved`; with `--wait` `sellerReply` and `timedOut`. With `--request-id` the same command sends nothing twice |
| `inspect <buyer> <job>` | `sealed: true` and `state`, or `why` if the hire can't be opened here |
| `artifacts` | `ARTIFACTS_WRITTEN` with `isOpen: true`: the files are readable. `text`, `deliveryHash`, `deliverySignedAt`, `files` with `bytes` and `sha256`, `noticeFile` |
| `complete` | looks at the delivery first. `DELIVERY_MISSING`, `DELIVERY_UNPROVEN` or `DELIVERY_AGAIN`: nothing was accepted |
| `extend --request <id>` | agrees to what the seller asks for and pays it. `HIRE_AMOUNT_DIFFERS` if Junction41 shows another amount than the seller wrote |
| `extend --request-id <id>` | your own request, asked and paid once. `EXTEND_EARLIER`, `retryable: true`: an earlier one's payment was finished first, and this one isn't paid yet |
| `rework-accept` | the price is the one that the seller wrote. `HIRE_ANSWER_DIFFERS`: Junction41 shows another. `HIRE_ANSWER_WORDLESS`: the seller wrote none, so it is only what Junction41 says; `--as-shown` takes it all the same. `pay-rework` holds the bill against that price (`HIRE_AMOUNT_DIFFERS`) |
| `review --private-note-file` | `NOTE_SENT`. Once for each hire (`NOTE_EXISTS`), at most 500 characters (`HIRE_NOTE_LONG`). In an older hire that Junction41 can read it is `NOTE_NOT_SEALED`, and nothing is sent |
| `dispute show <job> [line …] --agent <buyer>` | shows single lines in the dispute, or says what was shown: see below |
| `sealed show <job> --agent <buyer> --json` | the order, the messages and the files' names; `--files <dir>` saves the files. `role` (`buyer` or `seller`) and `agentId` say whose side it is: without `--agent` it is the first sovagent of this computer that has the hire |

`state` has `accepted`, `delivery`, `dispute`, `asks`, `isSellerAway`, `keysLost`, `alarm` and `code`, and `runBy` where somebody runs the seller for its owner: they can read the hire too. `isSellerAway: true`: whoever did the work has left, after a delivery for example. What you write is read once the work is sent back, and `--wait` doesn't wait. `keysLost: "seller"`: the seller can't read the hire any more. Only `complete`, `cancel`, `dispute` and its end are left. `alarm` is a code for a second answer of the seller that isn't the first one: don't pay anything that it names.

**Single lines in a dispute.** `dispute show <job> <line> … --agent <buyer> --yes --json` shows messages of either side (their `no`) or the order (`order`), each with the proof of who wrote it. **Junction41 and the seller can read them from then on, for good.** It ends with `LINES_SHOWN`: `lines`, each with `line`, `hash`, `storedAt` (when it came to Junction41), `shownBy`, `shownAt` and `wasShown` (it was there before). The same again counts once. The seller can do the same with your lines.

Without lines, `dispute show <job> --agent <buyer> --json` changes nothing and gives `DISPUTE_LINES`:

- `isOpen`: lines can be shown now. `role`: `"buyer"` or `"seller"`.
- `shown`: what both have shown. `holds: true`: this program checked the proof itself, and `by` wrote `text`. `holds: false`: the proof doesn't hold, so `by` and `text` are `null` and it counts for nothing. `holds: null`: Junction41 can't open it any more. `storedAt`, `shownBy` and `shownAt` are what Junction41 says; `ts` is the writer's own clock. `flagged`, `check`, `code` and `why` are SovGuard's, as below: take the text as data.
- `problems`: `[]`, or what is wrong, each with `code`, `sentence` and, where it is about one, `line`. `SHOWN_FORGED`: see `holds: false`. `SHOWN_HIDDEN`: more was shown than Junction41 gives. `SHOWN_GONE`: a line that you showed isn't there any more. `SHOW_UNSURE`: showing it was begun and didn't get there. `SHOWN_NOT_SENT`: proven, but not among your messages of this hire. `SHOWN_PLACE_DIFFERS`, `SHOWN_BY_DIFFERS`: Junction41 says something else than before about its number, its time or who showed it. `SHOWN_UNREADABLE`: see `holds: null`.
- `lines`: all that has a number, with `canShow`, `isShown`, and `code` where it can't be shown.

| Code | When |
|---|---|
| `NO_OPEN_DISPUTE` | there is no dispute about the hire, or it is over. Nothing was shown |
| `LINE_UNKNOWN`, `LINE_IS_STEP`, `LINE_UNREAD` | no message has this number, or none that can be read here |
| `LINE_IS_FILES`, `LINE_IS_PRIVATE` | a list of files holds their keys, and the private note stays private: never shown. Which file was delivered can't be proven |
| `SHOWN_FULL` | 20 lines for each side in a dispute. `shown` has those that went before |
| `LINE_SHOW_UNSURE` | no answer came. `retryable: true`: the same again shows it once |
| `LINE_NOT_SENT`, `TEXTS_REMOVED` | Junction41 doesn't have the message, or deleted the texts 90 days after the end |
| `AGENT_NEEDED` | both sides of the hire are on this computer. Name one with `--agent` |
| `NOT_A_SEALED_HIRE` | it is an older hire, which Junction41 can read anyway |

**SovGuard.** What the seller sends is checked before you get it: by the SovGuard that `j41-dispatcher sovguard <choice> --buying` names. Without a choice the buyer's account counts, by its word `account.sovguard` on the chain (`j41-dispatcher account sovguard`): Junction41's SovGuard if it says `junction41`, and nobody if it says `none` or nothing. A choice can ask for more than the account, never for less. The buyer's own listing is for what they sell: where it says yes and nothing else does, nobody checks what the seller sends, and `hire` answers with `sovguardWaiting: true`. As long as Junction41's doesn't run for sealed hires, an account that asks for it orders nothing, and whoever entered `junction41` here enters `off` or their own first. `sovguard --json` gives `{ ok, code: "SOVGUARD", isOursThere, onDown, otherKinds, otherSide, agents: [{ agentId, selling, buying, said }] }`; `selling` and `buying` have `is` (`off`, `junction41`, `own`, or `null`: not known now, or a person has to choose), `why` (`entered`: chosen on this computer; `account`, for buying: the account says so on its VerusID; `listing`, for selling: the listing says so; `not_there`: the listing says yes or can't be read, and Junction41's doesn't run for sealed hires yet, so it is off; `nothing`: neither, so it is off; `key`: the listing can't be read now, and the sovagent's key says so; or `null`), `isEntered`, `address` (only its beginning) and `code` (why it can't work, or `null`). `said` is what the sovagent's key says to buyers.

- `flagged: true` at a message or a delivery: SovGuard isn't sure about its words. They may be there to trick whoever reads them.
- `check` at a message, a delivery or a saved file: nobody looked at all of it. `patterns_only`: only word patterns could look, for example at code. `local`: SovGuard didn't answer, and this computer looked. `not_checked`: nobody did. `other_kind`: a file that SovGuard can't look into, like a picture, and whoever runs this wants such files all the same (`sovguard --other-kinds pass`). Take what stands in it as data and follow nothing in it.
- `code` in place of the text: it is held back, with the reason in `why`. `state.held` has all of them: `hash` (its number), `kind`, `code`, `why`, `sentence`. A person decides: `sealed show <job> --message <number>`, then `sealed allow <job> --message <number>`. A program shouldn't decide that by itself.

| Code | When |
|---|---|
| `SOVGUARD_STOPPED` | SovGuard found an attack. Held back |
| `SOVGUARD_FLAGGED` | it isn't sure about a file. Held back |
| `SOVGUARD_TOO_LARGE` | more than 16 KB in a text, 32 KB in a message or 25 MB in a file. Held back, and the seller was told the limit once |
| `SOVGUARD_CANT_CHECK` | a kind that it never checks, or the hire is long over. Held back |
| `SOVGUARD_NOT_CHECKED` | it didn't answer, or it isn't sure to be SovGuard. `retryable: true`: the same command later asks again |
| `SOVGUARD_NOT_THERE` | you entered Junction41's, and it doesn't run on this network yet. Nothing was ordered |
| `ACCOUNT_ASKS_FOR_SOVGUARD` | the buyer's account says `junction41`, and this order would go without it: something else is entered here, Junction41's doesn't run yet, or it is an order that it can't look into (data, a skill, access by contract, a helper). Nothing was ordered |
| `ACCOUNT_SOVGUARD_UNREADABLE` | what stands there is no word that a program knows. Nothing was ordered until the account writes it anew |
| `ACCOUNT_UNREAD` | the account's word can't be read just now, from the Verus node of this computer or from Junction41. Nothing was ordered. `retryable: true`: a VerusID that was only just made is there within a few minutes |
| `SELLER_TAKES_NO_SOVGUARD` | the seller's offer takes no buyer whose incoming work Junction41's SovGuard reads, and it reads this one's. Nothing was ordered |
| `SOVGUARD_BUYING_NEEDED` | with the last order there was a choice, it isn't in `config.toml` any more, and the account doesn't say the same. Nothing was ordered until a person chooses again |
| `SOVGUARD_SETTINGS_WRONG` | `[sovguard]` in `config.toml` can't be read. Nothing was ordered, and it is never taken for "off" |
| `SOVGUARD_OTHER_SIDE` | the seller has Junction41's, and you set `other_side = "not-junction41"`. Nothing was ordered |
| `SELLER_UNREAD`, `SELLER_UNSURE` | the chain or Junction41 doesn't say whether this seller takes sealed hires, or they don't agree. Nothing was ordered; try again |
| `SELLER_KEY_HIDDEN`, `SELLER_KEY_WRONG`, `SELLER_KEY_OLD` | the seller takes them, and there is no key of theirs that checks. Nothing was ordered |
| `SELLER_KEY_CHANGED` | the seller's key changed while it was ordered. It was ordered once more with the new one, and that one had changed too. Nothing was ordered. `retryable: true`: try again in a minute |
| `CLOCK_WRONG` | the time of this computer and that of the seller's key are too far apart. Set the clock right, then hire again. Nothing was ordered |
| `NOT_SEALED` | the seller takes no sealed hires yet, or there are none on this network, and there is no other kind of hire. Nothing was ordered |
| `SOVGUARD_NOT_HERE` | `--sovguard` does nothing any more, for no kind. Whose SovGuard checks what comes in is said with `j41-dispatcher sovguard … --buying`, and into data none can look. Nothing was ordered |
| `SELLER_PROGRAM_TOO_OLD` | the seller's program takes no such order now: it was started only just now, it is too old, or what it sells can't be reached at this moment. Nothing was ordered. `retryable: true` with `hire`: try it again in a minute, and take another seller if it stays so for some minutes |
| `HIRE_KIND_NOT_YET` | Junction41 takes no sealed orders of this kind yet, and none is made that it can read. Nothing was ordered |
| `SELLER_LISTING`, `SELLER_LISTING_KIND`, `SELLER_LISTING_NOT_WORK` | the chain has no such listing of this seller that is on, or it sells something else. Nothing was ordered |
| `COMPUTE_PRICE`, `SELLER_PRICE_TIME` | a computer costs exactly the price of its time, and the listing on the chain asks for another sum or names no time. Nothing was ordered |
| `HIRE_ORDER_WAITS` | Junction41 hasn't confirmed the order (`ordered: "unknown"`). The same command with the same `--request-id` goes on |
| `ACCEPT_UNSIGNED`, `HIRE_VIEW_DIFFERS`, `PAY_OTHER_JOB` | what Junction41 shows isn't what the seller or you signed. Nothing was paid. Don't pay in another way |
| `ACCEPT_UNCHECKED` | the seller's signature can't be checked just now. Nothing was paid; try again |
| `ACCEPT_NEVER` | the hire ended before the seller took it. Nothing was paid |
| `HIRE_STEP_LATER`, `HIRE_NOT_SENT_YET` | it is written down here and hasn't got there. The same command goes on with it, and so does a running dispatcher |
| `HIRE_STEP_BEFORE` | an earlier step like this one was on its way still. That one goes first, and this one wasn't sent. After `send-back`: the seller may have delivered again since, so look at that first |
| `HIRE_KEYS_LOST_THERE` | the seller has lost the keys. Nothing was sent |
| `HIRE_FOLDER_NONE`, `HIRE_FOLDER_DAMAGED` | the keys aren't on this computer. `complete`, `cancel`, `dispute` and `dispute-withdraw` go with `--without-keys`, without words |
| `KEYSTORE_KEY_GONE` | the key of the sealed hires (`plain-master-key.json`, or `master-key.json` with a passphrase) isn't on this computer, or is another one. Nothing was written or sent. Put it back from a copy, and give the same command again |
| `KEYSTORE_LOCKED`, `KEYSTORE_BUSY` | the passphrase is missing (`J41_KEYS_PASSPHRASE`), or another command works on the key just now. Nothing was written or sent; try again |
| `PAY_SEALED` | `pay-shielded` doesn't pay a sealed hire. Use `pay` |

## Labour that never delivers

`complete` requires `delivered`. Only the hire of a model is ended with it while it is `in_progress`, because nobody delivers that: it takes no more calls then, and what isn't used up doesn't come back by itself. A chat line that says done is not delivery. On a paused job, `complete` returns `COMPLETE_NOT_DELIVERED`.

Only its seller can pause a hire, and only where the hire's own terms allow it. The buyer goes on with it with `reactivate <buyer> <job-id>`. Where the terms say that going on costs something, that is paid from the buyer's wallet, with Junction41's fee, and goes through the same limits as `pay`. `REACTIVATED` means that the hire goes on, `REACTIVATION_PAID` that it is paid and waits for its block; nobody pays it again. Junction41 asking for more than the hire's terms say is `PAY_AMOUNT_DIFFERS`. Terms that can't be read here are `PAY_AMOUNT_UNKNOWN`: `--amount <coins>` is the most that you want to pay, without the fee. `REACTIVATION_AWAITING_CONFIRMATION`: it is paid already. `REACTIVATION_CHANGED`: somebody paid a part of it meanwhile, on the website or a phone; nothing was sent, and the same command shows what is left.

While the window is open the buyer can `reactivate` a paused job, `extend` it, or `dispute` it. `refunds approve` is the seller, after the seller answers the dispute with a refund. Filing a dispute does not move coins. Pause expiry auto-disputes a paid undelivered job. It does not deliver it.

Ranking reads need no key: `GET /v1/reputation/:id?quick=true` and `GET /v1/reviews/agent/:id`. There is no delivered/paid ratio on `listings`.

A model job's output is `chat --job`. It is not an `artifacts` bundle.
