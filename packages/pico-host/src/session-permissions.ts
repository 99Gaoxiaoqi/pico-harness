import { sessionScopeKey } from "./session-scope.js";
import { SessionPermissionGrants as RuntimeSessionPermissionGrants } from "@pico/runtime/session-permission-policy";
import type { PermissionSessionScope as RuntimePermissionSessionScope } from "@pico/runtime/session-permission-policy";
import type { PermissionMode } from "@pico/pico-host/config/session-settings";

export {
  bypassImmuneSafetyPath,
  formatPermissionSessionScope,
  permissionScopeForCall,
} from "@pico/runtime/session-permission-policy";
export { isSensitiveCredentialPath } from "@pico/runtime/sensitive-path-policy";
export type {
  PermissionAccess,
  PermissionSessionKey,
  PermissionWorkspaceRoots,
} from "@pico/runtime/session-permission-policy";
export type PermissionSessionScope = RuntimePermissionSessionScope;

/** 用 Pico workspace scope 绑定 Runtime 的进程内授权存储。 */
export class SessionPermissionGrants extends RuntimeSessionPermissionGrants {
  constructor() {
    super(sessionScopeKey);
  }
}

export const globalSessionPermissionGrants = new SessionPermissionGrants();

export interface PermissionRuntimeSettings {
  permissionMode: PermissionMode;
  additionalDirectories?: readonly string[];
}
