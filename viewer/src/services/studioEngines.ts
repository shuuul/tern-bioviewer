import type { ComputeBackend, MolStudioOptions } from "@molstudio/core";
import { createFlashVesperBackend } from "@molstudio/flashvesper";

function assetUrl(name: string): string {
  return new URL(`assets/${name}`, window.location.href).toString();
}

function moduleWorker(name: string): () => Worker {
  const url = assetUrl(name);
  return () => new Worker(url, { type: "module" });
}

export function createStudioOptions(): MolStudioOptions {
  const flashVesperCpuWorkerUrl = assetUrl("molstudio-flashvesper-cpu-worker.js");
  const daqCpuWorkerUrl = assetUrl("molstudio-daq-cpu-worker.js");
  const flashVesper = createFlashVesperBackend({
    wasmUrl: assetUrl("molstudio-flashvesper.wasm"),
    makeWorker: moduleWorker("molstudio-flashvesper-worker.js"),
    makeCpuWorker: moduleWorker("molstudio-flashvesper-cpu-worker.js"),
    cpuWorkerUrl: flashVesperCpuWorkerUrl,
  });
  const computeBackend: ComputeBackend = {
    simulateMap: (request) => flashVesper.simulateMap!(request),
    fitToMap: (input, options) => flashVesper.fitToMap!(input, options),
  };
  return {
    wasm: assetUrl("molstudio-scene.wasm"),
    surfaceEngine: {
      wasmUrl: assetUrl("molstudio-wasm-engine.wasm"),
      makeWorker: moduleWorker("molstudio-worker.js"),
    },
    metricsEngine: {
      wasmUrl: assetUrl("molstudio-metrics.wasm"),
      makeWorker: moduleWorker("molstudio-metrics-worker.js"),
    },
    trajectoryEngine: {
      wasmUrl: assetUrl("molstudio-trajectory.wasm"),
      makeWorker: moduleWorker("molstudio-trajectory-worker.js"),
    },
    crystallographyEngine: {
      wasmUrl: assetUrl("molstudio-crystallography.wasm"),
      makeWorker: moduleWorker("molstudio-crystallography-worker.js"),
    },
    daqEngine: {
      wasmUrl: assetUrl("molstudio-daq.wasm"),
      makeCpuWorker: moduleWorker("molstudio-daq-cpu-worker.js"),
      cpuWorkerUrl: daqCpuWorkerUrl,
    },
    computeBackend,
  };
}
