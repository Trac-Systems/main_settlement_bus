import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import esmock from 'esmock';
import { extractLegacySource, findLegacyCommit, legacyRevision, root } from '../../scripts/hardfork/legacySource.mjs';

const DEFAULT_LEGACY_REF = '9e8f33d40cbc3cc66fdbb640fc93d0483f23c598'; // v0.2.34 test fixture

// A shallow checkout can lack the selected tag or commit. Keep the fetch local to the test.
function resolveTestSource(directory) {
    const revision = legacyRevision(process.env.MSB_LEGACY_REF ?? DEFAULT_LEGACY_REF);
    const localCommit = findLegacyCommit(revision);
    if (localCommit) return { commit: localCommit, env: process.env };

    const repository = join(directory, 'legacy.git');
    const config = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'config'], {
        cwd: root, encoding: 'utf8'
    }).trim();
    execFileSync('git', ['init', '--bare', '--quiet', repository]);
    execFileSync('git', [
        '-c', 'include.path=' + config, '-c', 'core.bare=true',
        'fetch', '--depth=1', '--no-tags', 'origin', revision
    ], { cwd: repository });
    const env = { ...process.env, GIT_DIR: repository };
    const commit = findLegacyCommit('FETCH_HEAD', env);
    if (!commit) throw new Error('Cannot resolve the fetched legacy release.');
    return { commit, env };
}

export async function loadLegacyRelease(directory) {
    const { commit, env } = resolveTestSource(directory);
    extractLegacySource(commit, directory, ['src', 'package.json'], env);
    await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');

    const { version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    const load = name => import(pathToFileURL(join(directory, 'src', name)));
    const { default: LegacyState } = await load('core/state/State.js');
    const { safeEncodeApplyOperation } = await load('utils/protobuf/operationHelpers.js');
    const { applyStateMessageFactory } = await load('messages/state/applyStateMessageFactory.js');
    return {
        LegacyState, safeEncodeApplyOperation, applyStateMessageFactory, version, commit,
        loadBridge: plan => loadLegacyBridge(directory, plan, { commit, version }, env)
    };
}

async function loadLegacyBridge(directory, plan, source, env) {
    const planFile = join(directory, 'plan.json');
    const destination = join(directory, 'bridge');
    await writeFile(planFile, JSON.stringify(plan));
    execFileSync(process.execPath, [
        'scripts/hardfork/build-bridge.mjs', '--from', source.commit, '--plan', planFile, '--output', destination
    ], { cwd: root, env });

    const metadata = await readFile(join(destination, 'scripts/hardfork/source.json'), 'utf8');
    assert.deepEqual(JSON.parse(metadata), source, 'Bridge must use the exact legacy release under test.');
    const load = name => import(pathToFileURL(join(destination, name)));
    const { default: BridgeState } = await load('src/core/state/State.js');
    const { signForkPlan } = await load('scripts/hardfork/legacy.js');
    const { createForkCheckpoint } = await load('scripts/hardfork/checkpoint.js');
    return { BridgeState, signForkPlan, createForkCheckpoint };
}

// Replace only the release manifest. Startup and apply use the real manager.
export function loadRelease(config, forks, transition = null, sync = null) {
    const release = {
        bootstrap: config.bootstrap.toString('hex'),
        networkId: config.networkId,
        forks,
        sync,
        transition
    };

    return esmock('../../src/core/state/State.js', {
        '../../src/core/hardfork/forks/index.js': { releases: [release] }
    });
}
