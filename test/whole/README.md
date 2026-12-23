# The whole run

Junction41, Postgres, a seller's and a buyer's dispatcher, as the processes that they are, against one stand-in Verus node
(`node.js`). `rig.js` starts them, `scene.js` has the steps of a sale, `preload.js` is loaded into each process.

```bash
export PATH=/home/bigbox/.local/node/bin:$PATH
sh test/whole/build.sh                 # once for each state of Junction41: a built copy in /dev/shm/j41-rig/j41
node --test test/whole/sale.test.js    # one run; name the files, never `node --test` alone
node test/whole/large.js               # the largest orders: seconds and memory of each process
node test/whole/serve.js --website /home/bigbox/code/wt-dash-sales   # the rig for a browser, with the website; Ctrl+C ends it all
node test/whole/serve.js --website /home/bigbox/code/wt-dash-sales --built --more   # the same with the website as it is built and served, and with more to buy
```

| File | What runs |
|---|---|
| `sale.test.js` | From the price to the opened data: rows with a root and without, the whole, a file |
| `stops.test.js` | The seller stops after sealing; Junction41 stops for 3 hours, is killed, and stays away for 30; the buyer's dispatcher is killed while it opens data |
| `late.test.js` | Never paid, paid within the extra day, and paid too late: the refund, once |
| `dispute.test.js` | Wrong data: the buyer refuses it, Junction41 checks it with the key, a second delivery, a refund. A damaged copy at the seller |
| `ordinary.test.js` | An ordinary hire with 2.38.0 and with this dispatcher as the seller, contracts on and off |
| `extended.test.js` | A hire that was extended and paid starts again after its dispatcher was killed, also one that the version before took |

`ordinary.test.js` needs 2.38.0 with its `node_modules` in `/dev/shm/j41-rig/dispatcher-2.38.0` (or `J41_RIG_OLD`), and is
skipped without it: `git archive fe0ad3d | tar -x -C <folder>`, and the packages of a checkout of that commit beside it.
`opener.js` kills a buyer's dispatcher while it opens data in the background. `cheat.js` makes a seller's dispatcher send other data than was sold: `seller.cheat('wrong')`, until `seller.cheat(null)`.

`extended.test.js` takes the version before from `/dev/shm/j41-rig/dispatcher-before` (or `J41_RIG_BEFORE`), in the same way.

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
