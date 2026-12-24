import { useEffect, useMemo, useState } from "react";
import { Studio } from "@molstudio/react";
import { useTheme } from "./hooks/useTheme";
import { loadPreview, reportPreview, saveFile } from "./services/preview";
import { createStudioOptions } from "./services/studioEngines";
import { apiFetch, apiUrl } from "./shared/token";

const HEARTBEAT_MS = 20_000;
const SHUTDOWN_DELAY_MS = 3_000;

export function App() {
  const theme = useTheme();
  const [customColors, setCustomColors] = useState<string[]>([]);
  const [loadingStatus, setLoadingStatus] = useState<string | null>("Starting BioViewer…");
  const studioOptions = useMemo(() => createStudioOptions(), []);

  useEffect(() => {
    const heartbeat = window.setInterval(() => {
      void apiFetch("/api/ping").catch(() => {});
    }, HEARTBEAT_MS);

    // Delayed shutdown frees serve.mjs shortly after closing the Browser block,
    // while Cmd+R reloads cancel the timer on the very next GET /.
    const onPageHide = () => {
      navigator.sendBeacon?.(apiUrl(`/api/shutdown?delay=${SHUTDOWN_DELAY_MS}`));
    };

    // Keep trackpad pinch/gesture zoom inside the 3D canvas instead of zooming HTML DOM.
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

  return (
    <div className="bv-root">
      <Studio
        theme={theme}
        customColors={customColors}
        onCustomColorsChange={setCustomColors}
        studioOptions={studioOptions}
        onReady={(studio) => {
          void loadPreview(studio, setLoadingStatus)
            .then(
              () => {
                setLoadingStatus(null);
                return reportPreview(null);
              },
              (error: unknown) => {
                setLoadingStatus(null);
                return reportPreview(error);
              },
            )
            .catch(console.error);
        }}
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
