/** Phase 5 contracts: all page-provided text, schemas, and pixels are untrusted. */
export interface Rect { x: number; y: number; width: number; height: number }
export interface Point { x: number; y: number }

export interface VisualProbe {
  documentId: string;
  revision: number;
  origin: string;
  viewport: Rect;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
  visualScale: number;
  masks: Rect[];
  surfaces: Array<{ ref: string; tag: string; rect: Rect }>;
  truncated: boolean;
  /** Opaque pointer to a capture-time target baseline retained only by the page agent. */
  targetSnapshotId?: string;
}

export interface VisualPointPreparation {
  point: Point;
  /** Stable binding for one action ID, capture baseline, element and exact point. */
  targetId: string;
}

export interface VisualCaptureRequest {
  tabId?: number;
  reason: "non_semantic_surface" | "ambiguous_layout" | "verification";
  crop?: Rect;
  maxWidth?: number;
  quality?: number;
  annotate?: boolean;
  masks?: Rect[];
}

export interface ProcessedImage {
  data: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  crop: Rect;
  scaleX: number;
  scaleY: number;
  redactedRegions: number;
}

export interface VisualClickRequest {
  tabId?: number;
  captureId: string;
  actionId: string;
  x: number;
  y: number;
}

export interface NativeToolDescriptor {
  toolId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  origin: string;
  documentId: string;
  annotations: Record<string, boolean>;
  untrustedContent: true;
}

export interface NativeToolsRequest { tabId?: number; frameId?: number }
export interface NativeCallRequest extends NativeToolsRequest {
  toolId: string;
  invocationId: string;
  input: Record<string, unknown>;
}

export interface NativeDiscovery {
  supported: boolean;
  documentId: string;
  origin: string;
  tools: NativeToolDescriptor[];
  omitted: number;
  untrustedContent: true;
  message?: string;
}

/** Batching is intentionally observation-only; arbitrary code and writes are excluded. */
export interface BatchReadRequest {
  tabId?: number;
  operations: Array<
    | { method: "observe"; frameId?: number; query?: string; role?: string; limit?: number }
    | { method: "find"; frameId?: number; query: string; role?: string; limit?: number }
    | { method: "native_tools"; frameId?: number }
  >;
}
