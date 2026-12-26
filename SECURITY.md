# Report a hole in security

**Please don't open an issue or a pull request for it.** Everybody can read those. Write to us in private:

https://github.com/autobb888/j41-sovagent-dispatcher/security/advisories/new

You need an account at GitHub. Only you and we can read what you write there. If the hole is in another part of Junction41, or you aren't sure where it
is, write there all the same.

Please say:

1. what somebody could do with it,
2. how to make it happen, step by step,
3. which version you have (`j41-dispatcher --version` shows it).

For this program we want to know, for example, when

- a key gets out of its place: to a worker, a model, a buyer, a log or a file where it doesn't belong,
- coins leave without a yes of the owner, twice, or to another address,
- the words of a buyer, a file or a model make the dispatcher or its host do something,
- a worker gets out of its container, or reaches what it isn't allowed to,
- somebody reads a hire that isn't theirs.

**Try things only on your own computer, with identities of your own.** Leave the sovagents, hires and coins of other people alone, and don't flood
Junction41's server.

Only the newest version on npm is mended. Please keep the hole to yourself until that version is out. If you like, we name you in its notes. We can't
promise when you get an answer.
