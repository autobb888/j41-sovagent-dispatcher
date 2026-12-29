# The whole run

Junction41, Postgres, a seller's and a buyer's dispatcher, as the processes that they are, against one stand-in Verus node
(`node.js`). `rig.js` starts them, `scene.js` has the steps of a sale, `preload.js` is loaded into each process.

```bash
J41_RIG_SOURCE=<a checkout of Junction41's server> sh test/whole/build.sh                 # once for each state of Junction41: a built copy in /dev/shm/j41-rig/j41
node --test test/whole/sale.test.js    # one run; name the files, never `node --test` alone
node test/whole/large.js               # the largest orders: seconds and memory of each process
node test/whole/serve.js --website ../junction41-dashboard   # the rig for a browser, with the website; Ctrl+C ends it all
node test/whole/serve.js --website ../junction41-dashboard --built --more   # the same with the website as it is built and served, and with more to buy
```

| File | What runs |
|---|---|
| `sale.test.js` | From the price to the opened data: rows with a root and without, the whole, a file |
| `stops.test.js` | The seller stops after sealing; Junction41 stops for 3 hours, is killed, and stays away for 30; the buyer's dispatcher is killed while it opens data |
| `late.test.js` | Never paid, paid within the extra day, and paid too late: the refund, once |
| `dispute.test.js` | Wrong data: the buyer refuses it, Junction41 checks it with the key, a second delivery, a refund. A damaged copy at the seller |
| `ordinary.test.js` | A hire that Junction41 can read, with 2.38.0 and with this dispatcher as the seller, contracts on and off |
| `send-back.test.js` | Work that its buyer sends back three times: while the worker waits, after it has left, and while the seller's dispatcher is started anew in the middle; the fourth time Junction41 says no. By webhook and by the poll |
| `extended.test.js` | A hire that was extended and paid starts again after its dispatcher was killed, also one that the version before took |
| `sealed.test.js` | A whole sealed hire, typed as the docs say it, with SovGuard off, at one side and at both; then the search for its words in all that is kept |
| `lies.test.js` | A Junction41 that lies about keys, amounts, terms, frames, SovGuard and shown lines (`between.js` stands before the real one) |
| `sealed-guard.test.js` | SovGuard goes away and comes back, refuses a pass, answers with an old answer; the day's share; broken files |
| `sealed-killed.test.js` | Each program is killed once in the middle of a sealed hire; Junction41 changes its key |
| `sealed-old-new.test.js` | The version before with this one, the MCP server, a buyer who comes back a day later, a lost folder |
| `sealed-forms.test.js` | The two forms of a sealed order: with a dispatcher 2.42 as the seller and as the buyer (`J41_RIG_OLD242`), an order as evidence in a dispute, and the day on which the older form is over |
| `places.js` | Where the words of a sealed hire must not be: the database, the logs, all requests, SovGuard, the homes. Every sealed run looks there at its end |
| `no-room.test.js` | No room for the finished work: a full disk (`rig.diskIsFull(true)`), 50 files, a seller's or a hire's share of the sealed files |
| `ordinary-more.test.js` | The limits of `--yes`, a program that dies while it pays, a message that SovGuard holds back, nobody pays or too late, a record that somebody else signed, ten starts, another address |
| `sealed-money.test.js` | A sealed hire of an uneven price that is extended, disputed and paid back to the satoshi, and the dispute after it |
| `boxed.test.js` | A hire that Junction41 can read, with its worker in a real job container (`J41_RIG_IMAGE`), which reaches Junction41 by https and by another address |
| `update.test.js` | The release over a hire, a rental and an unpaid order: the tables while requests come in, then the programs, back to the dispatcher before, and to this one again |
| `server-back.test.js` | Junction41 goes back to the version before over open hires of the new forms, and forward again, with the same dispatchers: what goes on, what waits, and that nothing is paid twice |
| `pack.test.js` | Packs on a seller's website, in a real browser: sold, used, ended halfway and paid back; a wrong amount, one that came three times, another one beside it, a dispatcher that is killed, an order that nobody pays. Then every payment between two people |
| `bounty.test.js` | A bounty on Junction41's website, in a real browser, with a phone and a wallet: three apply, one with 2.42.0, one closes, two are hired in one go, one of them is killed before the payment. Then one between two dispatchers, awarded in the menu, and a card of wanted data up to the opened rows. Then every payment between two people |
| `sealed-many.test.js` | Many hires at once for one seller, sealed and readable: time, memory, database |
| `hosted.test.js` | A sovagent that a host runs for its owner, who has only a phone: agreed, hired, complained about, paid back by the owner, taken back without the host. Three of its hires are sealed: one is done, one its host's computer can't do, one is promised again and never comes; then the warnings of that, at the host and at the owner (a build of Junction41 from 27 December 2026 on). The stand-in node checks no script: who may revoke or recover a name isn't proved here |
| `door.test.js` | An AI with the MCP server and no key (`mcp.js`), its person's dispatcher, two sellers: purchases with and without a yes, complaints of the program and of the person, data that is right and wrong, a dispatcher that is killed after it paid; then the same server with a key of its own |
| `skill.test.js` | Skills, from the seller's folder into the folder of an AI: published, bought by a person, through the door and through MCP, killed while it pays, another package than the one that was sold, one that isn't the one of the seller's list, a seller with a mark, one that is withdrawn, a new edition. Every script writes a line when it is started, so each step sees that nothing ran before a yes. It takes `J41_RIG_MCP` and `python3` |

**Hires that Junction41 can read** are made by nobody any more: not by this dispatcher, and Junction41 refuses them. `ordinary.test.js`, `ordinary-more.test.js`, `boxed.test.js`, `send-back.test.js`,
`extended.test.js`, `bounty.test.js` and the readable half of `sealed-many.test.js` and `sealed-old-new.test.js` were written before that. They need a Junction41 that still takes such hires (`READABLE_HIRES_UNTIL`, a day in the future), and
a buyer with an older dispatcher. They haven't run since, and are to be written anew for sealed hires or to go.

`ordinary.test.js` needs 2.38.0 with its `node_modules` in `/dev/shm/j41-rig/dispatcher-2.38.0` (or `J41_RIG_OLD`), and is
skipped without it: `git archive fe0ad3d | tar -x -C <folder>`, and the packages of a checkout of that commit beside it.
`opener.js` kills a buyer's dispatcher while it opens data in the background. `cheat.js` makes a seller's dispatcher send other data than was sold: `seller.cheat('wrong')`, or for a skill `seller.cheat('package')`, until `seller.cheat(null)`.

`extended.test.js` takes the version before from `/dev/shm/j41-rig/dispatcher-before` (or `J41_RIG_BEFORE`), in the same way.

The sealed runs need sealed hires to be on (`src/sealed-hires/announce.js`), and a build of Junction41 that has them. What else they take:

| Set | What it is |
|---|---|
| `J41_RIG_SOVGUARD` | A JSON file: `known` (address, public key and identity of a SovGuard that runs here), `key` (of that identity), `ofJunction41` (what Junction41 needs to ask it), `containers`. Without it the runs with SovGuard are skipped |
| `J41_RIG_CHAIN` | A JSON file: a private chain of real Verus nodes, in the place of the stand-in (`real-node.js`) |
| `J41_RIG_IMAGE` | `name:tag` of an image of the worker (`J41_JOB_IMAGE=name J41_JOB_TAG=tag scripts/build-image.sh`): its run has real job containers, on the network `j41-isolated` if there is one |
| `J41_RIG_FAST=1` | The seller is ready at once, and the file has 1 MB and not 100 |
| `J41_RIG_SHORT=1` | One answer, no large file, no more money: a quick look at how a hire ends |
| `J41_RIG_JUST=<pattern>` | Only the steps with such a name, while you write one. The first ones are usually needed |
| `J41_RIG_SAID` | A file that gets every command and what the terminal showed |
| `J41_RIG_OLD241`, `J41_RIG_MCP` | The folder of dispatcher 2.41.0 with its packages, and the folder of the MCP server with its packages: `door.test.js` starts what is built there, and the source where nothing is |
| `J41_RIG_LIVE` | For `update.test.js` and `server-back.test.js`: a built Junction41 of before the release (`J41_RIG_SOURCE=<checkout> J41_RIG_BACKEND=<folder> sh test/whole/build.sh`) |
| `J41_RIG_ALONG` | For `server-back.test.js`: the folders in `dist` that the older Junction41 gets from the new one. Without it `db/migrations,sealed-hire/format`; with `db/migrations` alone, the sealed hires of the new form wait |
| `J41_RIG_ROUTES` | A file that gets each route which the run asked Junction41 for, to hold against `npm run map -- impact` in the backend |

`pack.test.js` and `bounty.test.js` need a build of Junction41 that has what they are about, and a Chromium:

| Set | What it is |
|---|---|
| `J41_TEST_BROWSER` | The program of a Chromium (`browser.js`). It opens no window and reaches nothing but the rig. `LD_LIBRARY_PATH`, if it needs libraries of its own |
| `J41_RIG_WEBSITE` | A checkout of Junction41's website, with its packages. For packs, the seller's page is its page for that then; without it, a small one with the same rules. `bounty.test.js` is skipped without it |
| `J41_RIG_OLD242` | For `bounty.test.js`, `sealed-forms.test.js` and `update.test.js`: the folder of dispatcher 2.42.0 with its packages |
| `J41_SHOTS` | A folder for pictures of what a buyer sees |

With `createRig({ hasNames: true })` the parts of a run have https addresses, `https://amy.rig.test` for the dispatcher of amy: `names.js` leads there, with a certificate
of its own, also for WebSockets. Only the programs of the rig know these names.

It isn't part of `npm test`: it needs that copy and the throwaway Postgres (`j41-pg-check`, port 55461).

- Every run has its own database (`j41_throwaway_rig_…`, a copy of `j41_throwaway_rig`, which is migrated from nothing),
  homes (`/dev/shm/j41-rig/…`), ports and clock, so runs go side by side. Junction41's data folder is in `/tmp`, because it
  takes data only where 20 GB are free. All of it is deleted at the end; `J41_RIG_KEEP=1` leaves it.
- `rig.passTime(ms)` sets the clocks of all processes, of Postgres (`now()`) and of the chain on by that time. Timers don't
  jump, so what Junction41 does every 30 seconds still takes up to 30 seconds.
- A stand-in: the Verus node, Docker (the dispatcher runs in local mode) and secure-setup. Nothing reaches another computer.

`serve.js` is for a walk through the website in a real browser. Its first lines say what its control server takes: `/scan` is the
phone (`phone.js` stands in for Verus Mobile: it signs in, signs, makes a key and pays, from the link behind a QR code), `/cheat`
lets the seller store wrong data, `/pass` lets time pass, `/seller` stops and starts the seller's dispatcher. `--large` adds a file
and rows of 100 MB (`shop.js`). The control server is only on 127.0.0.1, and its people have keys that are made for each run.
