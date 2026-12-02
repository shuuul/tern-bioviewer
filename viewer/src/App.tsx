import { useState } from "react";
import { Studio } from "@molstudio/react";
import { useTheme } from "./hooks/useTheme";
import { loadPreview, reportPreview, saveFile } from "./services/preview";

export function App() {
  const theme = useTheme();
  const [customColors, setCustomColors] = useState<string[]>([]);

  return (
    <Studio
      theme={theme}
      customColors={customColors}
      onCustomColorsChange={setCustomColors}
      onReady={(studio) => {
        void loadPreview(studio).then(
          () => reportPreview(null),
          (error: unknown) => reportPreview(error),
        ).catch(console.error);
      }}
      onError={(error) => void reportPreview(error).catch(console.error)}
      saveFile={saveFile}
    />
  );
}
