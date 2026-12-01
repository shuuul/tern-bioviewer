import type { SaveFile } from "@molstudio/react";
import type { WebviewToExtensionMessage } from "../shared/protocol";
import { apiFetch } from "../shared/token";
import { getErrorMessage } from "../shared/errors";
import { ViewerController, type ViewerBackend } from "./viewerController";

/**
 * Bridge from the viewer page to the tern-bioviewer server, replacing the VS
 * Code postMessage bridge. The server is the hub: the Luau block enqueues
 * loads at POST /api/load, the page picks them up by long-polling GET
 * /api/cmd, and reports back with POST /api/event.
 *
 * A "load" command carries either a database accession or a `path`: the page
 * fetches the bytes itself from /file?path=…, so the server streams them
 * straight through (Mol* gets the raw, still-compressed .gz payload).
 */
export class ServerBridge {
  private controller: ViewerController | null = null;
  private lastSeq = 0;
  private stopped = false;

  constructor(private readonly page: "studio" | "classic") {
    window.addEventListener("error", (event) => {
      this.post({ command: "error", error: `Viewer error: ${event.error?.message ?? event.message}` });
    });
    window.addEventListener("unhandledrejection", (event) => {
      this.post({ command: "error", error: `Promise rejection: ${getErrorMessage(event.reason)}` });
    });
  }

  /** Starts running load requests against a mounted viewer. */
  attach(backend: ViewerBackend): void {
    this.controller = new ViewerController(backend, (m) => this.post(m));
    this.post({ command: "ready" });
    void this.poll();
  }

  /** Reports a viewer error; before the viewer is attached it fails startup. */
  reportError(error: Error): void {
    if (this.controller) {
      this.post({ command: "error", error: error.message });
    } else {
      this.post({ command: "startupFailed", error: error.message });
    }
  }

  /** MolStudio's export hook: the bytes are POSTed home and written to disk. */
  saveFile: SaveFile = async (file, filename) => {
    const data = await file.arrayBuffer();
    const res = await apiFetch("/api/save", {
      method: "POST",
      headers: { "x-file-name": encodeURIComponent(filename), "content-type": "application/octet-stream" },
      body: data,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error || `Save failed (${res.status})`);
    }
    const { path } = (await res.json()) as { path: string };
    this.post({ command: "info", info: `Saved ${filename} → ${path}` });
  };

  /** Reports the snapshot's object list so the block can show it. */
  postObjects(objects: unknown[]): void {
    void apiFetch("/api/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "objects", objects }),
    }).catch(() => {});
  }

  private async poll(): Promise<void> {
    while (!this.stopped) {
      try {
        const res = await apiFetch(`/api/cmd?after=${this.lastSeq}`);
        if (!res.ok) break;
        const { cmd } = (await res.json()) as {
          cmd: { seq: number; command: string; load?: Record<string, unknown> } | null;
        };
        if (!cmd) continue;
        this.lastSeq = Math.max(this.lastSeq, cmd.seq);
        if (cmd.command === "load" && cmd.load) {
          this.dispatch(cmd.load);
        }
      } catch {
        // Server is gone (plugin closed / daemon restarted): back off and retry.
        await delay(2000);
      }
    }
  }

  private dispatch(load: Record<string, unknown>): void {
    // A `path` makes it a file load regardless of how the command field was
    // rewritten in transit; accession loads (loadPdb/loadAlphaFoldDb/
    // loadEmdb) go to the controller as they are.
    if (typeof load.path === "string") {
      void this.loadFromPath(load as unknown as PathLoad);
      return;
    }
    const message = { requestId: String((load.requestId as string) ?? Date.now()), ...load };
    this.controller?.enqueue(message as never);
  }

  /** Turns a server-side path into the same FileLoad the VS Code extension built. */
  private async loadFromPath(req: PathLoad): Promise<void> {
    try {
      const res = await apiFetch(`/file?path=${encodeURIComponent(req.path)}`);
      if (!res.ok) throw new Error(`Cannot read ${req.path} (${res.status})`);
      const data = new Uint8Array(await res.arrayBuffer());
      this.controller?.enqueue({
        requestId: req.requestId,
        command: req.command,
        data,
        format: req.format,
        isCompressed: req.isCompressed,
        label: req.label,
      });
    } catch (error) {
      this.post({
        command: "loadResult",
        requestId: req.requestId,
        success: false,
        error: getErrorMessage(error),
      });
    }
  }

  private post(message: WebviewToExtensionMessage | Record<string, unknown>): void {
    const body = { ...(message as Record<string, unknown>), page: this.page };
    void apiFetch("/api/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => {});
  }
}

type PathLoad = {
  requestId: string;
  path: string;
  command: "loadStructure" | "loadVolume" | "loadMarkers";
  format: string;
  label: string;
  isCompressed: boolean;
};

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}
