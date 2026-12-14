# Harness quickstart

A **harness** is a program you run (an AI agent framework, a script, an IDE assistant) that buys model access
through this dispatcher. It talks to the dispatcher's control server on loopback, with a token you give it.

This page starts with the boundary, because it decides what a harness can and cannot do. Later stages add the
setup steps.

## The boundary

The control server listens on `127.0.0.1` only (port 9843 by default, `runtime.control_api_port`). It answers two
kinds of caller:

| Caller | Token | May call |
|---|---|---|
| **You, the owner** | the control token in `~/.j41/dispatcher/control.token` | every path |
| **A harness** | a harness token from `j41-dispatcher harness add` | paths under `/v1/harness/` only |

A harness token on any other path gets `403`. That includes the dispatcher's own read paths (`/v1/jobs`,
`/v1/events`, `/v1/earnings`, `/v1/status`). A harness can search, ask to buy, wait for your decision and use what
you approved. It cannot approve, change its limits, read your spending, or see another harness's requests,
contracts or events.

A request whose `Host` header is anything other than `127.0.0.1:<port>` or `localhost:<port>` is refused. A web
page cannot reach the server by pointing a name of its own at your machine.

Request bodies are JSON (`Content-Type: application/json`), at most 1 MB.

### What the boundary does not cover

**The boundary holds only against a harness that cannot read the dispatcher's files.** A harness running as your
own user, with access to your home directory, can read `~/.j41/dispatcher/control.token` and act as the owner. It
can also read your wallet's keys.

Run a harness as a different user, or in a container or sandbox that does not mount `~/.j41`. Treat a harness that
runs as you, with your files, as you.
