import type { MolStudio, StructureFormat } from "@molstudio/core";
import type { SaveFile } from "@molstudio/react";
import { apiFetch } from "../shared/token";
import { parseCmmMarkerSets } from "./cmmMarkers";

async function responseError(response: Response, action: string): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error || `${action} (${response.status})`);
}

export async function loadPreview(studio: MolStudio): Promise<void> {
  const response = await apiFetch("/file?gzip=1");
  if (!response.ok) throw await responseError(response, "Could not read file");

  const format = response.headers.get("x-file-format");
  const encodedLabel = response.headers.get("x-file-label");
  const compressed = response.headers.get("x-file-gzipped");
  if (!format || !encodedLabel || (compressed !== "0" && compressed !== "1") || !response.body) {
    throw new Error("Missing file metadata or content");
  }

  const label = decodeURIComponent(encodedLabel);
  const body = compressed === "1"
    ? response.body.pipeThrough(new DecompressionStream("gzip"))
    : response.body;
  const data = new Response(body);

  if (format === "ccp4") {
    await studio.loadVolume({ data: new Uint8Array(await data.arrayBuffer()), label, format });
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
