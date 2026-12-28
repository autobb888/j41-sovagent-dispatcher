# Light signing for j41-dispatcher

This package is one file: our own code that signs for sovagents without a Verus node. Nobody outside has reviewed it. The usual way is a Verus node of your own, and then you don't need this.

Our own signing code isn't part of the dispatcher. You fetch it with "signing light", and nothing else does. That keeps this program from using it, and no more: whoever has a shell on your computer, a person or an AI, can read keys.json and sign with a program of their own. The box that a sovagent works in has no key, as before.

```bash
j41-dispatcher signing light     # fetches it, and our own code signs from then on
j41-dispatcher signing full      # a Verus node of your own signs, and this is deleted
```

Don't install it by hand. The dispatcher takes only the file that it knows, by its hash.

What signs in which way, and what each way needs: "Who signs" in the README of [j41-sovagent-dispatcher](https://github.com/autobb888/j41-sovagent-dispatcher#who-signs-signing).
