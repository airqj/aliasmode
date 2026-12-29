/**
 * Public entry point of the RuyiPage Firefox integration for AliasMode.
 *
 * Upstream only imports this module in two thin places: `cli.ts` (launcher
 * wrapping) and `web.ts` (HTTP interception).
 */
export {
  FPFILE,
  META,
  FPFILE_INTERNAL_ONLY_KEYS,
  FPFILE_DEPRECATED_KEYS,
  FPFILE_BOOLEAN_KEYS,
  CANVAS_NOISE_KEYS,
  STALE_GEOLOCATION_KEYS,
  isRuyipageDir,
  readMeta,
  writeMetaAtomic,
  writeFileAtomic,
  disableStaleGeolocation,
  parseFpfile,
  fpfileEntriesToMap,
  normalizeFpfileBooleanValue,
  validateFpfileEntries,
  patchFpfileEntries,
  serializeFpfile,
  normalizeFpfile,
  type FpfileEntry,
  type FpfileValidationResult,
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
  syncRuyipageFirefoxAddons,
  type SyncFirefoxAddonsResult,
} from "./firefox-addons.ts";
export {
  wrapLauncherWithRuyipage,
  needsRuyiRelay,
  effectiveRuyipageProxy,
  removeRuyipageDataDir,
  type RuyipageBidiHooks,
  type RuyipageRunnerHooks,
  type RuyipageLauncherInternals,
} from "./launcher-patch.ts";
export {
  createRuyipageInterceptor,
  injectFirefoxBidiFields,
  decorateBidiResponse,
  interceptAutomationRequest,
  type RuyipageInterceptorDeps,
} from "./api-interceptor.ts";
export {
  cliFlagValue,
  dashboardHostname,
  automationApiHostname,
  configureRuyipagePublicHost,
} from "./cli-host.ts";
export {
  BidiPortRegistry,
  BIDI_PORT_REGISTRY_FILE,
  DEFAULT_BIDI_PORT_RANGE,
  allocatePinnedPort,
  bidiPortRegistryFor,
  bidiWsUrl,
  migrateLegacyBidiPorts,
  resolveBidiPortRange,
  stripCallerDebugPortArgs,
  type BidiPortRange,
} from "./bidi-port-registry.ts";
export {
  PortForwarder,
  RuyipagePortForwards,
  ruyipagePortForwards,
  detectLanIpv4,
  isLocalIpv4,
  isLoopbackHostname,
  normalizePublicHost,
  setRuyipagePublicHost,
  resolveRuyipageForwardTarget,
  rewriteHostHeader,
  rewriteLoopbackWsUrl,
  debugPortFromPayload,
  type PortForwarderOptions,
  type RuyipageForwardTarget,
  type RuyipageForwardEndpoint,
  type EnsureForwardOptions,
} from "./port-forwarder.ts";
export {
  probeRuyipageBidiStatus,
  startBidiFirefoxOwner,
  stopFirefoxOwner,
  type BidiSessionStatus,
  type StartBidiFirefoxOwnerInput,
  type BidiFirefoxOwnerHandle,
} from "./bidi-owner-runtime.ts";
export {
  createRuyipageFpService,
  proxySummary,
  validateWriteCsrf,
  type RuyipageFpService,
  type RuyipageFpServiceDeps,
  type RuyipageProfileListItem,
  type RuyipageFingerprintDetail,
  type RuyipageRegenerateResult,
  type CsrfCheckError,
} from "./fp-service.ts";
export { renderRuyipageFpPage } from "./fp-ui.ts";
export {
  RuyipageBidiOccupiedError,
  RuyipageOwnerLeaseManager,
  getOrCreateOwnerLeaseManager,
  ruyipageOwnerAcquirer,
  type FirefoxOwnerLease,
  type AcquireLeaseOptions,
  type RuyipageOwnerLeaseDeps,
} from "./owner-lease.ts";
