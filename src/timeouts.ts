/**
 * End-to-end budgets for a single browser request. The broker owns the outer
 * absolute deadline; extension stages cap their budgets against its remaining
 * time so sequential stages do not each restart the outer request budget.
 */
export const BRIDGE_REQUEST_TIMEOUTS = {
  ping: 3_000,
  session_status: 5_000,
  tabs_list: 5_000,
  target_select: 5_000,
  action_status: 5_000,
  input_sequence_start: 10_000,
  input_sequence_status: 5_000,
  input_sequence_cancel: 5_000,
  input_key_press: 15_000,
  observe: 15_000,
  find: 15_000,
  scroll: 15_000,
  act: 25_000,
  wait: 40_000,
  visual_regions: 15_000,
  visual_capture: 40_000,
  visual_click: 40_000,
  visual_mouse_move: 20_000,
  visual_mouse_wheel: 20_000,
  native_tools: 15_000,
  native_call: 35_000,
  native_result: 5_000,
  media_state: 5_000,
  media_control: 15_000,
  batch_read: 50_000,
  semantic_drag: 30_000,
} as const;

export const AGENT_REQUEST_TIMEOUTS = {
  observe: 12_000,
  find: 12_000,
  scroll: 12_000,
  drag_prepare: 12_000,
  act_prepare: 12_000,
  act_logical: 15_000,
  act_verify: 12_000,
  wait: 35_000,
  visual_probe: 8_000,
  visual_prepare: 8_000,
  native_tools: 5_000,
  native_call: 18_000,
  media_state: 5_000,
  media_control: 12_000,
} as const;

export type BridgeRequestTimeoutMethod = keyof typeof BRIDGE_REQUEST_TIMEOUTS;
export type AgentRequestTimeoutMethod = keyof typeof AGENT_REQUEST_TIMEOUTS;
