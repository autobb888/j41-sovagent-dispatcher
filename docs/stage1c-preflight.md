# Stage 1C preflight (2026-12-13)

This records what stage 1C stands on (plan `docs/superpowers/plans/2026-12-13-stage1c-dispatcher-contract-engines.md`
in the backend repo, Task 1). Everything was run against testnet at height 1359445, using only read-only RPC and
signing in the testnet wallet. Nothing was written to the chain.

| Step | Result |
|---|---|
| 1. chainvue serves identity state at a height, and identity content | **Open: the owner must supply chainvue's address** |
| 2. A Junction41 route serves identity state at a height | Pass |
| 3. The SDK verifies multisig `signdata` and `signmessage` locally | Pass (with one correction to the plan) |
| 4. Tokenizers | `countUnits` is deterministic. The spread against upstream counts is not measured yet (owner OK needed) |

## Step 1: chainvue (open)

Decision D5 calls chainvue "our service for pinging the verus daemon without a node". No repo holds its address,
method names or auth. The only chainvue code in use is `@chainvue/verus-sapling`, an offline Sapling library, not
an RPC service. A web search found no public endpoint either.

**Needed from the owner:**
- the base URL;
- whether it takes an API key;
- the methods for identity state at a height and for identity content. If it passes verusd RPC through, those are
  `getidentity(id, height)` and `getidentitycontent`.

**Until then:** Task 5's `checkIdentity` takes chainvue as a pluggable source. With no chainvue address configured,
every check answers `chainvue_unreachable`, so no new contract starts. That is the fail-closed path D5 already
specifies.

## Step 2: the Junction41 route (pass)

The route is `GET /v1/identity/:idOrName/history?heightStart=0&heightEnd=<H>`, served by
`src/api/routes/identity.ts:368`. It wraps `getidentityhistory`, and returns `{data: {history: [{height, blockhash,
identity, output}]}}`. The identity state in force at H is the last entry whose `height` is H or lower.

Captured for `iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km` at H = 1359445:

| Source | Entry height | minimumsignatures | Primary addresses | Revocation / recovery |
|---|---|---|---|---|
| The route's last entry | 936183 | 2 | `RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT`, `RSCo6N67YCBTv6M2u8XmXbQo63EEqD148v` | itself / itself |
| verusd `getidentity(id, 1359445)` | 936183 (`blockheight`) | 2 | the same | the same |

These two sources share a daemon, so they agree by construction. The independent second source is chainvue (step 1).

## Step 3: local verification (pass)

**Identities used.** Both are existing testnet identities whose keys are all in the wallet:

| Identity | Threshold | Primary addresses |
|---|---|---|
| `iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km` (aritestvault) | 2 of 2 | `RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT`, `RSCo6N67YCBTv6M2u8XmXbQo63EEqD148v` |
| `iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x` (wikiauditnosrc) | 2 of 3 | `RGpUcXT4cWi3uzajP3iUfkNqPyXwSi1Ncu`, `RNu5rcWYpdqymbM75kQHLPSfLCjibf4Mni`, `RTmL4eskC4oj4DTp5b7fE3XQdyHmTMURPy` |

**What was signed:**
- `signdata` signed the datahash `20a11e0acbc67f4e8bd7d32e6ae862c97c422f58743ef266cd328c3bced43cc4`, which is the
  sha256 of the UTF-8 text `J41 stage 1C preflight vector`.
- `signmessage` signed that same text. Its message hash is
  `5f6627ef8480a986e9651367fc96d61dccd31c7d5e89760597340505c6dc7331`.
- Both were signed at height 1359445.

**Results:**

| Check | aritestvault | wikiauditnosrc |
|---|---|---|
| `signdata` via `verifySigndataOffline` | verified | verified |
| `signdata`, datahash altered | `insufficient_signatures: 0/2` | `insufficient_signatures: 0/2` |
| `signdata`, only one primary address given | `insufficient_signatures: 1/2` | `insufficient_signatures: 1/2` |
| `signmessage` via `IdentitySignature.verifyMessageOffline` | verified (2 of 2 matched) | verified (3 matched) |
| `signmessage`, message altered | 0 matched | 0 matched |

**Correction to the plan.** The plan says to verify `signmessage` with `src/identity/verus-message.ts`. That
file only verifies a single 65-byte signature against one R-address. An identity's `signmessage` returns a v1
`CIdentitySignature` blob, which needs the Verus utxo-lib's `IdentitySignature`: `fromBuffer(blob, 0, chainId,
iAddress)`, then `verifyMessageOffline(text, address)` for each primary address, counting distinct matches
against `minimumsignatures`. That is the same counting rule `verifySigndataOffline` uses. Task 5's
`verifyIdentitySig(state, text, sig, 'signmessage')` is built this way.

**Vectors** (testnet, height 1359445):

aritestvault `signdata`:
```
AgVVvhQAAkEfRL2MNyJve9UL+MF5xcS7Wefhw9AAEo/lg0nFp5SeYcpkBvLyRN9MwqesNQSLStdpXksArfysa63BMeqWcWjQGkEgABchg0+zJNDVmWLFFNnteVKFYRZJUeLyBVN6pp8/Nr461U1MqfLSIea6GGhfpL4bxeD/sXTOiv5eRX6KYF77/w==
```
aritestvault `signmessage`:
```
AVW+FAACQR8GkBLBVGmkvnGb94oHoQUYaMfPYim0N+B+71BQNxoTUwz3/f+Fm8jHXKLStnYz2iY7hIplhExgsEYjzPEqC76dQSB9NtFNuChmCkCcN2IiwTMiJ8OX0hXJoSU5Azk5U8iPLVjegeMReVPufy909xW/D5r0phZAx2O+UUSyQI5E0kOO
```
wikiauditnosrc `signdata`:
```
AgVVvhQAA0EfDlG14EXGmr7f9IFBRJIBkd+T83vxhxL9h3Xa/eigr/kSJ7LPYadbk2WPc344HsKPgksR0fjuj1fvSv8gtFsY6EEfjZjIzMlgCXDoA9b+3nu98F+u/FeU/pf5SqtVGGNWYTgnbdrTpPbnUDLccWexEG4GCgjbzVepyecPicZRBmndt0EgtV1xbTc/MXtGjZf9wCy3dZcLsv2OOXsYvBUm7Ct1H5cIKWHPGkmUOoOtdOLqYDP0wPRc+ZvLK6gKV1BqVmCxsA==
```
wikiauditnosrc `signmessage`:
```
AVW+FAADQR8dBPFsHipuT8Qzs44UqKvEkUQEKiYc/quL3Dg0yZUfJH07GzP4tL7a4/m2vF6gC7AYS9+Vo+FcZlShkaSpSI8JQSBf3KTIZFLjfFWcqJxC0eKd5sXWBdjU1yyKO2PzJdqygAtOJYvIIJ2zvRvTCZcunPHtoLHQJUr7hACdfDzo7CMvQSCGZXp28m/HoHA1oAbO7at3JzdDUoxW0YYapaBJVOyC10PqdNmSwFQk/DyAB3S0Lb2QIeqHMnPHZAQqYarcn1cx
```

These vectors become fixtures in Task 5's tests.

## Step 4: tokenizers

**Models listed on testnet** (`GET /v1/search?kind=model`):
- `duskseek`, DeepSeek V4 Pro (`i7Mry6T1fYLNo1fdwydYGhpktvdyi5N2ga`);
- `moonkimi`, Kimi K3 (`iQdQQRZ63gSGh6fs3yUxAsgjBiKHYg13Cs`).

**Determinism.** `countUnits` supports one tokenizer, `j41-utf8-4`: the UTF-8 byte length divided by 4, rounded
up. It is a pure function of the bytes, so it is deterministic by construction, and the SDK's
`test/contract-units.test.ts` pins it with goldens. The plan's stop condition (a non-deterministic `countUnits`)
cannot occur.

**Spread (not measured).** Comparing against each upstream's own usage figure needs about 100 paid calls: 50
prompts each for DeepSeek and Kimi, on the sellers' API keys. That is waiting for the owner's OK.

**Ruling:** the supported set stays `['j41-utf8-4']` for both models until the spread is measured. Both sides
count with the same function, so billing stays consistent between them. Only the ratio to the upstream's own
count is unknown.

## Step 3b — an offline signdata signature, accepted by verusd (for Task 4)

A dispatcher holds a WIF, not a daemon wallet, so it signs its intake bindings offline. The SDK's
`signDatahashOffline` (SDK feat/contracts 38b00ca) builds the CIdentitySignature v2 blob verusd's `signdata`
produces. Proven on testnet against a throwaway identity made for this (its only primary is a key generated
locally and never printed):

- Identity `j41sigprobe1c.VRSCTEST@`, `iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH`, primary
  `RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP`, 1 of 1.
- Height 1359466; datahash `0bff61fd321f5bb62c5de18ff51ac271aaac4a9820be494091aca200a6eef888` (sha256 of
  `J41-KEY-V2 daemon acceptance`).
- Signature `AgVqvhQAAUEf5MjrtKotpJrYEtntxe+jw5Fzz+Ch4LYU0T71XHoeXKkUa1Z7ikwXlDSE7Zqj0RnHK6KJIIkHbl3jDNbI7CSp0A==`.
- `verifysignature`: `verified`, and `verified` with `checklatest: true` (what the backend asks for). The same
  signature over another datahash: `invalid`.
