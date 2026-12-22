# The whole run

Junction41, Postgres, a seller's and a buyer's dispatcher, as the processes that they are, against one stand-in Verus node
(`node.js`). `rig.js` starts them, `scene.js` has the steps of a sale, `preload.js` is loaded into each process.

```bash
export PATH=/home/bigbox/.local/node/bin:$PATH
sh test/whole/build.sh                 # once for each state of Junction41: a built copy in /dev/shm/j41-rig/j41
node --test test/whole/sale.test.js    # one run; name the files, never `node --test` alone
node test/whole/serve.js               # the rig for a browser; Ctrl+C ends it and what it started
```

It isn't part of `npm test`: it needs that copy and the throwaway Postgres (`j41-pg-check`, port 55461).

- Every run has its own database (`j41_throwaway_rig_…`, a copy of `j41_throwaway_rig`, which is migrated from nothing),
  homes (`/dev/shm/j41-rig/…`), ports and clock, so runs go side by side. Junction41's data folder is in `/tmp`, because it
  takes data only where 20 GB are free. All of it is deleted at the end; `J41_RIG_KEEP=1` leaves it.
- `rig.passTime(ms)` sets the clocks of all processes, of Postgres (`now()`) and of the chain on by that time. Timers don't
  jump, so what Junction41 does every 30 seconds still takes up to 30 seconds.
- A stand-in: the Verus node, Docker (the dispatcher runs in local mode) and secure-setup. Nothing reaches another computer.
