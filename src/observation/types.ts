export interface FrameReference {
  tabId: number;
  frameId: number;
  documentId?: string;
  parentFrameId?: number;
  origin: string;
  url: string;
}

export interface ViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SemanticState {
  visible: boolean;
  enabled: boolean;
  focused: boolean;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
  required?: boolean;
  editable: boolean;
  sensitive: boolean;
}

export interface SemanticFingerprint {
  tagName: string;
  role: string;
  nameHash: string;
  textHash: string;
  ancestorHash: string;
  shadowPath: string[];
}

export type SemanticAction = "click" | "fill" | "select" | "press" | "scroll";

export interface SemanticNode {
  ref: string;
  role: string;
  name: string;
  description?: string;
  value?: string;
  tagName: string;
  state: SemanticState;
  actions: SemanticAction[];
  rect: ViewportBounds | null;
  clientRects: ViewportBounds[];
  fingerprint: SemanticFingerprint;
  frameId?: number;
}

export interface SemanticSnapshot {
  schemaVersion: 1;
  untrustedContent: true;
  snapshotId: string;
  revision: number;
  capturedAt: string;
  url: string;
  title: string;
  viewport: {
    width: number;
    height: number;
    devicePixelRatio: number;
    scrollX: number;
    scrollY: number;
  };
  nodes: SemanticNode[];
  omittedNodeCount: number;
  dirty: boolean;
}

export interface ObserveOptions {
  query?: string;
  role?: string;
  limit?: number;
  includeOffscreen?: boolean;
  includeValues?: boolean;
}

export interface FindOptions {
  query?: string;
  role?: string;
  limit?: number;
  includeOffscreen?: boolean;
}

export type InputMode = "native" | "logical";
export type VerificationMode = "none" | "lightweight" | "strict";
export type ActionKind = "click" | "fill" | "select" | "press" | "scroll";

export interface WaitCondition {
  kind:
    | "text"
    | "textGone"
    | "url"
    | "refVisible"
    | "refEnabled"
    | "revisionAtLeast"
    | "stable";
  value?: string;
  ref?: string;
  revision?: number;
  stableMs?: number;
}

export interface ActionRequest {
  actionId: string;
  ref: string;
  kind: ActionKind;
  snapshotId?: string;
  revision?: number;
  inputMode?: InputMode;
  value?: string;
  key?: string;
  expected?: WaitCondition;
  verificationMode?: VerificationMode;
  verificationTimeoutMs?: number;
}

export interface NativeInputPlan {
  coordinateSpace: "top-viewport-css-px" | "frame-viewport-css-px";
  complete: boolean;
  x: number;
  y: number;
  text?: string;
  key?: string;
  framePath: number[];
  frameId?: number;
}

export interface ActionResult {
  status: "ok" | "prepared" | "failed";
  actionId: string;
  kind: ActionKind;
  ref: string;
  message?: string;
  errorCode?: string;
  execution?: "native" | "logical";
  nativeInput?: NativeInputPlan;
  beforeRevision: number;
  afterRevision: number;
  snapshot?: SemanticSnapshot;
}

export interface ObservationEnvelope {
  frame: FrameReference;
  snapshot: SemanticSnapshot;
}

export interface ObservationResult {
  status: "ok" | "failed";
  tabId: number;
  snapshots: ObservationEnvelope[];
  errorCode?: string;
  message?: string;
}

export interface FindResult {
  status: "ok" | "failed";
  tabId: number;
  matches: ObservationEnvelope[];
  errorCode?: string;
  message?: string;
}

export interface ScrollRequest {
  tabId?: number;
  frameId?: number;
  ref?: string;
  snapshotId?: string;
  revision?: number;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  expected?: WaitCondition;
}

export interface ObserveRequest extends ObserveOptions {
  tabId?: number;
  frameId?: number;
}

export interface FindRequest extends FindOptions {
  tabId?: number;
  frameId?: number;
}

export interface ActRequest extends ActionRequest {
  tabId?: number;
  frameId?: number;
}

export interface WaitRequest {
  tabId?: number;
  frameId?: number;
  condition: WaitCondition;
  timeoutMs?: number;
}

export interface MediaState {
  found: boolean;
  kind?: "audio" | "video";
  paused?: boolean;
  muted?: boolean;
  volume?: number;
  currentTime?: number;
  duration?: number;
  readyState?: number;
  ended?: boolean;
  playbackRate?: number;
}

export type MediaControl = "setVolume" | "ensureUnmuted" | "ensurePlaying";
