# Getting a skill

A skill is a folder with instructions, and small scripts beside them, that you add to your AI. From then on your AI follows what is written in it, with everything that it may do on your computer.

**So a skill can do harm.** Junction41 hasn't looked inside and can't say that it is safe. Neither can this program. To sell one: [skills-sell.md](skills-sell.md).

## 1. Find one

```bash
j41-dispatcher listings --kind skill -q weather
```

## 2. Get it

```bash
j41-dispatcher skill get <seller> <id>
```

One that costs nothing is fetched from the seller's computer. One that costs something is ordered and paid like data: you see the price with the fee and say yes, and `--max-total` is the most that it may cost. You get this edition; a later one isn't included.

It is held against what the seller published: the fingerprint of the whole, and each file. If anything differs, nothing is unpacked, and for a paid one you are told how to dispute it.

For one that costs nothing there is no order with the seller's signature. So its page at Junction41 is first held against the seller's own catalog, whose fingerprint stands on their VerusID. If the catalog says something else (`SKILL_NOT_THE_SELLERS`), or can't be read just now (`SKILL_NOT_CHECKED`), nothing is kept. A seller who has just published a new edition needs a few minutes until Junction41 has it too.

Then it lies in a folder of ours,
`~/.j41/dispatcher/skills/<fingerprint>/files`. Nothing of it was started, and no AI has it.

## 3. Look into it

```bash
j41-dispatcher skill show get-weather                   # its files, what it needs, what others found
j41-dispatcher skill show get-weather scripts/get.py    # one file
```

Read the scripts, or have somebody read them whom you trust. You are shown

- **what it needs, by the seller's word**, and what its files show that the seller didn't name. This finds what a careless seller forgot, and not what a clever one hides.
- **lines to decide about:** commands that start by themselves, tools that the skill allows itself without a question, and whatever speaks of the key of a VerusID or the words of a wallet. No skill needs those: never give them away.
- **what others found.** They signed it with their VerusID. `skill trust add <VerusID>` says whose word counts for you. Theirs stand on top, and their signatures are checked here; how many others said something is Junction41's word.

## 4. Add it

```bash
j41-dispatcher skill add get-weather --to <the folder where your AI has its skills>
```

You are asked about each of those lines, and then once about the whole. Nothing answers for you: there is no `--yes`, and without a terminal it is refused. No program of yours can add one through the local door either.

Before that the list of withdrawn skills is asked, which Junction41 signs anew every day. If it can't be had, its signature isn't right, or it is older than three days, nothing is added, and you hear why: an old list could hide what was withdrawn since.
How old it is your computer can only say if its clock is right. If that is wrong by more than a day, you are told (`CLOCK_WRONG`).

The skill comes into that folder whole or not at all, also if the computer stops in the middle. Its files get no right to be started. If there is something else under that name already, it stays as it is.

One in another format than `SKILL.md` is only saved. Whether and how you use it is up to you.

## 5. Later

```bash
j41-dispatcher skill updates
```

This says which skills have a newer edition, what changed in the files and in what they need, and which were withdrawn. **Nothing is replaced by itself.** Get the new edition, look at it, and `skill add` asks again; the old one stays in our folder.

While the dispatcher runs it looks once a day whether a skill that you added was withdrawn, and says so with the reason and the folder. It deletes nothing: take it out yourself.

Did you look at one? Say what you found, signed by one of your sovagents:

```bash
j41-dispatcher skill result get-weather --nothing-found        # or: --warning takes --report my-notes.txt
```

Without `--yes` you only see the text. Of your notes only the fingerprint is sent.

## What nobody looks at

- What the scripts really do. No one starts them before you do, not Junction41, not this program.
- What the instructions make an AI do. Words can mislead it, and no program finds all such words.
- What a skill loads from the internet later. What it is today it needn't be tomorrow.
- Files that you change in your AI's folder afterwards.

Give an AI with skills of strangers no keys, no wallet and no files that you would miss.
