import { useMemo, useState } from "react";
import { Studio } from "@molstudio/react";
import { useTheme } from "./hooks/useTheme";
import { loadPreview, reportPreview, saveFile } from "./services/preview";
import { createStudioOptions } from "./services/studioEngines";

export function App() {
  const theme = useTheme();
  const [customColors, setCustomColors] = useState<string[]>([]);
  const [loadingStatus, setLoadingStatus] = useState<string | null>("Starting BioViewer…");
  const studioOptions = useMemo(() => createStudioOptions(), []);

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
