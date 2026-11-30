import { join } from "node:path";
import { VersionedJsonStore } from "@pico/storage";
import { screen, type Rectangle } from "electron";

const DEFAULT_BOUNDS = { width: 1280, height: 820 } as const;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;

interface StoredWindowState {
  readonly version: 1;
  readonly bounds: Rectangle;
  readonly maximized: boolean;
}

export class WindowStateStore {
  private readonly store: VersionedJsonStore<StoredWindowState>;

  constructor(userDataPath: string) {
    this.store = new VersionedJsonStore({
      filePath: join(userDataPath, "window-state.json"),
      decode: (value) => {
        if (!isStoredWindowState(value) || !isVisibleOnAnyDisplay(value.bounds)) {
          throw new Error("窗口状态无效");
        }
        return value;
      },
      empty: () => ({ version: 1, bounds: { x: 0, y: 0, ...DEFAULT_BOUNDS }, maximized: false }),
      // Missing and malformed state both fall back to a safe centered window.
      onInvalid: "fallback",
    });
  }

  async read(): Promise<StoredWindowState> {
    return (await this.store.read()).value;
  }

  async write(state: StoredWindowState): Promise<void> {
    await this.store.write(state);
  }
}

export function createWindowState(bounds: Rectangle, maximized: boolean): StoredWindowState {
  return { version: 1, bounds, maximized };
}

function isStoredWindowState(value: unknown): value is StoredWindowState {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StoredWindowState>;
  return (
    candidate.version === 1 &&
    typeof candidate.maximized === "boolean" &&
    isValidBounds(candidate.bounds)
  );
}

function isValidBounds(value: unknown): value is Rectangle {
  if (typeof value !== "object" || value === null) return false;
  const bounds = value as Partial<Rectangle>;
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    (bounds.width ?? 0) >= MIN_WIDTH &&
    (bounds.height ?? 0) >= MIN_HEIGHT
  );
}

function isVisibleOnAnyDisplay(bounds: Rectangle): boolean {
  return screen
    .getAllDisplays()
    .some(({ workArea }) => intersectionArea(bounds, workArea) >= 10_000);
}

function intersectionArea(left: Rectangle, right: Rectangle): number {
  const width = Math.max(
    0,
    Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x),
  );
  const height = Math.max(
    0,
    Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y),
  );
  return width * height;
}
