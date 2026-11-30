/** Shared keybinding schema for CLI/TUI configuration. */
import { isRecord } from "./json.js";
export const KEYBINDING_CONTEXTS = [
  "Global",
  "Chat",
  "Autocomplete",
  "Confirmation",
  "Transcript",
] as const;

export type KeybindingContext = (typeof KEYBINDING_CONTEXTS)[number];

export const KEYBINDING_ACTIONS = [
  "app:interrupt",
  "app:exit",
  "app:redraw",
  "cursor:start",
  "cursor:end",
  "cursor:left",
  "cursor:right",
  "edit:clearBeforeCursor",
  "edit:deletePreviousWord",
  "input:submit",
  "input:newline",
  "history:previous",
  "history:next",
  "suggestion:accept",
  "suggestion:previous",
  "suggestion:next",
  "suggestion:dismiss",
  "confirmation:accept",
  "confirmation:cancel",
  "transcript:exit",
  "transcript:toggleShowAll",
] as const;

export type KeybindingAction = (typeof KEYBINDING_ACTIONS)[number];
export type CommandKeybinding = `command:/${string}`;
export type KeybindingValue = KeybindingAction | CommandKeybinding | null;
export type KeybindingMap = Partial<Record<KeybindingContext, Record<string, KeybindingValue>>>;

const KEYBINDING_CONTEXT_SET: ReadonlySet<string> = new Set(KEYBINDING_CONTEXTS);
const KEYBINDING_ACTION_SET: ReadonlySet<string> = new Set(KEYBINDING_ACTIONS);

/**
 * Pure parser for a user-provided keybinding object. Throws with the offending
 * field path so configuration surfaces can attach their own file path.
 */
export function parseKeybindingMap(value: unknown): KeybindingMap {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new Error("keybindings must be an object");
  }

  const keybindings: KeybindingMap = {};
  for (const [rawContext, rawBindings] of Object.entries(value)) {
    if (!KEYBINDING_CONTEXT_SET.has(rawContext)) {
      throw new Error(`keybindings.${rawContext} is not a known context`);
    }
    if (!isRecord(rawBindings)) {
      throw new Error(`keybindings.${rawContext} must be an object`);
    }

    const bindings: Record<string, KeybindingValue> = {};
    for (const [rawKey, rawBinding] of Object.entries(rawBindings)) {
      const key = rawKey.trim().toLowerCase();
      const fieldPath = `keybindings.${rawContext}.${rawKey}`;
      if (key.length === 0) {
        throw new Error(`${fieldPath} key must not be empty`);
      }
      if (Object.hasOwn(bindings, key)) {
        throw new Error(`${fieldPath} duplicates normalized key ${key}`);
      }
      if (!isKeybindingValue(rawBinding)) {
        throw new Error(`${fieldPath} must be an action, command:/..., or null`);
      }
      bindings[key] = rawBinding;
    }
    keybindings[rawContext as KeybindingContext] = bindings;
  }
  return keybindings;
}

function isKeybindingValue(value: unknown): value is KeybindingValue {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  return KEYBINDING_ACTION_SET.has(value) || /^command:\/.+/u.test(value);
}
