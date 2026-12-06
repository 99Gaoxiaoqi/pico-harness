import { redactSensitiveText } from "@pico/runtime";
import { memoryTextContainsSecret } from "@pico/runtime/atomic-memory/extraction-evidence";

const MASK = "[REDACTED]";

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)? PRIVATE KEY-----|$)/gu;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu;
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const CONNECTION_STRING_RE = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/giu;
const CONNECTION_STRING_TEST_RE = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/iu;
const HIGH_ENTROPY_CANDIDATE_RE = /[A-Za-z0-9+/=_-]{20,}/gu;

/**
 * Removes credential-shaped material from recalled memory content before it can
 * enter a reference block, a block hash, the model context or a tool result.
 * Composes the shared runtime redactor so labelled credentials stay in one place.
 */
export function redactMemoryContent(text: string): string {
  if (!text) return text;
  let redacted = redactSensitiveText(text);
  redacted = redacted.replace(PRIVATE_KEY_BLOCK_RE, MASK);
  redacted = redacted.replace(JWT_RE, MASK);
  redacted = redacted.replace(KNOWN_TOKEN_RE, MASK);
  redacted = redacted.replace(BEARER_RE, `$1${MASK}`);
  redacted = redacted.replace(CONNECTION_STRING_RE, `$1${MASK}$3`);
  redacted = redacted.replace(HIGH_ENTROPY_CANDIDATE_RE, (token) =>
    isHighEntropySecret(token) ? MASK : token,
  );
  return redacted;
}

/**
 * A query that already looks like a credential must never reach the memory index:
 * prefix/content search would otherwise become a character-by-character oracle.
 */
export function isCredentialShapedQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (memoryTextContainsSecret(trimmed)) return true;
  if (
    /\b(?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|client[-_]?secret|token|secret|password|passwd|authorization)\s*[:=]/iu.test(
      trimmed,
    )
  )
    return true;
  if (/\b(?:password|passwd)\b/iu.test(trimmed)) return true;
  if (/\bBearer\s+\S{8,}/iu.test(trimmed)) return true;
  if (/\b(?:sk-|ghp_|github_pat_|glpat-|AKIA|xox[baprs]-)/u.test(trimmed)) return true;
  if (/-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/iu.test(trimmed)) return true;
  if (CONNECTION_STRING_TEST_RE.test(trimmed)) return true;
  return hasHighEntropyToken(trimmed);
}

function hasHighEntropyToken(text: string): boolean {
  for (const match of text.matchAll(HIGH_ENTROPY_CANDIDATE_RE)) {
    if (isHighEntropySecret(match[0])) return true;
  }
  return false;
}

function isHighEntropySecret(token: string): boolean {
  if (token.length < 20 || token.length > 512) return false;
  if (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token)) return false;
  const mixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  const symbol = /[/+=_-]/.test(token);
  if (!mixedCase && !symbol) return false;
  if (new Set(token).size < 16) return false;
  return shannonEntropy(token) >= 3.5;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}
