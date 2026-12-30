import b4a from 'b4a';

const MAX_ATTEMPTS = 3;
// Verification has no progress callbacks. A single 4096-bit verification can take over a minute.
const VERIFY_TIMEOUT_MS = 180_000;
const WORKER_URL = new URL('./vdf-verify.js', import.meta.url);

export const VDF_INTERRUPTED = 'VDF verification unavailable';

async function resolveRuntime(workerUrl) {
    if (typeof globalThis.Bare !== 'undefined') {
        const { spawn } = await import('bare-subprocess');
        const { fileURLToPath } = await import('bare-url');
        const { resolveBareBinaryPath, resolveBareWorkerUrl } = await import('./VDFBare.js');
        return { spawn, binary: await resolveBareBinaryPath(), script: fileURLToPath(resolveBareWorkerUrl(workerUrl)) };
    }
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    return { spawn, binary: process.execPath, script: fileURLToPath(workerUrl) };
}

/**
 * Serializes verification on one queue. Each State owns separate instances for apply and proposals.
 * No WASM executes in the parent. Only a complete boolean reply AND a clean exit are a verdict.
 */
export class VDFVerifier {
    #workerUrl;
    #timeoutMs;
    #tail = Promise.resolve();
    #closed = false;
    #cancel = null;
    #pending = 0;
    #limit;

    constructor({ workerUrl = WORKER_URL, timeoutMs = VERIFY_TIMEOUT_MS, limit = 32 } = {}) {
        this.#workerUrl = workerUrl;
        this.#timeoutMs = timeoutMs;
        this.#limit = limit;
    }

    /** @returns {Promise<boolean>} Rejects on local failure, including cancellation. */
    async verify(challenge, difficulty, proof, bits) {
        if (this.#closed) throw new Error('VDF verifier closed');
        if (this.#pending >= this.#limit) throw new Error('VDF verification queue full');

        // Capture the exact same bytes for all attempts before yielding to the caller.
        const args = [b4a.toString(challenge, 'hex'), String(difficulty), b4a.toString(proof, 'hex'), String(bits)];
        this.#pending++;
        const verification = this.#tail.then(() => this.#verify(args));
        this.#tail = verification.catch(() => {});
        try {
            return await verification;
        } finally {
            this.#pending--;
        }
    }

    close() {
        this.#closed = true;
        this.#cancel?.(new Error('VDF verifier closed'));
        return this.#tail;
    }

    async #verify(args) {
        for (let attempt = 1; ; attempt++) {
            if (this.#closed) throw new Error('VDF verifier closed');
            try {
                const runtime = await resolveRuntime(this.#workerUrl);
                if (this.#closed) throw new Error('VDF verifier closed');
                return await this.#run(runtime, args);
            } catch (error) {
                if (this.#closed || attempt === MAX_ATTEMPTS) throw error;
            } finally {
                this.#cancel = null;
            }
        }
    }

    #run({ spawn, binary, script }, args) {
        return new Promise((resolve, reject) => {
            const child = spawn(binary, [script, ...args], {
                stdio: ['ignore', 'pipe', 'ignore'],
                env: {},
                windowsHide: true
            });
            let output = '';
            let failure;
            let exited = false;
            let closed = !child.stdout;
            let ended = false;
            let timer;

            // Bare has separate process and pipe lifetimes. Reap both before retrying or closing.
            function finish() {
                if (!exited || !closed) return;
                clearTimeout(timer);
                if (failure) return reject(failure);
                if (!ended || (output !== 'true\n' && output !== 'false\n')) {
                    return reject(new Error('Invalid VDF verifier reply'));
                }
                resolve(output === 'true\n');
            }

            const cancel = error => {
                if (failure) return;
                failure = error;
                if (!exited && child.pid) {
                    try {
                        child.kill('SIGKILL');
                    } catch (killError) {
                        // Bare may already have reaped the process before delivering exit.
                        if (killError.code !== 'ESRCH') console.error('Cannot stop VDF verifier', killError);
                    }
                }
                child.stdout?.destroy();
            };
            this.#cancel = cancel;
            timer = setTimeout(() => cancel(new Error('VDF verification timed out')), this.#timeoutMs);
            // Node can emit a spawn error without creating stdout or emitting exit (e.g. EMFILE).
            child.on('error', error => {
                if (!child.pid) exited = true;
                cancel(error);
                finish();
            });
            child.once('exit', (code, signal) => {
                exited = true;
                if (code !== 0 || signal) cancel(new Error(`VDF verifier exited (${signal || code})`));
                finish();
            });
            if (!child.stdout) return;
            child.stdout.on('data', chunk => {
                if (failure) return;
                output += chunk.toString();
                if (output.length > 6) cancel(new Error('Oversized VDF verifier reply'));
            });
            child.stdout.on('error', cancel);
            child.stdout.once('end', () => {
                ended = true;
                child.stdout.destroy();
            });
            child.stdout.once('close', () => {
                closed = true;
                finish();
            });
        });
    }
}
