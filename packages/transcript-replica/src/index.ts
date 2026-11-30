// Root stays browser/mobile-safe (replica only). Transcript projection/event-state
// modules depend on Core runtime validators and are exposed as explicit subpaths for
// the daemon/CLI, not for the mobile bundle graph.
export * from "./replica.js";
