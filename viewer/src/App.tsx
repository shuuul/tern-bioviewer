import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MolStudio } from "@molstudio/core";
import { StudioWorkspace, type StudioWorkspaceHandle, type WorkspaceTabSpec } from "@molstudio/react";
import { useTheme } from "./hooks/useTheme";
import {
  createHostFileProvider,
  loadFileIntoStudio,
  pollNextFiles,
  reportPreview,
  saveFile,
  type QueuedFile,
} from "./services/preview";
import { createStudioOptions } from "./services/studioEngines";
import { apiFetch, apiUrl, VIEWER_ID } from "./shared/token";

const HEARTBEAT_MS = 20_000;
const SHUTDOWN_DELAY_MS = 3_000;

interface WebKitGestureEvent extends Event {
  readonly scale?: number;
  readonly rotation?: number;
  readonly clientX?: number;
  readonly clientY?: number;
}

function findCanvasTarget(
  target: EventTarget | null,
  clientX?: number,
  clientY?: number,
): HTMLCanvasElement | null {
  if (target instanceof HTMLCanvasElement) return target;
  if (typeof clientX === "number" && typeof clientY === "number") {
    const hit = document.elementFromPoint(clientX, clientY);
    if (hit instanceof HTMLCanvasElement) return hit;
  }
  return null;
}

export function App() {
  const theme = useTheme();
  const [customColors, setCustomColors] = useState<string[]>([]);
  const [loadingStatus, setLoadingStatus] = useState<string | null>(
    VIEWER_ID ? null : "Starting BioViewer…",
  );
  const studioOptions = useMemo(() => createStudioOptions(), []);
  const fileProvider = useMemo(() => createHostFileProvider(), []);
  const workspaceRef = useRef<StudioWorkspaceHandle>(null);

  // Active MolStudio instance (the active tab in <StudioWorkspace>). Incoming
  // files from Tern always load into whichever BioViewer tab is currently active.
  const activeStudioRef = useRef<MolStudio | null>(null);
  const activeTabRef = useRef<WorkspaceTabSpec | null>(null);
  const studioReadyWaitersRef = useRef<Array<(studio: MolStudio) => void>>([]);
  const loadChainRef = useRef<Promise<void>>(Promise.resolve());
  const singleFileLoadedRef = useRef(false);

  const waitForActiveStudio = useCallback((): Promise<MolStudio> => {
    if (activeStudioRef.current) return Promise.resolve(activeStudioRef.current);
    return new Promise((resolve) => {
      studioReadyWaitersRef.current.push(resolve);
    });
  }, []);

  const notifyStudioReady = useCallback((studio: MolStudio) => {
    activeStudioRef.current = studio;
    const waiters = studioReadyWaitersRef.current.splice(0);
    for (const resolve of waiters) resolve(studio);
  }, []);

  const enqueueLoad = useCallback(
    (fileEndpoint: string, fallbackTitle?: string) => {
      loadChainRef.current = loadChainRef.current.then(async () => {
        try {
          if (fallbackTitle) setLoadingStatus(`Downloading ${fallbackTitle}…`);
          const studio = await waitForActiveStudio();
          await loadFileIntoStudio(studio, fileEndpoint, setLoadingStatus);
          setLoadingStatus(null);
          await reportPreview(null);
        } catch (error: unknown) {
          setLoadingStatus(null);
          await reportPreview(error).catch(console.error);
        }
      });
    },
    [waitForActiveStudio],
  );

  // Long-poll loop for workspace mode: receives new files pushed from Tern
  // into this Browser Block without reloading the page.
  useEffect(() => {
    if (!VIEWER_ID) return;
    const controller = new AbortController();
    let cancelled = false;
    const loop = async () => {
      while (!cancelled) {
        try {
          const files: QueuedFile[] = await pollNextFiles(VIEWER_ID, controller.signal);
          for (const file of files) {
            enqueueLoad(`/file/${encodeURIComponent(file.id)}?gzip=1`, file.label);
          }
        } catch (error) {
          if (cancelled || controller.signal.aborted) break;
          console.error(error);
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    void loop();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [enqueueLoad]);

  // Keepalive heartbeat, graceful single-file shutdown, and pinch/gesture isolation.
  useEffect(() => {
    const heartbeat = window.setInterval(() => {
      void apiFetch("/api/ping").catch(() => {});
    }, HEARTBEAT_MS);

    // Only single-file previews shut down on close; shared workspace servers stay
    // alive across Tern tabs so browser disk cache and instant reuse keep working.
    const onPageHide = () => {
      if (!VIEWER_ID) {
        navigator.sendBeacon?.(apiUrl(`/api/shutdown?delay=${SHUTDOWN_DELAY_MS}`));
      }
    };

    // Bridge macOS trackpad pinch (`ctrl+wheel` or WebKit `gesturechange`) into
    // Mol*'s 3D canvas zoom: Mol* ignores `ctrlKey: true` wheel events and does
    // not subscribe to WebKit `gesturechange`, while preventing default stops
    // the browser from zooming the HTML page.
    let bridging = false;
    let lastCtrlWheelAt = 0;
    let lastGestureScale = 1;

    const dispatchCanvasZoom = (
      canvas: HTMLCanvasElement,
      clientX: number,
      clientY: number,
      deltaY: number,
      deltaMode = 0,
    ) => {
      if (!Number.isFinite(deltaY) || deltaY === 0) return;
      bridging = true;
      try {
        canvas.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            deltaX: 0,
            deltaY,
            deltaMode,
            ctrlKey: false,
          }),
        );
      } finally {
        bridging = false;
      }
    };

    const onGestureStart = (event: Event) => {
      event.preventDefault();
      const ge = event as WebKitGestureEvent;
      lastGestureScale = typeof ge.scale === "number" && ge.scale > 0 ? ge.scale : 1;
    };

    const onGestureChange = (event: Event) => {
      event.preventDefault();
      if (performance.now() - lastCtrlWheelAt < 80) return;
      const ge = event as WebKitGestureEvent;
      const scale = typeof ge.scale === "number" && ge.scale > 0 ? ge.scale : 0;
      if (scale <= 0 || lastGestureScale <= 0) return;
      const deltaY = Math.log(lastGestureScale / scale) * 320;
      lastGestureScale = scale;
      const canvas =
        findCanvasTarget(event.target, ge.clientX, ge.clientY) ??
        (event.target === window || event.target === document
          ? document.querySelector("canvas")
          : null);
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const cx = typeof ge.clientX === "number" ? ge.clientX : rect.left + rect.width / 2;
      const cy = typeof ge.clientY === "number" ? ge.clientY : rect.top + rect.height / 2;
      dispatchCanvasZoom(canvas, cx, cy, deltaY, 0);
    };

    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      lastGestureScale = 1;
    };

    const onWheel = (event: WheelEvent) => {
      if (bridging || !event.ctrlKey) return;
      event.preventDefault();
      lastCtrlWheelAt = performance.now();
      const canvas = findCanvasTarget(event.target, event.clientX, event.clientY);
      if (!canvas) return;
      event.stopImmediatePropagation();
      dispatchCanvasZoom(canvas, event.clientX, event.clientY, event.deltaY * 3, event.deltaMode);
    };

    // Read-only camera probe used by automated Tern gesture verification.
    const debugHost = window as unknown as {
      __bioviewer?: { getCamera: () => unknown };
    };
    debugHost.__bioviewer = {
      getCamera: () => activeStudioRef.current?.getCamera() ?? null,
    };

    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("gesturestart", onGestureStart, { passive: false, capture: true });
    window.addEventListener("gesturechange", onGestureChange, { passive: false, capture: true });
    window.addEventListener("gestureend", onGestureEnd, { passive: false, capture: true });
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("gesturestart", onGestureStart, true);
      window.removeEventListener("gesturechange", onGestureChange, true);
      window.removeEventListener("gestureend", onGestureEnd, true);
      window.removeEventListener("wheel", onWheel, true);
      delete debugHost.__bioviewer;
    };
  }, []);

  const handleTabReady = useCallback(
    (tab: WorkspaceTabSpec, studio: MolStudio) => {
      activeTabRef.current = tab;
      notifyStudioReady(studio);
      if (!VIEWER_ID && !singleFileLoadedRef.current) {
        singleFileLoadedRef.current = true;
        enqueueLoad("/file?gzip=1");
      }
    },
    [enqueueLoad, notifyStudioReady],
  );

  const handleActiveStudioChange = useCallback(
    (studio: MolStudio | null, tab: WorkspaceTabSpec | null) => {
      activeTabRef.current = tab;
      if (studio) {
        notifyStudioReady(studio);
      } else {
        activeStudioRef.current = null;
      }
    },
    [notifyStudioReady],
  );

  return (
    <div className="bv-root">
      <StudioWorkspace
        ref={workspaceRef}
        theme={theme}
        customColors={customColors}
        onCustomColorsChange={setCustomColors}
        fileProvider={fileProvider}
        studioOptions={studioOptions}
        onTabReady={handleTabReady}
        onActiveStudioChange={handleActiveStudioChange}
        onError={(error) => {
          setLoadingStatus(null);
          void reportPreview(error).catch(console.error);
        }}
        saveFile={saveFile}
      />
      {loadingStatus && (
        <div className="bv-loading" role="status" aria-live="polite">
          {loadingStatus}
        </div>
      )}
    </div>
  );
}
