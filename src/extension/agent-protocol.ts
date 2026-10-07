import type {
  ActionRequest,
  ActionResult,
  FindOptions,
  FindResult,
  ObserveOptions,
  SemanticSnapshot,
  WaitCondition,
} from "../observation/types.js";

export type AgentMethod = "observe" | "find" | "scroll" | "drag_prepare" | "act_prepare" | "act_logical" | "act_verify" | "wait"
  | "visual_probe" | "visual_prepare" | "native_tools" | "native_call" | "media_state" | "media_control";

export interface AgentRequest {
  type: "request";
  id: string;
  method: AgentMethod;
  payload: unknown;
  deadlineAt?: number;
  traceId?: string;
}

export interface AgentSuccessResponse {
  type: "response";
  id: string;
  ok: true;
  payload: Record<string, unknown>;
  traceId?: string;
}

export interface AgentErrorResponse {
  type: "response";
  id: string;
  ok: false;
  error: { code: string; message: string; stage?: string; inputMayHaveBeenDispatched?: boolean };
  traceId?: string;
}

export type AgentResponse = AgentSuccessResponse | AgentErrorResponse;

export interface AgentReadyMessage {
  type: "ready";
  url: string;
  title: string;
  readyAt: string;
  agentVersion?: number;
}

export interface AgentObservePayload extends ObserveOptions {
  tabId?: number;
  frameId?: number;
}

export interface AgentFindPayload extends FindOptions {
  tabId?: number;
  frameId?: number;
}

export interface AgentScrollPayload {
  ref?: string;
  snapshotId?: string;
  revision?: number;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
}

export interface AgentActPayload extends ActionRequest {
  phase?: "prepare" | "logical" | "verify";
}

export interface AgentWaitPayload {
  condition: WaitCondition;
  timeoutMs?: number;
}

export type AgentResultPayload =
  | { snapshot: SemanticSnapshot }
  | { action: ActionResult }
  | { matches: SemanticSnapshot }
  | { condition: WaitCondition; satisfied: boolean; snapshot?: SemanticSnapshot };
