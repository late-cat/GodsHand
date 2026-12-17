/**
 * End-to-end budgets for a single browser request. The broker owns the outer
 * absolute deadline; extension stages cap their budgets against its remaining
 * time so sequential stages do not each restart the outer request budget.
 */
export const BRIDGE_REQUEST_TIMEOUTS = {
  ping: 3_000,
  session_status: 5_000,
  tabs_list: 5_000,
  debug_read: 60_000,
  page_reload: 30_000,
  computer: 60_000,
  write_page: 40_000,
  play_tune: 110_000,
  computer_access: 5_000,
  page_inspect: 20_000,
  read_page: 20_000,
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
  media_state: 5_000,
  media_control: 15_000,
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
  media_state: 5_000,
  media_control: 12_000,
  page_problems: 4_000,
  page_text: 8_000,
  nearby: 3_000,
  link_at: 1_500,
  opened: 1_500,
  audit: 5_000,
  scroll_spot: 1_500,
  scroll_outcome: 4_000,
  piano_keys: 6_000,
  piano_pressed: 2_000,
  write_offer: 3_000,
  write_prepare: 4_000,
  write_insert: 8_000,
  write_read: 8_000,
  page_facts: 4_000,
  find_text: 4_000,
  focus_info: 2_000,
  frame_offset: 2_000,
  element_inspect: 4_000,
} as const;

export type BridgeRequestTimeoutMethod = keyof typeof BRIDGE_REQUEST_TIMEOUTS;
export type AgentRequestTimeoutMethod = keyof typeof AGENT_REQUEST_TIMEOUTS;
