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

    const preventPageZoom = (event: Event) => {
      event.preventDefault();
    };
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) event.preventDefault();
    };

    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("gesturestart", preventPageZoom, { passive: false });
    window.addEventListener("gesturechange", preventPageZoom, { passive: false });
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("gesturestart", preventPageZoom);
      window.removeEventListener("gesturechange", preventPageZoom);
      window.removeEventListener("wheel", onWheel);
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
