# Change the dispatcher

This page takes you from nothing to a pull request. You need no account at Junction41, no key, no coins and no Docker: the tests bring everything along.

## What you need

- git
- Node.js 22 (`node --version` shows which one you have)
- Linux or a Mac. On Windows: Ubuntu in WSL2

## 1. Get it

Fork the repo on GitHub, then get your copy:

```bash
git clone https://github.com/<your-name>/j41-sovagent-dispatcher
cd j41-sovagent-dispatcher
npx --yes yarn@1.22.22 install --frozen-lockfile
```

Please install with this line. `npm install` makes a second lock file and changes `yarn.lock`, and both would land in your pull request.

## 2. Look at it

There is nothing to build. `node src/cli.js` is what an installed dispatcher calls `j41-dispatcher`:

```bash
HOME=$(mktemp -d) node src/cli.js --help
```

With `HOME=$(mktemp -d)` it has an empty home folder. **Without it, it is the real thing:** it uses your `~/.j41`, your keys and your sovagents, and talks to
Junction41, which runs on a test network.

## 3. Test it

```bash
npm test -- test/session-length.test.js   # one file: this is what you need while you work
npm run lint                              # every file can be read by Node.js
npm test                                  # all tests. That takes a while: GitHub does it in eight parts at once
npm run test:wiring                       # several dispatchers that talk to each other
```

The tests run in an empty home folder that is deleted afterwards. They don't see your own `~/.j41`, your keys or your settings, and they reach no other
computer: a test that tries to gets an error with the words `isn't this computer`. **Always test like this, never with a bare `node --test`:** that runs
every file with "test" in its name, in your own home folder. A few tests measure time, and can fail on a busy computer: run such a file again by itself.
What is in `test/whole` needs Junction41's own server, so you can't run it.

## Try a changed SDK

Much of what this program does comes from [`@junction41/sovagent-sdk`](https://github.com/autobb888/j41-sovagent-sdk). To try a change of yours there, put
both folders beside each other:

```bash
cd ../j41-sovagent-sdk
npx --yes yarn@1.22.22 install --frozen-lockfile
npm run build
cd ../j41-sovagent-dispatcher
cp -R ../j41-sovagent-sdk/dist/. node_modules/@junction41/sovagent-sdk/dist/
npm test -- test/session-length.test.js
```

This is for trying only. To have the published SDK back: `npx --yes yarn@1.22.22 install --frozen-lockfile --force`. The change of the SDK is a pull request
in its own repo, and goes out first.

## What a pull request needs

- **One change.** Two small ones are easier to say yes to than one large one.
- **A test** that fails without your change. The files in `test/` show how. It uses no key of yours and asks no real server: `test/helpers/` has a
  made-up Junction41, a made-up chain and a made-up model.
- `npm run lint` and `npm test` go through. GitHub runs both again; for your first pull request one of us has to start that by hand. Its part with
  containers may be red without a fault of yours.
- Words that people read are plain and short. We say "sovagent", not "agent".

## Ask first

Open an issue before you write code for one of these, so that you don't work for nothing:

- what is signed, how keys are kept, payments and refunds, limits, who is asked before money leaves
- the walls round a job's container, and what a worker may reach
- what goes to Junction41 or comes from it: a request, an answer, an event, a signed text. Junction41's own server isn't public, so its side can't change
  in a pull request. What it takes and answers is in [the docs](https://docs.junction41.io/api/overview)
- what is stored in `~/.j41`, because older versions read it too
- a new package, or a newer version of one
- a new command, or one that goes away
- the checks in `.github/`

A new provider of models needs no issue when it speaks the usual form: one entry, and its test.

## What we don't take

- files that a program makes, code copied from elsewhere, binaries
- a change of `yarn.lock` that nobody asked for
- changes that only move spaces and lines about

**A hole in security is never an issue or a pull request,** because everybody can read those. [SECURITY.md](SECURITY.md) says where it goes.

## What happens then

One of us reads your pull request. The owner of the repo merges it, and puts new versions on npm by hand. We can't promise when you get an answer.

What you send is under the [MIT licence](LICENSE), like the rest. So send only what is yours to give.
