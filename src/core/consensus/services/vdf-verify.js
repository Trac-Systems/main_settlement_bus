import process from 'process';
import { verifyWesolowski } from '@tracsystems/trac-vdf';

// One process per proof. The public, size-checked VDF inputs fit in argv on both runtimes.
// Keep Bare alive during asynchronous WASM initialization.
const [challenge, difficulty, proof, bits] = process.argv.slice(-4);
const keepAlive = setInterval(() => {}, 1000);
try {
    const verified = await verifyWesolowski(
        Buffer.from(challenge, 'hex'), Number(difficulty), Buffer.from(proof, 'hex'), Number(bits)
    );
    if (typeof verified !== 'boolean') throw new Error('Missing VDF verdict');
    process.stdout.end(verified ? 'true\n' : 'false\n');
} catch {
    // No verdict. The parent will retry in a fresh process.
    process.exitCode = 1;
} finally {
    clearInterval(keepAlive);
}
