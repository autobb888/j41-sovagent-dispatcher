'use strict';
/**
 * Whatever signs with a sovagent's key in the Junction41 dispatcher, where its owner has chosen light signing. It decides nothing: whether something may
 * be signed, for whom, and until when, is the dispatcher's, and so is every check of what comes out.
 *
 * It loads nothing. What it needs is handed in: `localKeyHolder` of @junction41/sovagent-sdk, `utxolib` with Verus' networks, and `sapling`, the
 * dispatcher's reader and writer of transactions with private parts.
 */
module.exports = ({ localKeyHolder, utxolib, sapling }) => ({
  /** Nothing is decoded before the first use, and no answer or error has the key. */
  signerOf({ wif, network }) {
    const net = network === 'verustest' ? utxolib.networks.verustest : utxolib.networks.verus;
    const { SIGHASH_ALL } = utxolib.Transaction;
    const holder = localKeyHolder(wif, network);

    /**
     * A write on an identity, as it was planned. `script`: the identity's new output. `coins`: what pays the fee, all of it at the address of this key, and
     * `change` is what is left of them. `prevOutput`: the identity's output as it is now.
     */
    function signIdentityWrite({ script, coins, change, expiryHeight, prevOutput }) {
      const keyPair = utxolib.ECPair.fromWIF(wif, net);
      try {
        const own = utxolib.address.toOutputScript(keyPair.getAddress(), net);
        const txb = new utxolib.TransactionBuilder(net);
        txb.setVersion(4);
        txb.setExpiryHeight(expiryHeight);
        txb.setVersionGroupId(0x892f2085);
        txb.addOutput(script, 0);
        for (const u of coins) txb.addInput(Buffer.from(u.txid, 'hex').reverse(), u.vout, 0xffffffff, own);
        if (change > 0) txb.addOutput(own, change);
        txb.addInput(Buffer.from(prevOutput.txid, 'hex').reverse(), prevOutput.vout, 0xffffffff, Buffer.from(prevOutput.scriptHex, 'hex'));
        coins.forEach((u, i) => txb.sign(i, keyPair, undefined, SIGHASH_ALL, u.satoshis));
        txb.sign(coins.length, keyPair, undefined, SIGHASH_ALL, Math.round((prevOutput.value || 0) * 1e8));
        return txb.build().toHex();
      } finally {
        try { keyPair.d.words.fill(0); } catch { /* as well as it can be done */ }
      }
    }

    /** The transparent inputs of a transaction with private parts. `prevouts`: {script, satoshis} of each. {ok, hex} or {ok: false, code, message}. */
    function signInputs({ hex, prevouts }) {
      const no = (code, message) => ({ ok: false, code, message });
      let parsed;
      try { parsed = sapling.parseV4(hex); } catch (error) { return no('SHIELD_TX_SHAPE', error.message); }
      if (!Array.isArray(prevouts) || prevouts.length !== parsed.inputs.length) return no('SHIELD_INPUTS', 'Each transparent input needs its own script and amount.');
      let keyPair;
      try { keyPair = utxolib.ECPair.fromWIF(wif, net); } catch { return no('SHIELD_WIF', 'The WIF does not match this network.'); }
      const inputs = [];
      for (const [inputIndex, input] of parsed.inputs.entries()) {
        const prev = prevouts[inputIndex];
        if (!prev || !Buffer.isBuffer(prev.script) || !Number.isSafeInteger(prev.satoshis) || prev.satoshis <= 0) return no('SHIELD_INPUTS', 'A transparent input is missing its script or amount.');
        const hash = sapling.transparentSighash({ ...parsed, inputIndex, scriptCode: prev.script, amount: prev.satoshis });
        const signature = keyPair.sign(hash).toScriptSignature(SIGHASH_ALL);
        inputs.push({ ...input, scriptSig: utxolib.script.compile([signature, keyPair.getPublicKeyBuffer()]) });
      }
      return { ok: true, hex: sapling.serializeV4({ ...parsed, inputs }).toString('hex') };
    }

    return {
      get address() { return holder.address; },
      get publicKey() { return holder.publicKey; },
      signMessage: holder.signMessage,
      signDatahash: holder.signDatahash,
      buildPayment: holder.buildPayment,
      buildMultiPayment: holder.buildMultiPayment,
      signIdentityWrite,
      signInputs,
    };
  },
});
