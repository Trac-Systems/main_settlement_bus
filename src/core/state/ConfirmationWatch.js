import b4a from 'b4a';

const DEFAULT_CHECK_INTERVAL = 15_000;
const ACK_CHECK_INTERVAL = 2_500;
const ACK_IDLE_TIME = 10_000;
const ACK_SPACING = 5_000;
const MAX_EXTRA_ACKS = 3;

/**
 * Autobase starts a follower's fast-forward only when the network's signed length is at least
 * 16 entries past the follower's total length, unconfirmed entries included. After a writer is
 * removed in the middle of a batch, a follower that already holds unconfirmed entries can stay
 * above that mark: its confirmed length then stops for good, and a restart does not help.
 *
 * Only followers can force a fast-forward. An indexer with a write queue can
 * instead acknowledge a stalled view without waiting for another transaction.
 */
export class ConfirmationWatch {
    #base;
    #timeout;
    #interval;
    #now;
    #log;
    #writeQueue;
    #timer = null;
    #mark = null;
    #running = false;

    constructor(base, { timeout, interval = DEFAULT_CHECK_INTERVAL, now = Date.now, log = console.log, writeQueue = null } = {}) {
        this.#base = base;
        this.#timeout = timeout;
        this.#interval = Math.min(interval, timeout, writeQueue ? ACK_CHECK_INTERVAL : interval);
        this.#writeQueue = writeQueue;
        this.#now = now;
        this.#log = log;
    }

    get enabled() {
        return Number.isFinite(this.#timeout) && this.#timeout > 0;
    }

    start() {
        if (!this.enabled || this.#timer !== null) return;
        this.#timer = setInterval(() => { this.check().catch(() => {}) }, this.#interval);
        this.#timer.unref?.();
    }

    stop() {
        if (this.#timer !== null) clearInterval(this.#timer);
        this.#timer = null;
        this.#mark = null;
    }

    /** @returns {Promise<boolean>} true when a recovery action was attempted */
    async check() {
        const base = this.#base;
        if (this.#running || base.closing) return false;
        if (base.paused || base.isFastForwarding?.() || (base.isIndexer && !this.#writeQueue)) {
            this.#mark = null;
            return false;
        }

        const confirmed = base.view.core.signedLength;
        const total = base.view.core.length;
        const now = this.#now();

        if (total <= confirmed) {
            this.#mark = null;
            return false;
        }
        if (this.#mark === null || this.#mark.confirmed !== confirmed || this.#mark.indexer !== base.isIndexer) {
            this.#mark = { confirmed, since: now, indexer: base.isIndexer, system: base.core?.length, attempts: 0 };
            return false;
        }
        if (base.isIndexer) return this.#acknowledge(this.#mark, now);
        if (now - this.#mark.since < this.#timeout) return false;

        this.#running = true;
        try {
            this.#log(`[MSB] Confirmed length stuck at ${confirmed} (local ${total}) for ${Math.round((now - this.#mark.since) / 1000)} s; forcing a fast-forward`);
            await base.forceFastForward();
            this.#log(`[MSB] Fast-forward finished: confirmed ${base.view.core.signedLength}, local ${base.view.core.length}`);
        } catch (error) {
            this.#log(`[MSB] Fast-forward failed: ${error?.message ?? error}`);
        } finally {
            this.#running = false;
            this.#mark = { confirmed: base.view.core.signedLength, since: this.#now(), indexer: false };
        }
        return true;
    }

    // Normal ACKs advance the system even while the signed view is unchanged.
    // Wait for both to stop. Bound extra entries if the network has lost quorum.
    async #acknowledge(mark, now) {
        const base = this.#base;
        if (mark.system !== base.core.length) {
            mark.system = base.core.length;
            mark.since = now;
            return false;
        }
        if (mark.attempts >= MAX_EXTRA_ACKS || now - mark.since < ACK_IDLE_TIME) return false;
        if (now - mark.since < this.#ackDelay()) return false;

        this.#running = true;
        try {
            return await this.#writeQueue.add(async () => {
                if (
                    this.#mark !== mark || base.closing || base.paused || !base.isIndexer || !base.writable ||
                    base.isFastForwarding() || base.system?.pendingIndexers.length !== 0 ||
                    base.core.length !== mark.system || base.view.core.signedLength !== mark.confirmed ||
                    base.view.core.length <= mark.confirmed
                ) return false;

                mark.attempts++;
                mark.since = this.#now();
                this.#log(`[MSB] No confirmation progress at ${mark.confirmed}, sending indexer ACK ${mark.attempts}/${MAX_EXTRA_ACKS}`);
                await base.append(null);
                return true;
            });
        } catch (error) {
            this.#log(`[MSB] Indexer ACK failed: ${error?.message ?? error}`);
            return false;
        } finally {
            this.#running = false;
        }
    }

    // Concurrent ACKs can all reference the same head. Prefer the indexer
    // after that head, leaving time for its ACK to reach the other indexers.
    // If it is offline, the next indexer can still make progress.
    #ackDelay() {
        const base = this.#base;
        const indexers = base.system?.indexers;
        if (!indexers?.length) return Infinity;
        const local = indexers.findIndex(entry => b4a.equals(entry.key, base.local.key));
        if (local < 0) return Infinity;
        const [head] = base.heads();
        const last = head ? indexers.findIndex(entry => b4a.equals(entry.key, head.key)) : -1;
        const offset = (local - last - 1 + indexers.length) % indexers.length;
        return ACK_IDLE_TIME + offset * ACK_SPACING;
    }
}
