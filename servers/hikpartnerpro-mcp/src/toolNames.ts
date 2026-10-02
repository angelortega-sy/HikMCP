// Single source of truth for what this server exposes. The test asserts the
// exact list, so adding a write tool without updating this file fails CI.
export const TOOL_NAMES = [
  'hpp_whoami',
  'hpp_site_list',
  'hpp_device_list',
  'hpp_camera_list',
  'hpp_device_info',
  'hpp_upgrade_state',
  'hpp_events_poll',
  'hpp_alarm_picture',
  'hpp_knowledge_search',
  'hpp_device_add',
  'hpp_site_health',
  'hpp_defence_get',
  'hpp_defence_set',
  'hpp_webhook_query',
  'hpp_webhook_save',
  'hpp_isapi_passthrough',
  'hpp_api_call',
  'hpp_doctor',
] as const;

// Single source of truth for the GUIDED FLOWS, same reasoning as TOOL_NAMES
// above. Prompts used to be only in index.ts, which meant deleting a
// server.prompt line went unnoticed: nothing compared the server's answers to
// what the code claimed. `pnpm verify-registration` now asks prompts/list and
// diffs it against this list, so a prompt that is gone from the client is a
// gate failure instead of a support ticket.
export const PROMPT_NAMES = ['resumen-sitios', 'estado-dispositivo'] as const;
