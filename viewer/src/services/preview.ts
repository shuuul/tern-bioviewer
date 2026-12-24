import type { MolStudio, StructureFormat, VolumeFormat } from "@molstudio/core";
import type { HostFileProvider, HostFsListing, SaveFile } from "@molstudio/react";
import { apiFetch, VIEWER_ID } from "../shared/token";
import { parseCmmMarkerSets } from "./cmmMarkers";

const BINARY_VOLUME_FORMATS = new Set<string>(["ccp4", "dsn6", "cube", "dx", "dscif", "mtz"]);

export interface QueuedFile {
  id: string;
  format: string;
  label: string;
}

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

export async function loadFileIntoStudio(
  studio: MolStudio,
  filePath: string,
  onProgress?: (status: string) => void,
): Promise<string> {
  onProgress?.("Downloading file…");
  const response = await apiFetch(filePath);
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
    return label;
  }

  if (format === "sfcif") {
    await studio.loadVolume({ data: await data.text(), label, format: "sfcif" });
    return label;
  }

  if (format === "bcif") {
    await studio.loadStructure({
      data: new Uint8Array(await data.arrayBuffer()),
      label,
      format: "mmcif",
    });
    return label;
  }

  if (format === "pse") {
    await studio.loadPymolSession({
      data: new Uint8Array(await data.arrayBuffer()),
      label,
    });
    return label;
  }

  const text = await data.text();
  if (format === "cmm") {
    for (const markerSet of parseCmmMarkerSets(text, label)) {
      await studio.loadMarkers(markerSet);
    }
    return label;
  }
  await studio.loadStructure({ data: text, label, format: format as StructureFormat });
  return label;
}

export async function pollNextFiles(viewerId: string, signal: AbortSignal): Promise<QueuedFile[]> {
  const response = await apiFetch(`/api/viewers/${encodeURIComponent(viewerId)}/next`, { signal });
  if (!response.ok) throw await responseError(response, "Could not poll viewer queue");
  const payload = (await response.json()) as { files?: QueuedFile[] };
  return Array.isArray(payload.files) ? payload.files : [];
}

export async function reportPreview(error: unknown): Promise<void> {
  const message = error === null ? null : error instanceof Error ? error.message : String(error);
  const statePath = VIEWER_ID ? `/api/state?viewer=${encodeURIComponent(VIEWER_ID)}` : "/api/state";
  const result = await apiFetch(statePath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ loaded: message === null, error: message }),
  });
  if (!result.ok) throw await responseError(result, "Could not report preview status");
}

export function createHostFileProvider(): HostFileProvider | undefined {
  if (!VIEWER_ID) return undefined;
  return {
    label: "Host",
    async listDir(dirPath?: string, signal?: AbortSignal): Promise<HostFsListing> {
      const query = dirPath ? `/api/fs/ls?path=${encodeURIComponent(dirPath)}` : "/api/fs/ls";
      const response = await apiFetch(query, { signal });
      if (!response.ok) throw await responseError(response, "Could not list host directory");
      return (await response.json()) as HostFsListing;
    },
    async readFile(filePath: string, signal?: AbortSignal): Promise<Uint8Array> {
      const response = await apiFetch(`/api/fs/file?path=${encodeURIComponent(filePath)}`, { signal });
      if (!response.ok) throw await responseError(response, "Could not read host file");
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

export const saveFile: SaveFile = async (file, filename) => {
  const result = await apiFetch("/api/save", {
    method: "POST",
    headers: { "x-file-name": encodeURIComponent(filename), "content-type": "application/octet-stream" },
    body: file,
  });
  if (!result.ok) throw await responseError(result, "Could not save export");
};
