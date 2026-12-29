/**
 * Connection limits and NAT settings shared by MSB and checkpoint replication.
 * The caller supplies its identity and chooses the discovery role when joining.
 *
 * @param {import('../../../config/config.js').Config} config
 */
export function swarmOptions(config) {
    return {
        bootstrap: config.dhtBootstrap,
        maxPeers: config.maxPeers,
        maxParallel: config.maxParallel,
        maxServerConnections: config.maxServerConnections,
        maxClientConnections: config.maxClientConnections,
        randomPunchInterval: config.randomPunchInterval,
        deferRandomPunch: config.deferRandomPunch
    };
}
