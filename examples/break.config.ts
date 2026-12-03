import type { Scenario } from '../dist/index.js';
// The same reference C is loaded through the package's pinned TypeScript loader.
// @ts-expect-error This executable JavaScript example has no separate declaration file.
import scenario from './reference-c.mjs';
export default scenario as Scenario;
