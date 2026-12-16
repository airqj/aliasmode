/**
 * Public entry point of the RuyiPage Firefox integration for AliasMode.
 *
 * Upstream only imports this module in two thin places: `cli.ts` (launcher
 * wrapping) and `web.ts` (HTTP interception).
 */
export {
  FPFILE,
  META,
  isRuyipageDir,
  readMeta,
  writeMetaAtomic,
  writeFileAtomic,
  disableStaleGeolocation,
  type RuyipageEmulationConfig,
  type RuyipageSidecarMeta,
} from "./meta-store.ts";
export {
  resolveRuyipageFirefoxBinary,
  readFirefoxMajor,
  generateRuyipageFpfileViaPython,
  mergeUserJs,
  syncRuyipageUserJs,
  normalizeRuyipageExtraArgs,
  buildRuyipageLaunchArgs,
  spawnRuyipageFirefox,
  waitForRuyipageBidiReady,
  isRuyipageProcessAlive,
  stopRuyipageProcess,
  canConnectTcp,
  type RuyipageBinary,
} from "./process-runner.ts";
export {
  wrapLauncherWithRuyipage,
  needsRuyiRelay,
  effectiveRuyipageProxy,
  removeRuyipageDataDir,
  type RuyipageRunnerHooks,
  type RuyipageLauncherInternals,
} from "./launcher-patch.ts";
export {
  createRuyipageInterceptor,
  type RuyipageInterceptorDeps,
} from "./api-interceptor.ts";
