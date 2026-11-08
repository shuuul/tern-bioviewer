import { createRoot } from "react-dom/client";
import "@molstudio/react/styles.css";
import { App } from "./App";
import { ServerBridge } from "./services/bridge";
import "./styles.css";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Viewer root element is missing.");
}

createRoot(rootElement).render(<App bridge={new ServerBridge("studio")} />);
