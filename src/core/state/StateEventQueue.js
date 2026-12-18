/**
 * Apply may run more than once for the same unsigned part of a view. Keep only
 * the current branch and publish from a signed checkout, in signed length order.
 */
export class StateEventQueue {
    #pendingBatches = [];
    #signedLength = 0;
    #fastForward = false;
    #next = null;
    #running = null;

    /**
     * Called after every successful batch, including those without events.
     * A shorter starting view means Autobase replaced an unsigned suffix.
     *
     * @param {Array<{type: string, args?: unknown[], txHash?: string}>} events
     * @param {number} requiredSignedLength View length after the batch.
     * @param {number} previousLength View length before the batch.
     */
    enqueue(events, requiredSignedLength, previousLength) {
        while (this.#pendingBatches.at(-1)?.requiredSignedLength > previousLength) this.#pendingBatches.pop();
        if (events.length === 0 || requiredSignedLength <= this.#signedLength) return;
        this.#pendingBatches.push({ events, requiredSignedLength, previousLength });
    }

    /** A fast-forward replaces the unsigned branch and can skip apply entirely. */
    fastForward(signedLength) {
        this.clear(this.#signedLength);
        this.#fastForward = signedLength > this.#signedLength;
    }

    /**
     * Coalesce concurrent updates while a checkout is being read. A failed
     * read leaves both the cursor and the pending events available for retry.
     */
    flush(signedLength, emit, resolve) {
        if (signedLength > this.#signedLength && (!this.#next || signedLength > this.#next.signedLength)) {
            this.#next = { signedLength, emit, resolve };
        }
        if (!this.#running && this.#next) this.#running = Promise.resolve().then(() => this.#drain());
        return this.#running;
    }

    async #drain() {
        try {
            while (this.#next) {
                const { signedLength, emit, resolve } = this.#next;
                this.#next = null;
                if (signedLength <= this.#signedLength) continue;

                const batches = this.#pendingBatches;
                const events = [];
                let count = 0;
                for (const batch of batches) {
                    if (batch.requiredSignedLength > signedLength) break;
                    events.push(...batch.events);
                    count++;
                }
                // A checkout inside an unfinished Hyperbee batch is not a valid view.
                const to = Math.min(signedLength, batches[count]?.previousLength ?? signedLength);
                let ready = [];
                if (events.length || this.#fastForward) {
                    try {
                        ready = await resolve({ events, from: this.#signedLength, to, fastForward: this.#fastForward });
                    } catch (error) {
                        // A newer checkout can supersede an unavailable one.
                        if (batches !== this.#pendingBatches || this.#next?.signedLength > signedLength) continue;
                        throw error;
                    }
                }

                // The state may have closed or fast-forwarded during the read.
                if (batches !== this.#pendingBatches) continue;
                batches.splice(0, count);
                this.#signedLength = to;
                this.#fastForward = false;
                for (const event of ready) {
                    if (batches !== this.#pendingBatches) break;
                    emit(event.type, ...(event.args || []));
                }
            }
        } finally {
            this.#running = null;
        }
    }

    clear(signedLength = 0) {
        this.#pendingBatches = [];
        this.#signedLength = signedLength;
        this.#fastForward = false;
        this.#next = null;
    }
}
