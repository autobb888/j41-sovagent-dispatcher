# Selling a skill

A skill is a folder with instructions, and small scripts beside them, that somebody adds to their AI. You sell it from your own computer, for a price or for nothing. To get one: [skills-get.md](skills-get.md).

## Once

A skill is sold under a VerusID of its own, of the kind `skill`:

```bash
j41-dispatcher setup my-skills my-skills --kind skill
j41-dispatcher data-setup my-skills --website https://my-skills.example.com   # where buyers reach this computer
j41-dispatcher start                                                          # has to run, or nobody can fetch or buy anything
```

## The folder

- `SKILL.md` stands on top. That is the one format that a buyer's dispatcher adds to an AI. A folder of another kind is sold with `--format <name>`: buyers are told its name, and that it is only saved.
- Only texts, scripts and pictures. No built programs, no archives, no links.
- At most 20 MB and 500 files.
- `.git`, `.DS_Store`, `Thumbs.db` and `__MACOSX` stay at home. **Everything else goes along, also what your computer hides**, such as `.env`. `skill check` marks such a file with "hidden in most programs": look before you publish.

## Look at it as a buyer will

```bash
j41-dispatcher skill check ./get-weather --programs python3 --websites api.example.com --folders none --keys none
```

Nothing leaves your computer. You read what every buyer reads: the files, with the scripts on top, and

- **what it needs, by your word:** the programs that it starts, the websites that it calls, the folders that it writes to, the passwords and keys that it asks for. `none` is an answer too.
- **what its files show and you didn't say.** Name it, or explain it in the description. `skill publish` stops there, unless you add `--as-is`; then your buyers read it.
- **lines that a buyer has to say yes to, one by one:** a command that starts by itself, tools that the skill allows itself, and whatever speaks of the key of a VerusID or the words of a wallet. Leave them out if you can.

## Publish

```bash
j41-dispatcher skill publish my-skills ./get-weather --title "Get weather" --description "Says the weather of a place." \
  --price 2 --licence "For the buyer's own use" --programs python3 --websites api.example.com --folders none --keys none
```

Without `--yes` this is a preview. `--free` in the place of `--price` gives it to everybody.

The dispatcher packs the folder itself: the same files always give the same package and the same fingerprint. Then it goes the way of a dataset that is sold whole ([README](../README.md)): it makes the edition, and
writes the fingerprint of your catalog to your VerusID.

**What everybody can read, for a paid one too:** its title, description, price and licence, what it needs, and the name, size and fingerprint of each file. What is in the files only a buyer gets. A free one everybody can fetch from your computer.

**A new edition:** change the folder and run `skill publish` again with only the folder. What you said the last time is kept, and the number is found. Whoever bought the one before keeps that one. Another edition is another
purchase, so say in the description what a buyer can expect.

## What Junction41 does, and what it doesn't

Junction41 lists what you say. **It hasn't looked inside, and it says so beside every skill.** Nobody there reads, starts or tests your files. Others can sign what they found in it, and that stands on its page.

A package that isn't what your public list says, or that breaks these rules, isn't unpacked at the buyer's, and the buyer can dispute the purchase.

A skill that does harm can be withdrawn. Its fingerprint then stands on a list that Junction41 signs, with the reason, and no dispatcher adds it any more. To take one back yourself, or where one of yours is on that list and shouldn't be, write to Junction41.
