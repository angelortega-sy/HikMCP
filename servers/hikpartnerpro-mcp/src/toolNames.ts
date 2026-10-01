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
  'hpp_doctor',
] as const;
