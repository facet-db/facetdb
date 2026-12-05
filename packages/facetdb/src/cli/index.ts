/**
 * The CLI module's door for the rest of this package: what the example runs in `src/e2e/` drive the
 * program through, as `main.ts` runs it. The `facetdb` command itself starts at `main.ts`; nothing
 * here is published.
 */
export { COMMANDS } from "./commands/index.ts";
export { EXAMPLE_ENGINES, type ExampleEngine } from "./examples.ts";
export { type ProcessSystem, processDeps } from "./main.ts";
export { type CapturedRun, runInProcess } from "./program.ts";
