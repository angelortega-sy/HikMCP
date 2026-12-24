// Single source of truth for what this server exposes. The test asserts the
// exact list, so adding a write tool without updating this file fails CI.
export const TOOL_NAMES = [
  'hkc_whoami',
  'hkc_system_info',
  'hkc_area_list',
  'hkc_area_detail',
  'hkc_area_create',
  'hkc_area_add_resource',
  'hkc_area_remove_resource',
  'hkc_device_list',
  'hkc_device_detail',
  'hkc_device_manage',
  'hkc_camera_list',
  'hkc_camera_capture',
  'hkc_live_address',
  'hkc_record_search',
  'hkc_alarm_log',
  'hkc_alarm_poll',
  'hkc_webhook_query',
  'hkc_knowledge_search',
  'hkc_webhook_save',
  'hkc_isapi_passthrough',
  'hkc_api_call',
  'hkc_doctor',
  'hkc_acs_access',
  'hkc_acs_persons',
  'hkc_acs_events',
  'hkc_acs_vehicles',
] as const;

// Single source of truth for the GUIDED FLOWS. Prompts live only in index.ts,
// and `pnpm verify-registration` diffs prompts/list against this list, so a
// prompt that is gone from the client is a gate failure instead of a support
// ticket.
export const PROMPT_NAMES = [
  'resumen-plataforma',
  'estado-dispositivo',
  'diagnostico-hikconnect',
  'alta-dispositivo',
] as const;
