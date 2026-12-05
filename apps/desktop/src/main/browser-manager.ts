import { session, type BrowserWindow, type Session, WebContentsView } from "electron";
import { errorMessage } from "@pico/core/errors";
import { mainLogger } from "./logging.js";
import type {
  DesktopBrowserElementResult,
  DesktopBrowserRect,
  DesktopBrowserState,
} from "../preload/contract.js";
import {
  BrowserAgentOperationFence,
  type BrowserAgentOperationToken,
  BrowserSessionCloseFence,
  browserNavigationKeepsAgentOrigin,
  commitBrowserRevocations,
  guardBrowserNavigation,
  normalizeActiveBrowserViewport,
  normalizeBrowserAddress,
  PersistentBrowserViewportGenerationAuthority,
  persistBrowserNavigationForCurrentEntry,
  replaceVisibleBrowserEntry,
} from "./browser-logic.js";
import { executeBrowserElementAction } from "./browser-element-action.js";
import { BrowserUrlStore } from "./browser-url-store.js";

export const PICO_BROWSER_PARTITION = "persist:pico-browser";

/** @process-local-cache 已注入安全守卫的 BrowserWindow Session；随窗口/进程销毁。 */
const guardedSessions = new WeakSet<Session>();

export interface EmbeddedBrowserAuthority {
  acquireViewport(sessionId: string): Promise<number>;
  isVisibleGeneration(sessionId: string, generation: number): boolean;
  setActiveSession(sessionId: string | null): void;
  setViewport(
    sessionId: string,
    rect: DesktopBrowserRect | null,
    generation: number,
  ): DesktopBrowserState;
  navigate(
    sessionId: string,
    address: string,
    token?: BrowserAgentOperationToken,
  ): Promise<DesktopBrowserState>;
  back(sessionId: string): DesktopBrowserState;
  forward(sessionId: string): DesktopBrowserState;
  reload(sessionId: string): DesktopBrowserState;
  stop(sessionId: string): DesktopBrowserState;
  getState(sessionId: string): DesktopBrowserState | null;
  /** Pins model-driven operations to one previously approved HTTP origin. */
  guardAgentOrigin(
    sessionId: string,
    expectedOrigin: string,
    targetUrl?: string,
  ): BrowserAgentOperationToken;
  withUserAction<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T>;
  clearPage(sessionId: string): Promise<DesktopBrowserState>;
  click(
    sessionId: string,
    selector: string,
    token?: BrowserAgentOperationToken,
    nth?: number,
  ): Promise<DesktopBrowserElementResult>;
  type(
    sessionId: string,
    selector: string,
    text: string,
    clear: boolean,
    token?: BrowserAgentOperationToken,
    nth?: number,
  ): Promise<DesktopBrowserElementResult>;
  close(sessionId: string): Promise<void>;
  clearData(): Promise<void>;
  dispose(): Promise<void>;
}

interface BrowserEntry {
  readonly view: WebContentsView;
  generation: number;
  visible: boolean;
  /** Bumped by every accepted top-level navigation (any origin). */
  navigationEpoch: number;
  readonly agentOperations: BrowserAgentOperationFence;
}

export function createEmbeddedBrowserAuthority(options: {
  readonly getWindow: () => BrowserWindow | undefined;
  readonly onState: (state: DesktopBrowserState) => void;
  readonly onRevoke?: (sessionId: string, generation: number) => Promise<void>;
  readonly userDataPath: string;
}): EmbeddedBrowserAuthority {
  const entries = new Map<string, BrowserEntry>();
  const urlStore = new BrowserUrlStore(options.userDataPath, {
    onError: (error) =>
      mainLogger.error({ err: errorMessage(error) }, "Pico browser URL persistence failed"),
  });
  const viewportGenerations = new PersistentBrowserViewportGenerationAuthority(urlStore);
  const closeFence = new BrowserSessionCloseFence();
  let activeSessionId: string | null = null;

  const requireWindow = (): BrowserWindow => {
    const window = options.getWindow();
    if (!window || window.isDestroyed()) throw new Error("Pico 主窗口尚未就绪");
    return window;
  };

  const stateOf = (sessionId: string, entry: BrowserEntry): DesktopBrowserState => {
    const contents = entry.view.webContents;
    const url = contents.isDestroyed() ? "" : contents.getURL();
    return {
      sessionId,
      url,
      title: contents.isDestroyed() ? "" : contents.getTitle(),
      canGoBack: !contents.isDestroyed() && contents.navigationHistory.canGoBack(),
      canGoForward: !contents.isDestroyed() && contents.navigationHistory.canGoForward(),
      loading: !contents.isDestroyed() && contents.isLoading(),
      secure: url.startsWith("https://"),
      hasPage: url.length > 0 && !url.startsWith("about:"),
      visible: entry.visible && activeSessionId === sessionId,
      generation: entry.generation,
    };
  };

  const emptyState = (sessionId: string, generation: number): DesktopBrowserState => ({
    sessionId,
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    secure: false,
    hasPage: false,
    visible: false,
    generation,
  });

  const emit = (sessionId: string, entry: BrowserEntry): DesktopBrowserState => {
    const state = stateOf(sessionId, entry);
    options.onState(state);
    return state;
  };

  const installPartitionGuards = (target: Session): void => {
    if (guardedSessions.has(target)) return;
    guardedSessions.add(target);
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    target.on("will-download", (event) => event.preventDefault());
  };

  const getOrCreate = (sessionId: string): BrowserEntry => {
    const existing = entries.get(sessionId);
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    if (existing) entries.delete(sessionId);
    const window = requireWindow();
    const view = new WebContentsView({
      webPreferences: {
        partition: PICO_BROWSER_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    const entry: BrowserEntry = {
      view,
      generation: viewportGenerations.current(sessionId),
      visible: false,
      navigationEpoch: 0,
      agentOperations: new BrowserAgentOperationFence(),
    };
    entries.set(sessionId, entry);
    window.contentView.addChildView(view);
    view.setVisible(false);
    view.webContents.setBackgroundThrottling(true);
    installPartitionGuards(view.webContents.session);
    const refresh = (): void => {
      if (entries.get(sessionId) === entry && !view.webContents.isDestroyed())
        emit(sessionId, entry);
    };
    view.webContents.on("did-start-loading", refresh);
    view.webContents.on("did-stop-loading", refresh);
    const persistNavigation = (url: string, isMainFrame: boolean): void => {
      persistBrowserNavigationForCurrentEntry({
        entry,
        currentEntry: () => entries.get(sessionId),
        url,
        isMainFrame,
        persist: (normalized) => urlStore.set(sessionId, normalized),
        refresh,
      });
    };
    view.webContents.on("did-navigate", (_event, url) => {
      entry.agentOperations.pageChanged();
      persistNavigation(url, true);
    });
    view.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame) entry.agentOperations.pageChanged();
      persistNavigation(url, isMainFrame);
    });
    view.webContents.on("page-title-updated", refresh);
    view.webContents.on("did-fail-load", refresh);
    // Top-level navigation stays user-visible. A cross-origin hop ends the model's
    // origin authorization instead of being blocked: the next model action must be
    // approved for the new origin. This keeps search-result clicks and redirects working.
    const acceptTopLevelNavigation = (event: { preventDefault(): void }, url: string): void => {
      if (!guardBrowserNavigation(event, url)) return;
      entry.navigationEpoch++;
      if (browserNavigationKeepsAgentOrigin(url, entry.agentOperations.origin)) {
        entry.agentOperations.pageChanged();
      } else {
        entry.agentOperations.revoke();
      }
    };
    view.webContents.setWindowOpenHandler(({ url }) => {
      const navigable = normalizeBrowserAddress(url);
      if (navigable) {
        if (!browserNavigationKeepsAgentOrigin(navigable, entry.agentOperations.origin)) {
          entry.agentOperations.revoke();
        }
        void view.webContents.loadURL(navigable).catch(() => undefined);
      }
      return { action: "deny" };
    });
    view.webContents.on("will-navigate", acceptTopLevelNavigation);
    view.webContents.on("will-redirect", acceptTopLevelNavigation);
    const restoredUrl = urlStore.get(sessionId);
    if (restoredUrl) void view.webContents.loadURL(restoredUrl).catch(() => undefined);
    return entry;
  };

  const destroyEntry = (sessionId: string, entry: BrowserEntry): void => {
    entry.agentOperations.revoke();
    entries.delete(sessionId);
    const window = options.getWindow();
    if (window && !window.isDestroyed()) window.contentView.removeChildView(entry.view);
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
  };

  const requireVisible = (sessionId: string): BrowserEntry => {
    const entry = entries.get(sessionId);
    if (activeSessionId !== sessionId || !entry?.visible) {
      throw new Error("浏览器会话当前不可见");
    }
    return entry;
  };

  const hide = (sessionId: string, entry: BrowserEntry): void => {
    entry.agentOperations.pageChanged();
    entry.visible = false;
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.setBackgroundThrottling(true);
    entry.view.setVisible(false);
    emit(sessionId, entry);
  };

  const authority: EmbeddedBrowserAuthority = {
    acquireViewport(sessionId) {
      closeFence.assertAvailable(sessionId);
      return viewportGenerations.acquire(sessionId);
    },

    isVisibleGeneration(sessionId, generation) {
      const entry = entries.get(sessionId);
      return Boolean(
        viewportGenerations.accept(sessionId, generation) &&
        activeSessionId === sessionId &&
        entry?.visible &&
        !entry.view.webContents.isDestroyed() &&
        entry.generation === generation,
      );
    },

    setActiveSession(sessionId) {
      activeSessionId = sessionId;
      for (const [id, entry] of entries) {
        if (id !== sessionId) hide(id, entry);
      }
    },

    setViewport(sessionId, rect, generation) {
      if (closeFence.isClosing(sessionId)) {
        return emptyState(sessionId, viewportGenerations.current(sessionId));
      }
      const existing = entries.get(sessionId);
      const currentGeneration = viewportGenerations.current(sessionId);
      if (!viewportGenerations.accept(sessionId, generation)) {
        return existing ? stateOf(sessionId, existing) : emptyState(sessionId, currentGeneration);
      }
      const bounds = normalizeActiveBrowserViewport(rect, activeSessionId === sessionId);
      if (!bounds) {
        if (!existing) return emptyState(sessionId, generation);
        existing.generation = generation;
        hide(sessionId, existing);
        return stateOf(sessionId, existing);
      }
      const entry = existing ?? getOrCreate(sessionId);
      entry.generation = generation;
      entry.visible = true;
      entry.view.setBounds(bounds);
      entry.view.setVisible(true);
      if (!entry.view.webContents.isDestroyed())
        entry.view.webContents.setBackgroundThrottling(false);
      return emit(sessionId, entry);
    },

    async navigate(sessionId, address, token) {
      const url = normalizeBrowserAddress(address);
      if (!url) throw new Error("仅允许打开 HTTP 或 HTTPS 地址");
      const entry = requireVisible(sessionId);
      const release = token ? entry.agentOperations.enterNavigation(token, url) : () => undefined;
      try {
        await entry.view.webContents.loadURL(url);
        return emit(sessionId, entry);
      } finally {
        release();
      }
    },

    back(sessionId) {
      const entry = requireVisible(sessionId);
      if (entry.view.webContents.navigationHistory.canGoBack()) {
        entry.view.webContents.navigationHistory.goBack();
      }
      return emit(sessionId, entry);
    },

    forward(sessionId) {
      const entry = requireVisible(sessionId);
      if (entry.view.webContents.navigationHistory.canGoForward()) {
        entry.view.webContents.navigationHistory.goForward();
      }
      return emit(sessionId, entry);
    },

    reload(sessionId) {
      const entry = requireVisible(sessionId);
      entry.view.webContents.reload();
      return emit(sessionId, entry);
    },

    stop(sessionId) {
      const entry = requireVisible(sessionId);
      entry.view.webContents.stop();
      return emit(sessionId, entry);
    },

    getState(sessionId) {
      const entry = entries.get(sessionId);
      return entry ? stateOf(sessionId, entry) : null;
    },

    guardAgentOrigin(sessionId, expectedOrigin, targetUrl) {
      const entry = requireVisible(sessionId);
      if (httpOrigin(expectedOrigin) !== expectedOrigin) {
        throw new Error("浏览器模型操作缺少有效的 HTTP origin 授权");
      }
      const actualOrigin = httpOrigin(entry.view.webContents.getURL());
      if (targetUrl) {
        const normalizedTarget = normalizeBrowserAddress(targetUrl);
        if (!normalizedTarget || httpOrigin(normalizedTarget) !== expectedOrigin) {
          throw new Error("浏览器导航目标与已批准的 origin 不符");
        }
      } else if (actualOrigin !== expectedOrigin) {
        throw new Error("浏览器页面已切换到未批准的 origin，请重新请求授权");
      }
      return entry.agentOperations.begin(expectedOrigin);
    },

    async withUserAction(sessionId, operation) {
      const entry = entries.get(sessionId);
      return entry ? entry.agentOperations.runUserAction(operation) : operation();
    },

    async clearPage(sessionId) {
      return authority.withUserAction(sessionId, async () => {
        const entry = requireVisible(sessionId);
        const deletionRevision = urlStore.delete(sessionId);
        const replacement = replaceVisibleBrowserEntry({
          current: entry,
          generation: (current) => current.generation,
          bounds: (current) => current.view.getBounds(),
          destroy: (current) => destroyEntry(sessionId, current),
          create: () => getOrCreate(sessionId),
          show: (current, bounds, generation) => {
            current.generation = generation;
            current.visible = true;
            current.view.setBounds(bounds);
            current.view.setVisible(true);
            if (!current.view.webContents.isDestroyed()) {
              current.view.webContents.setBackgroundThrottling(false);
            }
          },
        });
        const state = emit(sessionId, replacement);
        if (deletionRevision !== undefined) await urlStore.flushThrough(deletionRevision);
        return state;
      });
    },

    async click(sessionId, selector, token, nth) {
      const entry = requireVisible(sessionId);
      const startNavigationEpoch = entry.navigationEpoch;
      const navigatedDuringAction = (): boolean =>
        entry.navigationEpoch !== startNavigationEpoch &&
        entries.get(sessionId) === entry &&
        entry.visible &&
        activeSessionId === sessionId;
      const assertCurrent = () => {
        if (entries.get(sessionId) !== entry || !entry.visible || activeSessionId !== sessionId) {
          throw new Error("浏览器模型操作期间页面已关闭或隐藏");
        }
        if (token) entry.agentOperations.assert(token, entry.view.webContents.getURL());
      };
      const release = token
        ? entry.agentOperations.enter(token, entry.view.webContents.getURL())
        : () => undefined;
      try {
        const tagName = await executeBrowserElementAction(
          entry.view.webContents.debugger,
          selector,
          { kind: "click", ...(nth === undefined ? {} : { nth }) },
          assertCurrent,
        );
        return { state: emit(sessionId, entry), selector, tagName };
      } catch (error) {
        if (navigatedDuringAction())
          return { state: emit(sessionId, entry), selector, tagName: "" };
        throw error;
      } finally {
        release();
      }
    },

    async type(sessionId, selector, text, clear, token, nth) {
      const entry = requireVisible(sessionId);
      const startNavigationEpoch = entry.navigationEpoch;
      const navigatedDuringAction = (): boolean =>
        entry.navigationEpoch !== startNavigationEpoch &&
        entries.get(sessionId) === entry &&
        entry.visible &&
        activeSessionId === sessionId;
      const assertCurrent = () => {
        if (entries.get(sessionId) !== entry || !entry.visible || activeSessionId !== sessionId) {
          throw new Error("浏览器模型操作期间页面已关闭或隐藏");
        }
        if (token) entry.agentOperations.assert(token, entry.view.webContents.getURL());
      };
      const release = token
        ? entry.agentOperations.enter(token, entry.view.webContents.getURL())
        : () => undefined;
      try {
        const tagName = await executeBrowserElementAction(
          entry.view.webContents.debugger,
          selector,
          { kind: "type", text, clear, ...(nth === undefined ? {} : { nth }) },
          assertCurrent,
        );
        return { state: emit(sessionId, entry), selector, tagName };
      } catch (error) {
        if (navigatedDuringAction())
          return { state: emit(sessionId, entry), selector, tagName: "" };
        throw error;
      } finally {
        release();
      }
    },

    async close(sessionId) {
      await closeFence.run(sessionId, async () => {
        await authority.withUserAction(sessionId, async () => {
          const entry = entries.get(sessionId);
          if (entry) destroyEntry(sessionId, entry);
          const revocation = viewportGenerations.revoke(sessionId, { deleteUrl: true });
          options.onState(emptyState(sessionId, revocation.generation));
          await commitBrowserRevocations(
            revocation.persistence,
            [{ sessionId, generation: revocation.generation }],
            options.onRevoke,
          );
        });
      });
    },

    async clearData() {
      await session.fromPartition(PICO_BROWSER_PARTITION).clearStorageData();
    },

    async dispose() {
      await Promise.all(
        [...entries].map(([sessionId, entry]) =>
          authority.withUserAction(sessionId, () => {
            if (entries.get(sessionId) === entry) destroyEntry(sessionId, entry);
          }),
        ),
      );
      const revoked = viewportGenerations.revokeAll();
      await commitBrowserRevocations(revoked.persistence, revoked.revocations, options.onRevoke);
      viewportGenerations.clear();
    },
  };
  return authority;
}

function httpOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
