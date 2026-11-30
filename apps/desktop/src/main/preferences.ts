import { join } from "node:path";
import { VersionedJsonStore } from "@pico/storage";

export interface DesktopPreferences {
  readonly version: 1;
  readonly backgroundMode: boolean;
}

const DEFAULT_PREFERENCES: DesktopPreferences = {
  version: 1,
  backgroundMode: false,
};

export class DesktopPreferencesStore {
  private readonly store: VersionedJsonStore<DesktopPreferences>;

  constructor(userDataPath: string) {
    this.store = new VersionedJsonStore({
      filePath: join(userDataPath, "preferences.json"),
      decode: (value) => {
        if (!isDesktopPreferences(value)) throw new Error("桌面偏好格式无效");
        return value;
      },
      empty: () => DEFAULT_PREFERENCES,
      // Missing and malformed preferences both use the safe foreground-only default.
      onInvalid: "fallback",
    });
  }

  async read(): Promise<DesktopPreferences> {
    return (await this.store.read()).value;
  }

  async write(preferences: DesktopPreferences): Promise<void> {
    await this.store.write(preferences);
  }
}

export function createDesktopPreferences(backgroundMode: boolean): DesktopPreferences {
  return { version: 1, backgroundMode };
}

function isDesktopPreferences(value: unknown): value is DesktopPreferences {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DesktopPreferences>;
  return candidate.version === 1 && typeof candidate.backgroundMode === "boolean";
}
