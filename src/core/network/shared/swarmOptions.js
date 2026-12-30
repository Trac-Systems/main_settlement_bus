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

// Two peers starting together can both finish their first lookup before
// either announcement is visible. Stop retrying when normal replication starts.
export function retryStartupDiscovery(swarm, channel, { untilConnected = false } = {}) {
    let attempts = 0;
    const timer = setInterval(() => {
        if (untilConnected && (swarm.connections.size > 0 || attempts >= 12)) {
            clearInterval(timer);
            return;
        }
        attempts++;
        swarm.status(channel)?.refresh().catch(() => {});
    }, 5_000);
    timer.unref?.();
    return () => clearInterval(timer);
}
