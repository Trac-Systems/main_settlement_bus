import b4a from 'b4a';
import { deepCopyBuffer } from '../../utils/buffer.js';

export const MAX_PENDING_EVENTS = 2048;
const WARNING_THRESHOLD = MAX_PENDING_EVENTS * 3 / 4;

// A small slice can keep a whole Node or Bare buffer pool alive until signing.
function copyEvent(event) {
    if (!event.args?.length) return event;
    const args = event.args.map(arg => {
        if (b4a.isBuffer(arg)) return deepCopyBuffer(arg);
        if (b4a.isBuffer(arg?.epoch)) return { ...arg, epoch: deepCopyBuffer(arg.epoch) };
        return arg;
    });
    return { ...event, args };
}

/**
 * Apply may run more than once for the same unsigned part of a view. Keep only
 * the current branch and publish from a signed checkout, in signed length order.
 */
export class StateEventQueue {
    #pendingBatches = [];
    #pendingEvents = 0;
    #resyncThrough = 0;
    #resyncTarget = 0;
    #warn;
    #signedLength = 0;
    #fastForward = false;
    #next = null;
    #running = null;

    constructor({ warn = console.warn } = {}) {
        this.#warn = warn;
    }

    /**
     * Called after every successful batch, including those without events.
     * A shorter starting view means Autobase replaced an unsigned suffix.
     *
     * @param {Array<{type: string, args?: unknown[], txHash?: string}>} events
     * @param {number} requiredSignedLength View length after the batch.
     * @param {number} previousLength View length before the batch.
     */
    enqueue(events, requiredSignedLength, previousLength) {
        const before = this.#pendingEvents;
        while (this.#pendingBatches.at(-1)?.requiredSignedLength > previousLength) {
            this.#pendingEvents -= this.#pendingBatches.pop().events.length;
        }
        if (previousLength < this.#resyncThrough) {
            this.#resyncThrough = previousLength;
            this.#resyncTarget = Math.min(this.#resyncTarget, previousLength);
        }
        if (events.length === 0 || requiredSignedLength <= this.#signedLength) return;

        // Evict whole batches. One signed refresh covers the entire omitted prefix.
        while (this.#pendingBatches.length && this.#pendingEvents + events.length > MAX_PENDING_EVENTS) {
            const dropped = this.#pendingBatches.shift();
            this.#pendingEvents -= dropped.events.length;
            this.#resyncThrough = dropped.requiredSignedLength;
        }
        if (events.length > MAX_PENDING_EVENTS) {
            this.#resyncThrough = requiredSignedLength;
            return;
        }
        this.#pendingBatches.push({ events: events.map(copyEvent), requiredSignedLength, previousLength });
        this.#pendingEvents += events.length;
        if (before < WARNING_THRESHOLD && this.#pendingEvents >= WARNING_THRESHOLD) {
            this.#warn(`[MSB] Waiting for signatures on ${this.#pendingEvents}/${MAX_PENDING_EVENTS} state events`);
        }
    }

    /** A fast-forward replaces the unsigned branch and can skip apply entirely. */
    fastForward(signedLength) {
        const resync = this.#resyncThrough > this.#signedLength;
        this.clear(this.#signedLength);
        this.#fastForward = signedLength > this.#signedLength;
        if (resync) this.#resyncThrough = signedLength;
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

                // Remember a complete batch boundary so continued evictions cannot
                // keep moving the next safe checkout ahead of incoming signatures.
                let checkpoint = signedLength;
                if (signedLength < this.#resyncThrough) {
                    this.#resyncTarget ||= this.#resyncThrough;
                    if (signedLength < this.#resyncTarget) continue;
                    checkpoint = this.#resyncTarget;
                }

                const batches = this.#pendingBatches;
                const resync = this.#resyncThrough > this.#signedLength;
                const events = [];
                let count = 0;
                for (const batch of batches) {
                    if (batch.requiredSignedLength > checkpoint) break;
                    events.push(...batch.events);
                    count++;
                }
                // A checkout inside an unfinished Hyperbee batch is not a valid view.
                const to = Math.min(checkpoint, batches[count]?.previousLength ?? checkpoint);
                let ready = [];
                if (events.length || this.#fastForward || resync) {
                    try {
                        ready = await resolve({ events, from: this.#signedLength, to, fastForward: this.#fastForward, resync });
                    } catch (error) {
                        // A newer checkout can supersede an unavailable one.
                        if (batches !== this.#pendingBatches || this.#next?.signedLength > signedLength) continue;
                        throw error;
                    }
                }

                // The state may have closed or fast-forwarded during the read.
                if (batches !== this.#pendingBatches) continue;
                // More events can arrive and evict batches while the checkout is open.
                while (batches.length && batches[0].requiredSignedLength <= to) {
                    this.#pendingEvents -= batches.shift().events.length;
                }
                if (this.#resyncThrough <= to) this.#resyncThrough = 0;
                this.#resyncTarget = this.#resyncThrough;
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
        this.#pendingEvents = 0;
        this.#resyncThrough = 0;
        this.#resyncTarget = 0;
        this.#signedLength = signedLength;
        this.#fastForward = false;
        this.#next = null;
    }
}
