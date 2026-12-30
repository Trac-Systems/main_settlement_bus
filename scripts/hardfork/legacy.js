import { ForkExecutor } from '../../src/core/hardfork/ForkExecutor.js';
import HF001 from '../../src/core/hardfork/forks/HF001.js';

const bridge = new ForkExecutor(HF001);

export const createForkPlan = bridge.createPlan.bind(bridge);
export const signForkPlan = bridge.signPlan.bind(bridge);
export const legacyForkHandler = bridge.wrapApply.bind(bridge);
