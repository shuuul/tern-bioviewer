import { useEffect, useState } from "react";
import { Studio } from "@molstudio/react";
import type { ViewerSettings } from "./shared/protocol";
import { apiFetch } from "./shared/token";
import type { ServerBridge } from "./services/bridge";
import { useTheme } from "./hooks/useTheme";

export function App({ bridge }: { bridge: ServerBridge }) {
  const theme = useTheme();
  const [settings, setSettings] = useState<ViewerSettings>({ customColors: [], locale: null });

  useEffect(() => {
    void apiFetch("/api/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "updateSettings", settings }),
    }).catch(() => {});
  }, [settings]);

  const update = (change: Partial<ViewerSettings>): void => {
    setSettings((current) => ({ ...current, ...change }));
  };

  return (
    <Studio
      theme={theme}
      customColors={settings.customColors}
      onCustomColorsChange={(customColors) => update({ customColors })}
      locale={settings.locale ?? undefined}
      onReady={(studio) => {
        bridge.attach(studio);
        // The block shows what the viewer holds; push the object list on
        // every snapshot change.
        let last = "";
        studio.subscribe(() => {
          const objects = studio.getSnapshot().objects.map((o) => ({ id: o.id, label: o.label, kind: o.kind }));
          const key = JSON.stringify(objects);
          if (key !== last) {
            last = key;
            bridge.postObjects(objects);
          }
        });
      }}
      onError={(error) => bridge.reportError(error)}
      saveFile={bridge.saveFile}
    />
  );
}
