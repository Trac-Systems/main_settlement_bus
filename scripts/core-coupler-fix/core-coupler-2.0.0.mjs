// OPENMAYHEM-COUPLERFIX patch set for core-coupler 2.0.0 (index.js). Applied by apply.mjs in this folder.
//
// Upstream `_hasMuxer` awaits protomux `channel.fullyOpened()`. That promise settles when the channel opens (true) or
// closes (false) and never while the channel stays half-open (we sent open, the peer never answered). The suspended
// update() / _couple() / _onpeeradd() call then keeps its Hypercore session and that core's buffers until the whole
// connection closes, which on long-lived connections never happens.
// The patch bounds that wait: a channel that has neither opened nor closed after 10 s counts as "not open", the same
// answer upstream gives for a closed or missing channel. Within 10 s the answer is exactly upstream's. The only effect of
// the answer is whether Autobase sends a wakeup announce (a hint the receiver re-checks); no data, signing or ordering
// path reads it. No wire-format change.
// One promise reaction per channel (not per call) and a 10 s unref'd timer per waiting call.
export default {
    version: '2.0.0',
    file: 'index.js',
    label: 'v1',
    originalSha256: '6047ba255abb26315770d2b42cf8f6f3a0a79f0c3b0633b8bddb6869ddc14329',
    patchedSha256: '916f4542c8b2e06a6ff7cb25d491106721b4219cfcb2b28ea7f6615e898a2f57',
    edits: [
        [
            "const safetyCatch = require('safety-catch')\n",
            "const safetyCatch = require('safety-catch')\n" +
            "\n" +
            "// OPENMAYHEM-COUPLERFIX v1: bounded wait for half-open channels (see trac-msb/trac-peer scripts/core-coupler-fix)\n" +
            "const COUPLERFIX_OPEN_WAIT_MS = 10000\n" +
            "const couplerfixWaiters = new WeakMap()\n" +
            "\n" +
            "function couplerfixFullyOpened (ch) {\n" +
            "  if (ch.opened) return Promise.resolve(true)\n" +
            "  if (ch.closed) return Promise.resolve(false)\n" +
            "\n" +
            "  let waiters = couplerfixWaiters.get(ch)\n" +
            "  if (waiters === undefined) {\n" +
            "    waiters = new Set()\n" +
            "    couplerfixWaiters.set(ch, waiters)\n" +
            "    const settle = (opened) => {\n" +
            "      if (couplerfixWaiters.get(ch) === waiters) couplerfixWaiters.delete(ch)\n" +
            "      for (const done of [...waiters]) done(opened)\n" +
            "    }\n" +
            "    ch.fullyOpened().then((opened) => settle(opened === true), () => settle(false))\n" +
            "  }\n" +
            "\n" +
            "  return new Promise((resolve) => {\n" +
            "    let timer = null\n" +
            "    const done = (opened) => {\n" +
            "      if (!waiters.delete(done)) return\n" +
            "      clearTimeout(timer)\n" +
            "      resolve(opened)\n" +
            "    }\n" +
            "    waiters.add(done)\n" +
            "    timer = setTimeout(() => done(false), COUPLERFIX_OPEN_WAIT_MS)\n" +
            "    if (typeof timer.unref === 'function') timer.unref()\n" +
            "  })\n" +
            "}\n"
        ],
        [
            "    if (ch) return ch.fullyOpened()\n",
            "    if (ch) return couplerfixFullyOpened(ch)\n"
        ],
        [
            "    if (cha) return cha.fullyOpened()\n",
            "    if (cha) return couplerfixFullyOpened(cha)\n"
        ]
    ]
}
