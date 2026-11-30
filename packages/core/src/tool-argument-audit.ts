import { MAX_TOOL_ARGUMENT_AUDIT_BYTES } from "./tool-recovery-contract.js";

export { MAX_TOOL_ARGUMENT_AUDIT_BYTES };
const REDACTED = "[REDACTED]";
/** @process-local-cache 已审计拒绝的 Error 对象标记；Error 实例仅存在于当前进程。 */
const auditRefusals = new WeakSet<Error>();

/** Only this deterministic, pre-storage audit may mint a dispatch refusal. */
class ToolArgumentAuditRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolArgumentAuditRefusal";
    auditRefusals.add(this);
  }
}

export function isToolArgumentAuditRefusal(error: unknown): error is Error {
  return error instanceof Error && auditRefusals.has(error);
}

function sensitiveField(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return /^(?:password|passwd|pwd|secret|token|authorization|proxyauthorization|cookie|setcookie|credential|credentials|apikey|privatekey|clientsecret|accesskey|secretaccesskey|sessionkey|accesstoken|refreshtoken|authtoken|bearertoken)$/.test(
    normalized,
  );
}

/** Scan already-valid JSON before trusting its lossy JSON.parse representation. */
function assertNoDuplicateJsonKeys(source: string): void {
  const containers: (Set<string> | undefined)[] = [];
  let stringToken = "";
  // Quoted strings are consumed whole, so punctuation inside values is inert.
  for (const match of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]:]/g)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      containers.push(token === "{" ? new Set<string>() : undefined);
      if (containers.length > 129)
        throw new ToolArgumentAuditRefusal("Tool arguments exceed the durable audit nesting limit");
    } else if (token === "}" || token === "]") {
      containers.pop();
    } else if (token === ":") {
      // In valid JSON only object keys are followed by a colon. Decode escapes
      // before comparing, including keys such as password and pa\u0073sword.
      const keys = containers.at(-1)!;
      const key = JSON.parse(stringToken) as string;
      if (keys.has(key))
        throw new ToolArgumentAuditRefusal("Tool arguments contain duplicate JSON keys");
      keys.add(key);
    } else {
      stringToken = token;
    }
  }
}

/** Redact a separate JSON audit; the caller retains the untouched execution arguments. */
export function buildToolArgumentAudit(
  argumentsJson: string,
  redactionSecrets: readonly string[] = [],
): { argumentsJson: string; argumentsRedacted: boolean } {
  if (Buffer.byteLength(argumentsJson, "utf8") > MAX_TOOL_ARGUMENT_AUDIT_BYTES) {
    throw new ToolArgumentAuditRefusal("Tool arguments exceed the 1 MiB durable audit limit");
  }
  const secrets = [...new Set(redactionSecrets)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  let redacted = false;
  const redactLiteral = (value: string): string => {
    let output = value;
    for (const secret of secrets) output = output.replaceAll(secret, REDACTED);
    if (output !== value) redacted = true;
    return output;
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > 128)
      throw new ToolArgumentAuditRefusal("Tool arguments exceed the durable audit nesting limit");
    if (typeof value === "string") {
      // Tools may carry JSON inside a string (e.g. request bodies). Inspect it
      // before literal replacement so escaped secrets and sensitive keys survive decoding.
      let embedded: unknown;
      try {
        embedded = JSON.parse(value);
      } catch {
        return redactLiteral(value);
      }
      // Keep this outside the parse catch: ambiguous embedded JSON must reject
      // the call, not fall back to persisting its unredacted source string.
      assertNoDuplicateJsonKeys(value);
      if ((typeof embedded === "object" && embedded !== null) || typeof embedded === "string") {
        const transformed = visit(embedded, depth + 1);
        if (JSON.stringify(transformed) !== JSON.stringify(embedded)) {
          redacted = true;
          return redactLiteral(JSON.stringify(transformed));
        }
      }
      return redactLiteral(value);
    }
    if (Array.isArray(value)) return value.map((entry) => visit(entry, depth + 1));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
          if (sensitiveField(key)) {
            if (entry !== REDACTED) redacted = true;
            return [redactLiteral(key), REDACTED];
          }
          return [redactLiteral(key), visit(entry, depth + 1)];
        }),
      );
    }
    return value;
  };
  const parsed: unknown = JSON.parse(argumentsJson);
  assertNoDuplicateJsonKeys(argumentsJson);
  const audited = visit(parsed, 0);
  const auditJson = redacted ? JSON.stringify(audited) : argumentsJson;
  if (Buffer.byteLength(auditJson, "utf8") > MAX_TOOL_ARGUMENT_AUDIT_BYTES) {
    throw new ToolArgumentAuditRefusal(
      "Redacted tool arguments exceed the 1 MiB durable audit limit",
    );
  }
  return { argumentsJson: auditJson, argumentsRedacted: redacted };
}
