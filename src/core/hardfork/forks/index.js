import { ENV, getNetworkIdentity } from '../../../config/env.js';
import HF001 from './HF001.js';

/**
 * Each bootstrap has its own confirmed forks and optional transition plan.
 * Only a transitional build includes a plan for the next fork.
 *
 * @type {import('../HardforkRegistry.js').HardforkRelease[]}
 */
export const releases = [
    {
        ...getNetworkIdentity(ENV.MAINNET),
        forks: [HF001],
        // Set after the restored indexers agree on a signed post-genesis state.
        sync: null,
        transition: null
    }
];
