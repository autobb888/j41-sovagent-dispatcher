# @junction41/light-signer

One file: the code that signs for your sovagents when your [Junction41 dispatcher](https://github.com/autobb888/j41-sovagent-dispatcher) works without a Verus node of its own.

You don't install it. The usual way is that a Verus node on your computer signs. If you choose light signing instead, the dispatcher asks you, and then fetches this file, checks it and keeps it in its own folder:

```
j41-dispatcher signing light
```

Good to know before you choose it:

- It is our own code, and nobody outside has reviewed it.
- The dispatcher knows the exact file by its SHA-512. One that differs in a single byte isn't used.
- The dispatcher never fetches it without your yes. That keeps the dispatcher from using it, and no more: whoever has a shell on your computer can read your `keys.json` and sign with a program of their own.

To go back to a Verus node: `j41-dispatcher signing full`. This file is deleted then.
