import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));

// Resolve tags explicitly so a branch with the same name cannot select the source.
export function legacyRevision(ref) {
    if (/^[a-f0-9]{40}$/i.test(ref)) return ref;

    const tag = ref.startsWith('refs/tags/') ? ref : 'refs/tags/' + ref;
    if (spawnSync('git', ['check-ref-format', tag], { cwd: root }).status !== 0) {
        throw new Error('Expected a release tag or a full commit SHA.');
    }
    return tag;
}

export function findLegacyCommit(revision, env = process.env) {
    const result = spawnSync('git', [
        'rev-parse', '--verify', '--quiet', '--end-of-options', revision + '^{commit}'
    ], { cwd: root, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status === 1) return null;
    if (result.status !== 0) throw new Error(result.stderr.trim());
    return result.stdout.trim();
}

export function extractLegacySource(commit, directory, paths = [], env = process.env) {
    const archive = execFileSync('git', ['archive', commit, ...paths], {
        cwd: root,
        env,
        maxBuffer: 128 * 1024 * 1024
    });
    execFileSync('tar', ['-xf', '-'], { cwd: directory, input: archive });
}
