// hca_tour: where a thing lives in the HikCentral web client, and which HikMCP
// tools read or write it.
//
// The menu tree comes from the server (Portal/AllSubMenu = every section with
// its route, NavigationMenu = the module tree), so the tour needs no browser
// and no DOM. The section ID *is* the DOM id of the sidebar item (li#<id>),
// which is what makes the answer actionable: the agent knows exactly what to
// click. Navigation itself is not done here: this server has no browser, and
// the measured rules for opening a section are returned as hints.
import { z } from 'zod';
import { bbGetEnvelope, describeBbCode, type BbConfig } from '@hikmcp/shared';
import { R, navigationMenuBody, subMenusBody } from './routes.js';

export const tourBody = z.object({
  /** Free text: "grabación", "área", "alarmas", "personas"… matched against id, nameKey and route. */
  query: z.string().min(1).max(120),
  /** How many matching sections to return. */
  limit: z.number().int().min(1).max(50).default(10),
});

export interface TourContext {
  cfg: () => BbConfig;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : undefined;
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Accent-insensitive, case-insensitive fold so "grabacion" finds "grabación". */
const fold = (value: string): string =>
  value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

const segment = (route: string): string => (route.split('/')[1] ?? '').toLowerCase();

// The menu labels are English i18n keys ("recording_schedule_template"), so a
// Spanish query has to be translated or it would never match. Small and
// explicit on purpose: an unknown word simply does not match.
const SYNONYMS: Record<string, string[]> = {
  grabacion: ['recording', 'record'],
  grabando: ['recording'],
  almacenamiento: ['storage', 'disk'],
  disco: ['storage', 'disk', 'harddisk'],
  area: ['area'],
  areas: ['area'],
  alarma: ['alarm'],
  alarmas: ['alarm'],
  evento: ['event'],
  eventos: ['event'],
  persona: ['person'],
  personas: ['person'],
  usuario: ['user'],
  usuarios: ['user', 'security'],
  vehiculo: ['vehicle'],
  vehiculos: ['vehicle'],
  visitante: ['visitor'],
  visitantes: ['visitor'],
  asistencia: ['attendance'],
  licencia: ['license'],
  hora: ['time', 'ntp'],
  ntp: ['ntp', 'time'],
  camara: ['camera'],
  camaras: ['camera'],
  puerta: ['door'],
  puertas: ['door'],
  dispositivo: ['device'],
  dispositivos: ['device'],
  firmware: ['firmware'],
  mapa: ['emap', 'map'],
  informe: ['report'],
  informes: ['report'],
  registro: ['log'],
  registros: ['log'],
};

function needles(query: string): string[] {
  const folded = fold(query).trim();
  const extra = SYNONYMS[folded] ?? [];
  return [folded, ...extra].filter((needle) => needle.length > 0);
}

// Curated map: section id prefix -> the HikMCP tools that read or write there.
// Deliberately small and honest: a section with no entry says so instead of
// inventing coverage.
const TOOLS_BY_AREA: Array<{ match: RegExp; area: string; tools: string[] }> = [
  {
    match: /^s_menu_devrsc_resource_area/,
    area: 'Áreas y sus elementos',
    tools: [
      'hca_inventory {what:"areas"}',
      'hca_inventory {what:"elements"}',
      'hca_write {action:"area_add"|"area_update"|"area_delete"|"element_move"}',
      'hca_write {action:"record_sync"}',
    ],
  },
  {
    match: /^s_menu_devrsc_resource/,
    area: 'Dispositivos, servidores y su estado',
    tools: ['hca_inventory {what:"devices"}', 'hca_health {what:"cameras"|"storage"|"overview"}'],
  },
  {
    match: /^s_menu_resourcemaintain/,
    area: 'Mantenimiento y salud',
    tools: ['hca_health {what:"overview"|"cameras"|"thresholds"|"check"}'],
  },
  {
    match: /^s_menu_alarm/,
    area: 'Alarmas y eventos',
    tools: [
      'hca_alarms {what:"log"|"categories"|"types"|"bridge"}',
      'hca_write {action:"alarm_affirm"}',
      'hc_event_search',
      'ev_recent / ev_poll / ev_incidents',
    ],
  },
  {
    match: /^s_menu_basevideo/,
    area: 'Vídeo, grabación y almacenamiento',
    tools: ['hca_health {what:"recording"|"storage"}', 'hc_video_playback_urls', 'hc_video_download / hc_video_download_status'],
  },
  {
    match: /^s_menu_platform_system/,
    area: 'Configuración del sistema',
    tools: [
      'hca_system {what:"summary"|"ntp"|"storage"|"license"|"schedule"|"integrations"|"guia"}',
      'hca_write {action:"ntp_update"|"setting_set"}',
    ],
  },
  {
    match: /^s_menu_platform_security/,
    area: 'Cuentas, roles y seguridad',
    tools: ['hca_system {what:"security"}'],
  },
  {
    match: /^s_menu_platform_person/,
    area: 'Personas',
    tools: ['hc_person_search'],
  },
  {
    match: /^s_menu_baseacs/,
    area: 'Control de acceso',
    tools: ['hc_acs_groups', 'hc_acs_persons', 'hc_acs_events', 'hc_acs_devices', 'hc_door_list'],
  },
  {
    match: /^s_menu_(visitor|vehiclebiz|attendance|bi|broadcast|evidence|map|devcall|videointercom|platform_vehicle)/,
    area: 'Sin cobertura en HikMCP todavía (solo la UI)',
    tools: [],
  },
];

// Measured navigation rules (V3.1.0.0): the portal is single-spa, so a tour
// cannot simply open a URL.
const NAVIGATION: string[] = [
  'El portal es single-spa: navegar por URL a la ruta de una sección rompe la app. Hay que abrir la pestaña del módulo y luego el ítem del sidebar.',
  'El id de la sección es el id del ítem del sidebar: document.querySelector("li#<id>").click() navega (los ítems no tienen nodo de accesibilidad, así que no hay uid para un clic real).',
  'Las pestañas de módulo y los selects (Vue 3 / Element Plus) sí necesitan un clic real por uid del snapshot de .el-tabs__header; un clic sintético sobre una opción no cambia el valor.',
  'El modal de caducidad de contraseña bloquea los clics reales: ciérralo con un clic sintético en el botón "Ignore" (el wrapper es position:fixed, así que hay que mirar getComputedStyle().display).',
  'Hikui (hik_ui_*) puede conducir todo el flujo; chrome-devtools solo clica por uid.',
];

interface ModuleRef {
  id: string;
  nameKey: string;
  route: string;
}

function moduleFor(route: string, modules: ModuleRef[]): ModuleRef | null {
  if (!route) return null;
  const wanted = segment(route);
  if (!wanted) return null;
  return modules.find((m) => segment(m.route) === wanted) ?? null;
}

export async function runTour(args: z.infer<typeof tourBody>, ctx: TourContext): Promise<unknown> {
  const cfg = ctx.cfg();

  const sectionsEnv = await bbGetEnvelope(cfg, R.allSubMenu, {});
  if (sectionsEnv.code !== 0) {
    throw new Error(`No se pudo leer el mapa de secciones (code ${sectionsEnv.code}: ${describeBbCode(sectionsEnv.code)}).`);
  }
  const allSections = arr(rec(rec(sectionsEnv.data)?.MenuList)?.MenuItem).map((item) => rec(item) ?? {});

  // The navigation tree is nested (categories -> modules): flatten it.
  const modules: ModuleRef[] = [];
  const modulesEnv = await bbGetEnvelope(cfg, R.navigationMenu, navigationMenuBody());
  if (modulesEnv.code === 0) {
    const walk = (items: unknown[]): void => {
      for (const raw of items) {
        const item = rec(raw);
        if (!item) continue;
        if (str(item.Url)) modules.push({ id: str(item.ID), nameKey: str(item.NameKey), route: str(item.Url) });
        walk(arr(item.MenuItem));
      }
    };
    walk(arr(rec(rec(modulesEnv.data)?.NavigationMenuItemList)?.MenuItem));
  }

  const wanted = needles(args.query);
  const hits = allSections.filter((section) => {
    const haystack = fold(`${str(section.ID)} ${str(section.NameKey)} ${str(section.Url)}`);
    return wanted.some((needle) => haystack.includes(needle));
  });

  // Rank before slicing: sections HikMCP can actually act on come first, then
  // the ones whose nameKey/route carries the needle, then the rest. `sort` is
  // stable, so the portal order survives inside each tier. This is what makes
  // "grabación" return the video/recording pages before the attendance
  // "record" reports, which no tool covers.
  const score = (section: Record<string, unknown>): number => {
    const id = str(section.ID);
    const label = fold(`${str(section.NameKey)} ${str(section.Url)}`);
    let points = 0;
    const area = TOOLS_BY_AREA.find((entry) => entry.match.test(id));
    if ((area?.tools?.length ?? 0) > 0) points += 4;
    if (wanted.some((needle) => label.includes(needle))) points += 2;
    if (wanted.some((needle) => fold(id).includes(needle))) points += 1;
    return points;
  };
  const matched = hits.sort((a, b) => score(b) - score(a));

  // The Device plugin is the only one that exposes permission/capability ids per item.
  const deviceMenu = new Map<string, { permissionId: string; controlItemId: string }>();
  if (matched.some((section) => str(section.ID).startsWith('s_menu_devrsc_resource'))) {
    const env = await bbGetEnvelope(cfg, R.subMenus, subMenusBody('s_menu_devrsc_resource'));
    if (env.code === 0) {
      for (const raw of arr(rec(rec(env.data)?.MenuItemList)?.MenuItem)) {
        const item = rec(raw);
        if (!item) continue;
        const flags = {
          permissionId: str(item.ConfiguredPermissionID),
          controlItemId: str(item.ControlItemID),
        };
        if (str(item.ID)) deviceMenu.set(str(item.ID), flags);
        if (str(item.Url)) deviceMenu.set(`route:${str(item.Url)}`, flags);
      }
    }
  }

  const sections = matched.slice(0, args.limit).map((section) => {
    const id = str(section.ID);
    const route = str(section.Url);
    const area = TOOLS_BY_AREA.find((entry) => entry.match.test(id));
    const flags = deviceMenu.get(id) ?? deviceMenu.get(`route:${route}`);
    return {
      id,
      sidebarSelector: id ? `li#${id}` : null,
      nameKey: str(section.NameKey) || null,
      route: route || null,
      module: moduleFor(route, modules),
      area: area?.area ?? null,
      tools: area?.tools ?? [],
      permissionId: flags?.permissionId || null,
      controlItemId: flags?.controlItemId || null,
    };
  });

  return {
    query: args.query,
    matched: matched.length,
    returned: sections.length,
    totalSections: allSections.length,
    modulesKnown: modules.length,
    sections,
    navigation: NAVIGATION,
    note: 'Mapa, no navegador: dice dónde está cada cosa y qué tools la tocan. El Name de las secciones viene vacío del servidor; el texto real es la clave i18n nameKey.',
  };
}
