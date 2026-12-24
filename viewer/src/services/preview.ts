import type { MolStudio, StructureFormat, VolumeFormat } from "@molstudio/core";
import type { SaveFile } from "@molstudio/react";
import { apiFetch } from "../shared/token";
import { parseCmmMarkerSets } from "./cmmMarkers";

const BINARY_VOLUME_FORMATS = new Set<string>(["ccp4", "dsn6", "cube", "dx", "dscif", "mtz"]);

async function responseError(response: Response, action: string): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error || `${action} (${response.status})`);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function trackStream(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  totalBytes: number | null,
  label: string,
  onProgress?: (status: string) => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  if (!onProgress) return stream;
  let received = 0;
  let lastReport = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        const now = performance.now();
        if (now - lastReport >= 120) {
          lastReport = now;
          const progress = totalBytes
            ? `${Math.min(100, Math.round((received / totalBytes) * 100))}% · ${formatBytes(received)}`
            : formatBytes(received);
          onProgress(`Downloading ${label} (${progress})…`);
        }
        controller.enqueue(chunk);
      },
      flush() {
        onProgress(`Loading ${label}…`);
      },
    }),
  );
}

export async function loadPreview(
  studio: MolStudio,
  onProgress?: (status: string) => void,
): Promise<void> {
  onProgress?.("Downloading file…");
  const response = await apiFetch("/file?gzip=1");
  if (!response.ok) throw await responseError(response, "Could not read file");

  const format = response.headers.get("x-file-format");
  const encodedLabel = response.headers.get("x-file-label");
  const compressed = response.headers.get("x-file-gzipped");
  if (!format || !encodedLabel || (compressed !== "0" && compressed !== "1") || !response.body) {
    throw new Error("Missing file metadata or content");
  }

  const label = decodeURIComponent(encodedLabel);
  document.title = label;
  const contentLength = Number(response.headers.get("content-length") || 0);
  const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
  onProgress?.(`Downloading ${label}…`);
  const tracked = trackStream(
    response.body as ReadableStream<Uint8Array<ArrayBuffer>>,
    totalBytes,
    label,
    onProgress,
  );
  const body = compressed === "1"
    ? tracked.pipeThrough(new DecompressionStream("gzip"))
    : tracked;
  const data = new Response(body);

  if (BINARY_VOLUME_FORMATS.has(format)) {
    await studio.loadVolume({
      data: new Uint8Array(await data.arrayBuffer()),
      label,
      format: format as VolumeFormat,
    });
    return;
  }

  if (format === "sfcif") {
    await studio.loadVolume({ data: await data.text(), label, format: "sfcif" });
    return;
  }

  if (format === "bcif") {
    await studio.loadStructure({
      data: new Uint8Array(await data.arrayBuffer()),
      label,
      format: "mmcif",
    });
    return;
  }

  if (format === "pse") {
    await studio.loadPymolSession({
      data: new Uint8Array(await data.arrayBuffer()),
      label,
    });
    return;
  }

  const text = await data.text();
  if (format === "cmm") {
    for (const markerSet of parseCmmMarkerSets(text, label)) {
      await studio.loadMarkers(markerSet);
    }
    return;
  }
  await studio.loadStructure({ data: text, label, format: format as StructureFormat });
}

export async function reportPreview(error: unknown): Promise<void> {
  const message = error === null ? null : error instanceof Error ? error.message : String(error);
  const result = await apiFetch("/api/state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ loaded: message === null, error: message }),
  });
  if (!result.ok) throw await responseError(result, "Could not report preview status");
}

export const saveFile: SaveFile = async (file, filename) => {
  const result = await apiFetch("/api/save", {
    method: "POST",
    headers: { "x-file-name": encodeURIComponent(filename), "content-type": "application/octet-stream" },
    body: file,
  });
  if (!result.ok) throw await responseError(result, "Could not save export");
};
