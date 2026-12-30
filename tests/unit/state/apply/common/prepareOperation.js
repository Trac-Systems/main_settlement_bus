import { safeDecodeApplyOperation } from '../../../../../src/codecs/apply/applyOperationCodec.js';
import { ChangeType, validChanges } from '../../../../../src/core/state/contracts/ApplyChanges.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';

// Expose only the reads a handler may perform before the dispatcher accepts its plan.
export function prepareOperation({ state, base }, value, overrides = new Map()) {
    const op = safeDecodeApplyOperation(value);
    const node = { value, from: { key: base.local.key } };
    const readOnly = {
        version: base.view.version,
        getBySeq: seq => base.view.getBySeq(seq),
        get: async key => overrides.has(key) ? { value: overrides.get(key) } : base.view.get(key)
    };
    return state._getApplyOperationHandler(op.type)(op, readOnly, { system: base.system }, node, readOnly);
}

export async function assertPreparedWrites(t, peer, payload, keys, overrides) {
    const result = await prepareOperation(peer, payload, overrides);
    t.is(result.status, Status.SUCCESS, result.reason);
    t.ok(validChanges(result.changes));
    t.ok(result.changes.every(change => change.type === ChangeType.PUT));
    t.alike(result.changes.map(change => change.key), keys, 'exact write order including repeated keys');
    t.alike(result.changes.at(-1).value, payload, 'last write records the original operation');
    return result.changes;
}
