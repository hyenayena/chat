/** The host's shared code. The views and what they import run in the yena app too, where there is no host: they must not reach this file (tests/kit-boundary.test.ts). */
export {writeFileAtomic, writeFileAtomicSync} from '../../../../src/kit.js';
