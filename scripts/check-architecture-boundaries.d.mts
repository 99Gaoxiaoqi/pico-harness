export interface ArchitectureBoundaryViolation {
  readonly rule: string;
  readonly source: string;
  readonly target: string;
  readonly specifier: string;
}

export interface ArchitectureBoundaryScanOptions {
  readonly repositoryRoot?: string;
}

export interface ArchitectureBoundaryException {
  readonly taskId: string;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly specifiers: readonly string[];
}

export interface BoundaryExceptionMatch extends ArchitectureBoundaryException {
  readonly source: string;
  readonly specifier: string;
}

export interface WorkspacePackageBoundaryScanOptions extends ArchitectureBoundaryScanOptions {
  readonly boundaryExceptions?: readonly ArchitectureBoundaryException[];
  readonly matchedExceptions?: BoundaryExceptionMatch[];
}

export interface ValueCycleException {
  readonly taskId: string;
  readonly reason: string;
  readonly members: readonly string[];
}

export interface TypeScriptValueImportCycleScanOptions extends ArchitectureBoundaryScanOptions {
  readonly cycleExceptions?: readonly ValueCycleException[];
  readonly matchedExceptions?: ValueCycleException[];
}

export interface TimeoutPrimitiveScanOptions extends ArchitectureBoundaryScanOptions {
  readonly whitelist?: ReadonlyMap<string, string>;
}

export function resolveWorkspaceSpecifier(
  specifier: string,
  options?: ArchitectureBoundaryScanOptions,
): string | undefined;

export function scanArchitectureBoundaries(
  options?: ArchitectureBoundaryScanOptions,
): ArchitectureBoundaryViolation[];

export function scanRootSourceLayout(
  options?: ArchitectureBoundaryScanOptions,
): Omit<ArchitectureBoundaryViolation, "specifier">[];

export function scanWorkspacePackageBoundaries(
  options?: WorkspacePackageBoundaryScanOptions,
): ArchitectureBoundaryViolation[];

export function scanBoundaryExceptionIntegrity(
  options?: WorkspacePackageBoundaryScanOptions,
): ArchitectureBoundaryViolation[];

export function scanTypeScriptValueImportCycles(
  options?: TypeScriptValueImportCycleScanOptions,
): ArchitectureBoundaryViolation[];

export function scanValueCycleExceptionIntegrity(
  options?: Pick<TypeScriptValueImportCycleScanOptions, "cycleExceptions" | "matchedExceptions">,
): ArchitectureBoundaryViolation[];

export function scanCrossCuttingDefinitions(
  options?: ArchitectureBoundaryScanOptions,
): ArchitectureBoundaryViolation[];

export function scanHandwrittenTimeoutPrimitives(
  options?: TimeoutPrimitiveScanOptions,
): ArchitectureBoundaryViolation[];

export function scanCanonicalPrimitiveRedefinitions(
  options?: ArchitectureBoundaryScanOptions,
): ArchitectureBoundaryViolation[];

export function scanExperienceDomainOwnership(
  options?: ArchitectureBoundaryScanOptions,
): Omit<ArchitectureBoundaryViolation, "specifier">[];
