// Build the transitional release in a new directory without opening a running store.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import HF001 from '../../src/core/hardfork/forks/HF001.js';
import { extractLegacySource, findLegacyCommit, legacyRevision, root } from './legacySource.mjs';

const { values } = parseArgs({
    options: {
        from: { type: 'string' },
        plan: { type: 'string' },
        output: { type: 'string' }
    }
});
const { from, plan: planFile, output: destination } = values;
if (!from || !planFile || !destination) {
    throw new Error('Usage: node scripts/hardfork/build-bridge.mjs --from TAG_OR_SHA --plan plan.json --output NEW_DIRECTORY');
}

const commit = findLegacyCommit(legacyRevision(from));
if (!commit) throw new Error('Legacy source is unavailable locally: ' + from);

const plan = JSON.parse(await readFile(planFile, 'utf8'));
if (plan?.forkId !== HF001.id || plan.previousFork !== HF001.previousFork) {
    throw new Error('Expected a pre-genesis HF001 plan.');
}

// Check the selected source before creating a release directory.
const manifest = JSON.parse(readSourceFile('package.json'));
if (manifest.name !== 'trac-msb' || !Array.isArray(manifest.files)) {
    throw new Error('Expected a trac-msb release with a package file list.');
}
const statePath = 'src/core/state/State.js';
const patchedState = patchLegacyState(readSourceFile(statePath));
const metadata = { commit, version: manifest.version };

await mkdir(destination);
extractLegacySource(commit, destination);
manifest.files.push('scripts/hardfork/');
await writeFile(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
await writeFile(join(destination, statePath), patchedState);
await installForkScripts(destination, plan, metadata);
console.log(`Built HF001 bridge from trac-msb ${manifest.version} at ${commit}`);

function readSourceFile(path) {
    return execFileSync('git', ['show', commit + ':' + path], { cwd: root, encoding: 'utf8' });
}

async function installForkScripts(destination, plan, metadata) {
    const scripts = join(destination, 'scripts/hardfork');
    const hardfork = join(destination, 'src/core/hardfork');
    const source = join(root, 'src/core/hardfork');

    await mkdir(scripts, { recursive: true });
    await mkdir(join(hardfork, 'forks'), { recursive: true });
    await copyFile(join(root, 'scripts/hardfork/legacy.js'), join(scripts, 'legacy.js'));
    await copyFile(join(source, 'ForkExecutor.js'), join(hardfork, 'ForkExecutor.js'));
    await copyFile(join(source, 'forks/HF001.js'), join(hardfork, 'forks/HF001.js'));
    await copyFile(join(source, 'CheckpointVerifier.js'), join(scripts, 'checkpoint.js'));
    await writeFile(join(scripts, 'source.json'), JSON.stringify(metadata, null, 2) + '\n');
    await writeFile(join(scripts, 'plan.js'), 'export default ' + JSON.stringify(plan, null, 2) + ';\n');
}

// Wrap the legacy apply handler at its single Autobase registration point.
function patchLegacyState(source) {
    const registration = /^([ \t]*)apply\s*:\s*this\.applyHandler(?=\s*[,}])/gm;
    if (
        source.includes('HardforkManager') ||
        source.includes('handleApplySetGenesisEpoch') ||
        [...source.matchAll(registration)].length !== 1
    ) {
        throw new Error('Incompatible legacy State. Expected a single pre-genesis Autobase apply handler.');
    }

    const imports = `import { legacyForkHandler } from '../../../scripts/hardfork/legacy.js';
import forkPlan from '../../../scripts/hardfork/plan.js';
`;
    const wrapped = '$1apply: legacyForkHandler(this.applyHandler, config, forkPlan)';
    return imports + source.replace(registration, wrapped);
}
