import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPreviewRuntime, previewLabel } from "./browserPreview";

/**
 * 运行期分流（ADR-0226）：桌面窗口走 Tauri IPC；OBS 浏览器源走本地只读服务的桥；
 * 纯浏览器预览（无 Tauri internals 且非 OBS）走 `browserPreview.ts` 的本地模拟桥。
 *
 * 只有 `obs.html` 会在页面里先置 `window.__SPH_OBS__ = true`。桥是动态 import 的，
 * 桌面端不会把 OBS / 预览代码拉进启动路径。`invoke` / `listen` 的形状与 Tauri 一致，
 * `api.ts` 与 `HudApp.vue` 只换 import 来源。
 */
export type UnlistenFn = () => void;

type ObsBridge = typeof import("./obs/bridge");
type PreviewBridge = typeof import("./browserPreview");

let bridgePromise: Promise<ObsBridge> | null = null;
let previewPromise: Promise<PreviewBridge> | null = null;

/** 当前页面是不是 OBS 浏览器源（`obs.html` 先置的标记）。 */
export function isObsRuntime(): boolean {
  return (window as unknown as { __SPH_OBS__?: boolean }).__SPH_OBS__ === true;
}

const isObs = isObsRuntime;

function obsBridge(): Promise<ObsBridge> {
  return (bridgePromise ??= import("./obs/bridge"));
}

function previewBridge(): Promise<PreviewBridge> {
  return (previewPromise ??= import("./browserPreview"));
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isObs()) return (await obsBridge()).obsInvoke<T>(cmd, args);
  if (isPreviewRuntime()) return (await previewBridge()).previewInvoke<T>(cmd, args);
  return tauriInvoke<T>(cmd, args);
}

export async function listen<T>(
  event: string,
  handler: (e: { payload: T }) => void,
): Promise<UnlistenFn> {
  if (isObs()) return (await obsBridge()).obsListen<T>(event, handler);
  if (isPreviewRuntime()) return (await previewBridge()).previewListen<T>(event, handler);
  return tauriListen<T>(event, handler);
}

/** 当前窗口 label（OBS 页面按实况窗 `hud` 算；纯浏览器预览取 URL `?window=` 参数）。 */
export function currentWindowLabel(): string {
  if (isObs()) return "hud";
  if (isPreviewRuntime()) return previewLabel();
  return getCurrentWindow().label;
}
