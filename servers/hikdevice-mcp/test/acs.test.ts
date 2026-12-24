// The four AccessControl tools added in Fase A (2026-10-21): capabilities,
// rights/schedules, mask+thermal policy and cards.
//
// They were written from the corpus ("ISAPI Face Recognition Terminals - Value
// Series", ch. 10.x/14.x) and NOT measured on the terminal yet, so every test
// here pins the CONTRACT, not a live result:
//
//   - a read never claims a capability the terminal did not announce,
//   - a write never leaves the terminal without confirmed:true, and never
//     reaches the wire in dry_run,
//   - a write is a read-modify-write, so a partial request cannot silently
//     drop the fields nobody mentioned,
//   - a refusal is reported verbatim (the manual does not document the card
//     request bodies, so the device's own answer is the verdict).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isapiGet, isapiPost, isapiPut, type DeviceProfile } from '@hikmcp/shared';
import { TOOL_DEFS, runTool, visibleTools } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hikmcp/shared')>();
  return {
    ...actual,
    isapiGet: vi.fn(),
    isapiPost: vi.fn(),
    isapiPut: vi.fn(),
    isapiDelete: vi.fn(),
    isapiStream: vi.fn(),
    isapiRequest: vi.fn(),
  };
});

const acsCfg: DeviceProfile = { host: '1.2.3.4', user: 'u', pass: 'p', name: 'acs-1', kind: 'acs' };

afterEach(() => {
  vi.mocked(isapiGet).mockReset();
  vi.mocked(isapiPost).mockReset();
  vi.mocked(isapiPut).mockReset();
});

describe('hd_acs_capabilities', () => {
  const caps = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/capabilities?format=json':
          return { AccessControlCap: { isSupportCardInfo: 'true', isSupportUserRightPlanTemplate: 'true', isSupportCaptureCardInfo: 'false', isSupportThermalStreamData: 'true' } };
        case '/AccessControl/CardInfo/capabilities?format=json':
          return { CardInfoCap: { supportFunction: ['get', 'post', 'delete'], maxRecordNum: 500, numberPerPerson: 5, cardNo: { '@min': 1, '@max': 32 }, cardType: ['normalCard', 'patrolCard'], deleteCard: 'true', deleteAllCard: 'false' } };
        case '/AccessControl/UserRightPlanTemplate/capabilities?format=json':
          return { UserRightPlanTemplate: { templateNo: { '@min': 1, '@max': 16 }, enable: 'true,false' } };
        case '/AccessControl/AcsCfg/capabilities?format=json':
          return { AcsCfg: { voicePrompt: 'true', protocol: 'OSDP', doorStatus: 'normal,sleep,invalid' } };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the four capability routes and normalises the XML booleans', async () => {
    caps();
    const r = (await runTool('hd_acs_capabilities', {}, acsCfg)) as {
      cards: { supported: boolean; capture_supported: boolean; can_delete: boolean; card_no_length: { min: unknown; max: unknown }; functions: string[] };
      rights: { plan_template_supported: boolean; template_no_range: { min: unknown; max: unknown } };
      thermal_stream_supported: boolean;
      acs_cfg_protocol: string;
      unavailable: unknown[];
    };
    expect(r.cards.supported).toBe(true);
    // "false" as a string is truthy: the capability matrix must not claim a
    // feature the terminal just refused.
    expect(r.cards.capture_supported).toBe(false);
    expect(r.cards.can_delete).toBe(true);
    expect(r.cards.card_no_length).toEqual({ min: 1, max: 32 });
    expect(r.rights.plan_template_supported).toBe(true);
    expect(r.rights.template_no_range).toEqual({ min: 1, max: 16 });
    expect(r.thermal_stream_supported).toBe(true);
    expect(r.acs_cfg_protocol).toBe('OSDP');
    expect(r.unavailable).toEqual([]);
  });

  // Measured live 2026-10-21 on a DS-K1T342MFWX-E1: the terminal answers
  // /AccessControl/capabilities with a FLAT object of 121 isSupport* keys plus
  // EmployeeNoInfo and FactoryReset. Reading it through the "first
  // object-valued child" helper landed on EmployeeNoInfo and every flag came
  // back null, so the whole capability matrix was empty on the real device.
  it('reads the FLAT capability object the terminal really answers', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/capabilities?format=json':
          return {
            isSupportCardInfo: 'true',
            isSupportCaptureCardInfo: 'true',
            isSupportUserRightPlanTemplate: 'true',
            isSupportCardRightWeekPlanCfg: 'true',
            isSupportUserRightHolidayGroupCfg: 'true',
            isSupportCardRightHolidayPlanCfg: 'true',
            isSupportThermalStreamData: 'false',
            EmployeeNoInfo: { employeeNo: { '@min': 1, '@max': 32 } },
            FactoryReset: { support: 'false' },
          };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
    const r = (await runTool('hd_acs_capabilities', {}, acsCfg)) as {
      support: Record<string, unknown>;
      cards: { supported: boolean; capture_supported: boolean };
      rights: { plan_template_supported: boolean; week_plan_supported: boolean; holiday_group_supported: boolean; holiday_plan_supported: boolean };
      thermal_stream_supported: boolean;
    };
    expect(r.support.isSupportCardInfo).toBe('true');
    expect(r.cards.supported).toBe(true);
    expect(r.cards.capture_supported).toBe(true);
    expect(r.rights.plan_template_supported).toBe(true);
    expect(r.rights.week_plan_supported).toBe(true);
    expect(r.rights.holiday_group_supported).toBe(true);
    expect(r.rights.holiday_plan_supported).toBe(true);
    expect(r.thermal_stream_supported).toBe(false);
  });

  it('keeps going when one capability route is refused, and names it', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      if (path === '/AccessControl/CardInfo/capabilities?format=json') throw new Error('Device refused this operation (HTTP 403)');
      return { AccessControlCap: { isSupportCardInfo: 'true' }, UserRightPlanTemplate: { templateNo: { '@min': 1, '@max': 16 } } };
    });
    const r = (await runTool('hd_acs_capabilities', {}, acsCfg)) as { unavailable: { resource: string; error: string }[]; cards: { functions: unknown } };
    expect(r.unavailable).toHaveLength(1);
    expect(r.unavailable[0].resource).toBe('/AccessControl/CardInfo/capabilities');
    expect(r.unavailable[0].error).toMatch(/403/);
    expect(r.cards.functions).toBeNull();
  });
});

describe('hd_acs_rights', () => {
  const rightsReads = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/UserRightPlanTemplate/capabilities?format=json':
          return { UserRightPlanTemplate: { templateNo: { '@min': 1, '@max': 3 } } };
        case '/AccessControl/UserRightPlanTemplate/1?format=json':
          return { UserRightPlanTemplate: { enable: 'true', templateName: 'Morning', weekPlanNo: 1, holidayGroupNo: '1' } };
        case '/AccessControl/UserRightWeekPlanCfg/1?format=json':
          return {
            UserRightWeekPlanCfg: {
              enable: 'true',
              WeekPlanCfg: [
                { week: 'Monday', id: 1, enable: 'true', TimeSegment: { beginTime: '08:00:00', endTime: '18:00:00' } },
                { week: 'Tuesday', id: 1, enable: 'false', TimeSegment: { beginTime: '00:00:00', endTime: '00:00:00' } },
              ],
            },
          };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the schedule ids that exist and the week plan as a list', async () => {
    rightsReads();
    const r = (await runTool('hd_acs_rights', { planTemplateNo: 1, weekPlanNo: 1 }, acsCfg)) as {
      template_no_range: { min: number; max: number };
      plan_template: Record<string, unknown>;
      week_plan: { week_plan_cfg: unknown[] };
    };
    expect(r.template_no_range).toEqual({ min: 1, max: 3 });
    expect(r.plan_template.templateName).toBe('Morning');
    expect(r.week_plan.week_plan_cfg).toHaveLength(2);
  });

  it('scan reports which template ids are really configured, so a reference is never invented', async () => {
    rightsReads();
    const r = (await runTool('hd_acs_rights', { scan: true }, acsCfg)) as {
      scan: { checked: number; configured: number[]; unconfigured: number[]; not_readable: number[] };
    };
    expect(r.scan.checked).toBe(3);
    expect(r.scan.configured).toContain(1);
    expect(r.scan.not_readable.length + r.scan.unconfigured.length + r.scan.configured.length).toBe(3);
  });

  // Measured live 2026-10-21 (acs1): the terminal answers 200 with the
  // DEFAULT template for EVERY id, so "answered" is not "exists" and the old
  // scan reported 1024/1024 as present.
  it('scan separates a configured template from the default one that answers 200', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/UserRightPlanTemplate/capabilities?format=json':
          return { UserRightPlanTemplate: { templateNo: { '@min': 1, '@max': 4 } } };
        case '/AccessControl/UserRightPlanTemplate/1?format=json':
          return { UserRightPlanTemplate: { enable: 'true', templateName: 'Turno diurno', weekPlanNo: 1, holidayGroupNo: '1' } };
        case '/AccessControl/UserRightPlanTemplate/2?format=json':
          return { UserRightPlanTemplate: { enable: 'false', templateName: '', weekPlanNo: 0, holidayGroupNo: '' } };
        default:
          throw new Error('unexpected path ' + path);
      }
    });
    const r = (await runTool('hd_acs_rights', { scan: true }, acsCfg)) as {
      scan: { checked: number; configured: number[]; unconfigured: number[]; not_readable: number[] };
    };
    expect(r.scan.configured).toEqual([1]);
    expect(r.scan.unconfigured).toEqual([2]);
    expect(r.scan.not_readable).toEqual([3, 4]);
  });

  it('caps the sweep so a 1..1024 range does not become 1024 round-trips', async () => {
    rightsReads();
    const r = (await runTool('hd_acs_rights', { scan: true, scanMax: 2 }, acsCfg)) as { scan: { checked: number } };
    expect(r.scan.checked).toBe(2);
  });

  it('needs confirmed:true, even for the dry_run preview', async () => {
    await expect(runTool('hd_acs_rights', { set: { planTemplate: { enable: false } }, planTemplateNo: 1 }, acsCfg)).rejects.toThrow(/confirmed/);
    expect(isapiGet).not.toHaveBeenCalled();
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('merges into the current config instead of replacing it', async () => {
    rightsReads();
    const r = (await runTool('hd_acs_rights', { set: { planTemplate: { templateName: 'Night' } }, planTemplateNo: 1, confirmed: true }, acsCfg)) as {
      dry_run: boolean;
      path: string;
      method: string;
      body: { UserRightPlanTemplate: Record<string, unknown> };
    };
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/AccessControl/UserRightPlanTemplate/1?format=json');
    expect(r.method).toBe('PUT');
    // weekPlanNo and enable survive: the terminal replaces the whole resource.
    expect(r.body.UserRightPlanTemplate).toEqual({ enable: 'true', templateName: 'Night', weekPlanNo: 1, holidayGroupNo: '1' });
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('sends the merged body only when the caller opts out of dry_run', async () => {
    rightsReads();
    vi.mocked(isapiPut).mockResolvedValue({ ResponseStatus: { statusCode: 1, statusString: 'OK' } });
    const r = (await runTool('hd_acs_rights', { set: { planTemplate: { templateName: 'Night' } }, planTemplateNo: 1, confirmed: true, dry_run: false }, acsCfg)) as { configured: boolean };
    expect(r.configured).toBe(true);
    expect(vi.mocked(isapiPut).mock.calls[0][1]).toBe('/AccessControl/UserRightPlanTemplate/1?format=json');
    expect(vi.mocked(isapiPut).mock.calls[0][2]).toMatchObject({ UserRightPlanTemplate: { templateName: 'Night', weekPlanNo: 1 } });
  });

  it('refuses the write in readonly mode even when called directly', async () => {
    await expect(runTool('hd_acs_rights', { set: { planTemplate: { enable: false } }, planTemplateNo: 1, confirmed: true }, { ...acsCfg, readOnly: true })).rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('hd_acs_policy', () => {
  const policyReads = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/maskDetection?format=json':
          return { maskDetection: { enable: 'true', strategy: 'tipsAndOpenDoor' } };
        case '/AccessControl/AcsCfg?format=json':
          return { AcsCfg: { thermalEnabled: 'true', highestThermalThreshold: '37.0', lowestThermalThreshold: '35.0', thermalUnit: 'celsius', thermalDoorEnabled: 'false', remoteCheckVerifyMode: 'off' } };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the mask strategy under the key the terminal itself uses', async () => {
    policyReads();
    const r = (await runTool('hd_acs_policy', {}, acsCfg)) as {
      mask: { available: boolean; enable: boolean; strategy: string; strategy_field: string };
      thermal: { enabled: boolean; highest_threshold: string; unit: string };
      remote_check: { verify_mode: string };
    };
    expect(r.mask.available).toBe(true);
    expect(r.mask.enable).toBe(true);
    expect(r.mask.strategy).toBe('tipsAndOpenDoor');
    expect(r.mask.strategy_field).toBe('strategy');
    expect(r.thermal.enabled).toBe(true);
    expect(r.thermal.highest_threshold).toBe('37.0');
    expect(r.thermal.unit).toBe('celsius');
    expect(r.remote_check.verify_mode).toBe('off');
  });

  it('needs confirmed:true for a policy change', async () => {
    await expect(runTool('hd_acs_policy', { set: { maskEnable: false } }, acsCfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('shows the mask body it would send without sending it', async () => {
    policyReads();
    const r = (await runTool('hd_acs_policy', { set: { maskEnable: false, maskStrategy: 'noTipsAndOpenDoor' }, confirmed: true }, acsCfg)) as {
      dry_run: boolean;
      applied: { resource: string; body: Record<string, Record<string, unknown>> }[];
    };
    expect(r.dry_run).toBe(true);
    expect(r.applied).toHaveLength(1);
    expect(r.applied[0].resource).toBe('maskDetection');
    expect(r.applied[0].body.maskDetection).toEqual({ enable: false, strategy: 'noTipsAndOpenDoor' });
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('merges the thermal fields into AcsCfg and leaves the rest alone', async () => {
    policyReads();
    const r = (await runTool('hd_acs_policy', { set: { thermalEnabled: true, highestThermalThreshold: '37.5' }, confirmed: true }, acsCfg)) as {
      applied: { resource: string; body: Record<string, Record<string, unknown>> }[];
    };
    const acsCfgBody = r.applied.find((a) => a.resource === 'AcsCfg')?.body.AcsCfg ?? {};
    expect(acsCfgBody.highestThermalThreshold).toBe(37.5);
    expect(acsCfgBody.thermalUnit).toBe('celsius');
    expect(acsCfgBody.remoteCheckVerifyMode).toBe('off');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses the write in readonly mode even when called directly', async () => {
    await expect(runTool('hd_acs_policy', { set: { maskEnable: true }, confirmed: true }, { ...acsCfg, readOnly: true })).rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('hd_acs_cards', () => {
  it('reads the card count and the card list', async () => {
    // Measured live 2026-10-21 (acs1): the count root is CardInfoCount.
    vi.mocked(isapiGet).mockResolvedValue({ CardInfoCount: { cardNumber: 3 } });
    vi.mocked(isapiPost).mockResolvedValue({
      CardInfoSearch: { responseStatusStrg: 'OK', CardInfo: [{ cardNo: '001', cardType: 'normalCard', employeeNo: '7', name: 'Ana' }] },
    });
    const r = (await runTool('hd_acs_cards', {}, acsCfg)) as { card_number: number; returned: number; cards: { card_no: string; employee_no: string; name: string }[]; search_error: string | null };
    expect(r.card_number).toBe(3);
    expect(r.returned).toBe(1);
    expect(r.cards[0]).toMatchObject({ card_no: '001', employee_no: '7', name: 'Ana' });
    expect(r.search_error).toBeNull();
  });

  it('reads the count from the CardInfoCount root the terminal really sends', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ CardInfoCount: { cardNumber: 1 } });
    vi.mocked(isapiPost).mockResolvedValue({ CardInfoSearch: { responseStatusStrg: 'OK', CardInfo: [] } });
    const r = (await runTool('hd_acs_cards', {}, acsCfg)) as { card_number: number };
    expect(r.card_number).toBe(1);
  });

  it('reports a refused search verbatim instead of pretending there are no cards', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ CardInfo: { cardNumber: 0 } });
    vi.mocked(isapiPost).mockRejectedValue(new Error('Device answered 400 on POST /ISAPI/AccessControl/CardInfo/Search: bad request body'));
    const r = (await runTool('hd_acs_cards', {}, acsCfg)) as { cards: unknown[]; returned: number; search_error: string | null; search_body_sent: unknown };
    expect(r.cards).toEqual([]);
    expect(r.returned).toBe(0);
    expect(r.search_error).toMatch(/400/);
    expect(r.search_body_sent).toHaveProperty('CardInfoSearchCond');
  });

  it('capture reads the card that was just swiped', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      if (path === '/AccessControl/CaptureCardInfo?format=json') return { CardInfo: { cardNo: '555', cardType: 'TypeA_M1', readerID: 1 } };
      return { CardInfo: { cardNumber: 1 } };
    });
    vi.mocked(isapiPost).mockResolvedValue({ CardInfoSearch: { responseStatusStrg: 'OK', CardInfo: [] } });
    const r = (await runTool('hd_acs_cards', { capture: true }, acsCfg)) as { capture: { card_no: string; card_type: string; reader_id: number } };
    expect(r.capture.card_no).toBe('555');
    expect(r.capture.card_type).toBe('TypeA_M1');
    expect(r.capture.reader_id).toBe(1);
  });

  it('adding a card needs confirmed:true and sends nothing before it', async () => {
    await expect(runTool('hd_acs_cards', { action: 'add', cardNo: '001', employeeNo: '7' }, acsCfg)).rejects.toThrow(/confirmed/);
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('shows the card body it would send and does not send it in dry_run', async () => {
    const r = (await runTool('hd_acs_cards', { action: 'add', cardNo: '001', employeeNo: '7', confirmed: true }, acsCfg)) as {
      dry_run: boolean;
      path: string;
      method: string;
      body: { CardInfo: Record<string, unknown> };
    };
    expect(r.dry_run).toBe(true);
    // The terminal's own collection (doc/ISAPI/Control de Acceso) and its
    // /CardInfo/capabilities (supportFunction lists "setUp") are the
    // authority for the write body, not a guess.
    expect(r.path).toBe('/AccessControl/CardInfo/SetUp?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.CardInfo).toEqual({ employeeNo: '7', cardNo: '001', cardType: 'normalCard', checkCardNo: true, checkEmployeeNo: true });
    expect(isapiPost).not.toHaveBeenCalled();
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('deletes a card with the CardInfoDelCond body the terminal advertises', async () => {
    vi.mocked(isapiPut).mockResolvedValue({ ResponseStatus: { statusCode: 1, statusString: 'OK' } });
    const r = (await runTool('hd_acs_cards', { action: 'remove', cardNo: '001', confirmed: true, dry_run: false }, acsCfg)) as { applied: boolean };
    expect(r.applied).toBe(true);
    expect(vi.mocked(isapiPut).mock.calls[0][1]).toBe('/AccessControl/CardInfo/Delete?format=json');
    // {CardInfo:{cardNo}} was the wrong shape: the terminal lists
    // CardInfoDelCond.CardNoList in its capabilities.
    expect(vi.mocked(isapiPut).mock.calls[0][2]).toEqual({ CardInfoDelCond: { CardNoList: [{ cardNo: '001' }] } });
  });

  it('refuses to add a card without the person it belongs to', async () => {
    await expect(runTool('hd_acs_cards', { action: 'add', cardNo: '001', confirmed: true }, acsCfg)).rejects.toThrow(/employeeNo/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses the write in readonly mode even when called directly', async () => {
    await expect(runTool('hd_acs_cards', { action: 'add', cardNo: '001', confirmed: true }, { ...acsCfg, readOnly: true })).rejects.toThrow(/READONLY/);
    expect(isapiPost).not.toHaveBeenCalled();
  });
});

describe('the four tools are hybrid, so the READ side survives READONLY', () => {
  it('declares them without the write flag and keeps them listed in readonly', () => {
    for (const name of ['hd_acs_capabilities', 'hd_acs_rights', 'hd_acs_policy', 'hd_acs_cards']) {
      const def = TOOL_DEFS.find((t) => t.name === name);
      expect(def, `${name} is not in TOOL_DEFS`).toBeTruthy();
      expect(def?.write).toBe(false);
    }
    const visible = visibleTools({ ...acsCfg, readOnly: true });
    for (const name of ['hd_acs_capabilities', 'hd_acs_rights', 'hd_acs_policy', 'hd_acs_cards']) {
      expect(visible).toContain(name);
    }
  });
});

// ---------------------------------------------------------------------------
// The six tools added in Fase 3 (2026-10-21): biometrics, readers, door
// config, groups, intercom and voice. They were written against the ACS
// manuals AND measured on a DS-K1T342MFWX-E1, so these tests pin the shapes
// the terminal really answered with (flat roots, list roots) and the contract
// of every write.
// ---------------------------------------------------------------------------

describe('hd_acs_biometrics', () => {
  const routes = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/FingerPrint/Count?format=json':
          // Measured live: the counter answers with a LIST under one key.
          return { FingerPrintCountList: [{ numberOfFP: 1 }] };
        case '/AccessControl/FingerPrintCfg/capabilities?format=json':
          return { FingerPrintCfg: { maxRecordNum: 3000, fingerType: { '@opt': 'normalFP,hijackFP' }, totalStatus: 1, isSupportSetUp: true } };
        case '/AccessControl/FingerPrint/Delete/capabilities?format=json':
          return { FingerPrintDelete: { mode: { '@opt': 'byEmployeeNo,byCardReader' }, EmployeeNoDetail: { employeeNo: { '@min': 1, '@max': 32 } } } };
        case '/AccessControl/CaptureFingerPrint/capabilities?format=json':
          return { CaptureFingerPrintCond: { fingerNo: 1 }, fingerData: '', fingerNo: 1, fingerPrintQuality: 1 };
        case '/AccessControl/CaptureFaceData/capabilities?format=json':
          return { CaptureFaceDataCond: { captureInfrared: '', dataType: '' }, faceDataUrl: '', captureProgress: '' };
        case '/Intelligent/FDLib/Count?format=json':
          // FLAT root on this firmware, not a wrapper node.
          return { statusCode: 1, statusString: 'OK', FDRecordDataInfo: { FDID: '1', faceLibType: 'blackFD', recordNum: 3 } };
        case '/Intelligent/FDLib/capabilities?format=json':
          return { statusCode: 1, statusString: 'OK', FDMaxNum: 2, FDRecordDataMaxNum: 1500, faceLibType: 'blackFD' };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the fingerprint and face counters with the roots the terminal really sends', async () => {
    routes();
    const r = (await runTool('hd_acs_biometrics', { action: 'status' }, acsCfg)) as {
      fingerprints: { count: number; max_record_num: number };
      face_library_caps: { max_libraries: number; max_records: number };
      errors: unknown[];
    };
    expect(r.fingerprints.count).toBe(1);
    expect(r.fingerprints.max_record_num).toBe(3000);
    expect(r.face_library_caps.max_libraries).toBe(2);
    expect(r.face_library_caps.max_records).toBe(1500);
    expect(r.errors).toEqual([]);
  });

  it('keeps going when one probe is refused, and names the route', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      if (path === '/AccessControl/FingerPrint/Count?format=json') throw new Error('403 Forbidden');
      if (path === '/Intelligent/FDLib/Count?format=json') return { statusCode: 1, FDRecordDataInfo: { FDID: '1', faceLibType: 'blackFD', recordNum: 3 } };
      if (path === '/Intelligent/FDLib/capabilities?format=json') return { statusCode: 1, FDMaxNum: 2 };
      return {};
    });
    const r = (await runTool('hd_acs_biometrics', { action: 'status' }, acsCfg)) as { errors: { resource: string; error: string }[] };
    expect(r.errors.map((e) => e.resource)).toContain('fingerprints');
    expect(r.errors[0]?.error).toContain('403');
  });

  // FDSearch is a POST but it only reads: asking for confirmed:true to LOOK
  // at the faces would make the tool unusable.
  it('searching faces is a read: it does not ask for confirmed', async () => {
    vi.mocked(isapiPost).mockResolvedValue({ statusCode: 1, statusString: 'OK', totalMatches: 1, MatchList: [{ FPID: '7', modelData: 'BASE64TEMPLATE' }] });
    const r = (await runTool('hd_acs_biometrics', { action: 'search_faces', FDID: '1', maxResults: 3, dry_run: false }, acsCfg)) as {
      total_matches: number;
      matches: Record<string, unknown>[];
    };
    expect(r.total_matches).toBe(1);
    expect(r.matches).toEqual([{ FPID: '7' }]);
    expect(vi.mocked(isapiPost).mock.calls[0]?.[1]).toBe('/Intelligent/FDLib/FDSearch?format=json');
  });

  it('never returns the face template (modelData)', async () => {
    vi.mocked(isapiPost).mockResolvedValue({ totalMatches: 1, MatchList: [{ FPID: '7', modelData: 'BASE64TEMPLATE' }] });
    const r = (await runTool('hd_acs_biometrics', { action: 'search_faces', FDID: '1', dry_run: false }, acsCfg)) as { matches: Record<string, unknown>[] };
    expect(JSON.stringify(r)).not.toContain('BASE64TEMPLATE');
  });

  it('deletes a fingerprint with the body the terminal advertises and needs confirmed', async () => {
    await expect(runTool('hd_acs_biometrics', { action: 'delete_fingerprint', employeeNo: '9' }, acsCfg)).rejects.toThrow(/confirmed:true/);
    expect(isapiPut).not.toHaveBeenCalled();
    const r = (await runTool('hd_acs_biometrics', { action: 'delete_fingerprint', employeeNo: '9', confirmed: true, dry_run: true }, acsCfg)) as {
      dry_run: boolean;
      path: string;
      method: string;
      body: { FingerPrintDelete: { mode: string; EmployeeNoDetail: { employeeNo: string } } };
    };
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/AccessControl/FingerPrint/Delete?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.FingerPrintDelete.mode).toBe('byEmployeeNo');
    expect(r.body.FingerPrintDelete.EmployeeNoDetail.employeeNo).toBe('9');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses the write in readonly mode even when called directly', async () => {
    await expect(
      runTool('hd_acs_biometrics', { action: 'delete_fingerprint', employeeNo: '9', confirmed: true, dry_run: true }, { ...acsCfg, readOnly: true }),
    ).rejects.toThrow(/READONLY/);
  });
});

describe('hd_acs_readers', () => {
  const routes = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/CardReaderCfg/1?format=json':
          return { CardReaderCfg: { enable: true, cardReaderName: '', cardReaderFunction: ['fingerPrint', 'face', 'card'], fingerPrintCheckLevel: 5, faceMatchThresholdN: 92, pressTimeout: 10, fingerPrintCapacity: 3000, fingerPrintNum: 1, defaultVerifyMode: 'faceOrFpOrCardOrPw' } };
        case '/AccessControl/CardReaderCfg/capabilities?format=json':
          return { CardReaderCfg: { cardReaderNo: { '@min': 1, '@max': 2 }, defaultVerifyMode: { '@opt': 'card,face,fp' } } };
        case '/AccessControl/CardReaderPlan/1?format=json':
          return { CardReaderPlan: { templateNo: 1 } };
        case '/AccessControl/CardReaderAntiSneakCfg/1?format=json':
          return { CardReaderAntiSneakCfg: { enable: false, followUpCardReader: [] } };
        case '/AccessControl/CardVerificationRule/capabilities?format=json':
          return { CardVerificationRuleCap: { cardNoLenMode: { '@opt': 'full,3Bytes,4Bytes' } } };
        case '/AccessControl/WiegandCfg/wiegandNo/1?format=json':
          // FLAT root on this firmware.
          return { communicateDirection: 'send', wiegandMode: 'wiegand34', enable: 'false', signalInterval: 1, pulseDuration: 100 };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the reader, its plan, the anti-sneak config and the wiegand line', async () => {
    routes();
    const r = (await runTool('hd_acs_readers', { cardReaderNo: 1 }, acsCfg)) as {
      reader: { default_verify_mode: string; functions: string[]; finger_print_capacity: number };
      capabilities: { card_reader_no: { '@min': number } };
      anti_sneak: { enable: boolean };
      wiegand: { wiegand_mode: string };
    };
    expect(r.reader.default_verify_mode).toBe('faceOrFpOrCardOrPw');
    expect(r.reader.functions).toEqual(['fingerPrint', 'face', 'card']);
    expect(r.reader.finger_print_capacity).toBe(3000);
    expect(r.capabilities.card_reader_no['@min']).toBe(1);
    expect(r.anti_sneak.enable).toBe(false);
    // The Wiegand line answers with a flat root and is passed through as the
    // terminal spelled it (no renaming on the way out).
    expect((r.wiegand as unknown as Record<string, unknown>).wiegandMode).toBe('wiegand34');
  });

  it('merges the reader change into the config the terminal had', async () => {
    routes();
    const r = (await runTool('hd_acs_readers', { action: 'card_reader', set: { card_reader: { pressTimeout: 12 } }, confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: { CardReaderCfg: Record<string, unknown> };
    };
    expect(r.path).toBe('/AccessControl/CardReaderCfg/1?format=json');
    expect(r.method).toBe('PUT');
    // The fields nobody mentioned survive: a partial PUT would blank them.
    expect(r.body.CardReaderCfg.defaultVerifyMode).toBe('faceOrFpOrCardOrPw');
    expect(r.body.CardReaderCfg.pressTimeout).toBe(12);
  });

  it('keeps the type the terminal uses (a string "true" stays a string)', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ CardReaderCfg: { enable: 'true', pressTimeout: 10 } });
    const r = (await runTool('hd_acs_readers', { action: 'card_reader', set: { card_reader: { enable: false } }, confirmed: true, dry_run: true }, acsCfg)) as {
      body: { CardReaderCfg: Record<string, unknown> };
    };
    expect(r.body.CardReaderCfg.enable).toBe('false');
  });

  it('needs confirmed:true and refuses the write in readonly mode', async () => {
    await expect(runTool('hd_acs_readers', { action: 'card_reader', set: { card_reader: { pressTimeout: 12 } } }, acsCfg)).rejects.toThrow(/confirmed:true/);
    await expect(
      runTool('hd_acs_readers', { action: 'card_reader', set: { card_reader: { pressTimeout: 12 } }, confirmed: true }, { ...acsCfg, readOnly: true }),
    ).rejects.toThrow(/READONLY/);
  });
});

describe('hd_acs_doors_config', () => {
  const routes = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/Door/param/1?format=json':
          // FLAT root, and it carries the door passwords.
          return { doorName: '', magneticType: 'alwaysClose', openButtonType: 'alwaysOpen', openDuration: 5, enableDoorLock: 'true', stressPassword: 'secret1', superPassword: 'secret2' };
        case '/AccessControl/DoorStatusPlan/1?format=json':
          return { DoorStatusPlan: { templateNo: 1 } };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the door config and never shows the door passwords', async () => {
    routes();
    const r = (await runTool('hd_acs_doors_config', { doorNo: 1 }, acsCfg)) as { door: Record<string, unknown>; status_plan: Record<string, unknown> };
    expect(r.door.magnetic_type).toBe('alwaysClose');
    expect(r.door.open_duration_s).toBe(5);
    expect(JSON.stringify(r)).not.toContain('secret1');
    expect(JSON.stringify(r)).not.toContain('secret2');
    expect(r.status_plan.templateNo).toBe(1);
  });

  it('sends a FLAT door body (the terminal reads it without a wrapper)', async () => {
    routes();
    const r = (await runTool('hd_acs_doors_config', { action: 'door', set: { door: { doorName: 'Puerta prueba' } }, confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: Record<string, unknown>;
    };
    expect(r.path).toBe('/AccessControl/Door/param/1?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.doorName).toBe('Puerta prueba');
    expect(r.body.magneticType).toBe('alwaysClose');
    expect(r.body).not.toHaveProperty('Door');
  });

  it('needs confirmed:true and refuses the write in readonly mode', async () => {
    await expect(runTool('hd_acs_doors_config', { action: 'door', set: { door: { doorName: 'x' } } }, acsCfg)).rejects.toThrow(/confirmed:true/);
    await expect(
      runTool('hd_acs_doors_config', { action: 'door', set: { door: { doorName: 'x' } }, confirmed: true }, { ...acsCfg, readOnly: true }),
    ).rejects.toThrow(/READONLY/);
  });
});

describe('hd_acs_groups', () => {
  const routes = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      switch (path) {
        case '/AccessControl/GroupCfg/1?format=json':
          return { GroupCfg: { enable: false, ValidPeriodCfg: { enable: false, beginTime: '2000-01-01T00:00:00-06:00', endTime: '2037-12-31T23:59:59-06:00' }, groupName: '' } };
        case '/AccessControl/GroupCfg/capabilities?format=json':
          return { GroupCfg: { groupNo: { '@min': 1, '@max': 32 } } };
        case '/AccessControl/VerifyPlanTemplate/1?format=json':
          return { VerifyPlanTemplate: { enable: true, templateName: '', weekPlanNo: 1, holidayGroupNo: '' } };
        case '/AccessControl/VerifyHolidayGroupCfg/1?format=json':
          return { VerifyHolidayGroupCfg: { enable: false, groupName: '', holidayPlanNo: '' } };
        default:
          throw new Error(`unexpected path ${path}`);
      }
    });
  };

  it('reads the group, its range and the verification template', async () => {
    routes();
    const r = (await runTool('hd_acs_groups', { groupNo: 1 }, acsCfg)) as {
      group: { enable: boolean; groupName: string };
      group_capabilities: { groupNo: { '@max': number } };
      verify_plan: { weekPlanNo: number };
      verify_holiday_group: { holidayPlanNo: string };
    };
    expect(r.group.enable).toBe(false);
    expect(r.group_capabilities.groupNo['@max']).toBe(32);
    expect(r.verify_plan.weekPlanNo).toBe(1);
    expect(r.verify_holiday_group.holidayPlanNo).toBe('');
  });

  it('merges the group change instead of replacing the group', async () => {
    routes();
    const r = (await runTool('hd_acs_groups', { action: 'group', set: { group: { groupName: 'Prueba' } }, confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: { GroupCfg: Record<string, unknown> };
    };
    expect(r.path).toBe('/AccessControl/GroupCfg/1?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.GroupCfg.groupName).toBe('Prueba');
    expect(r.body.GroupCfg.ValidPeriodCfg).toBeTruthy();
  });

  it('needs confirmed:true and refuses the write in readonly mode', async () => {
    await expect(runTool('hd_acs_groups', { action: 'group', set: { group: { groupName: 'x' } } }, acsCfg)).rejects.toThrow(/confirmed:true/);
    await expect(
      runTool('hd_acs_groups', { action: 'group', set: { group: { groupName: 'x' } }, confirmed: true }, { ...acsCfg, readOnly: true }),
    ).rejects.toThrow(/READONLY/);
  });
});

describe('hd_acs_intercom', () => {
  it('reads the capability matrix as a flat object of flags', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ isSupportCallerInfo: 'true', isSupportKeyCfg: 'true', isSupportBroadcastRealtime: 'false' });
    const r = (await runTool('hd_acs_intercom', { section: 'capabilities' }, acsCfg)) as { support: Record<string, boolean> };
    expect(r.support.isSupportCallerInfo).toBe(true);
    expect(r.support.isSupportBroadcastRealtime).toBe(false);
  });

  it('reads the caller, the call status and the key config', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      if (path === '/VideoIntercom/callerInfo?format=json') return { CallerInfo: { buildingNo: 1, floorNo: 1, devNo: 255, status: 'idle' } };
      if (path === '/VideoIntercom/callStatus?format=json') return { CallStatus: { status: 'idle' } };
      if (path === '/VideoIntercom/keyCfg?format=json&type=virtualKey') return { KeyCfg: [{ id: 1, callMethod: 'manualCallNumber', keyType: 'call' }] };
      throw new Error(`unexpected path ${path}`);
    });
    const caller = (await runTool('hd_acs_intercom', { section: 'caller' }, acsCfg)) as { caller: { device_no: number; status: string } };
    expect(caller.caller.device_no).toBe(255);
    expect(caller.caller.status).toBe('idle');
    const st = (await runTool('hd_acs_intercom', { section: 'call_status' }, acsCfg)) as { call_status: string };
    expect(st.call_status).toBe('idle');
    const keys = (await runTool('hd_acs_intercom', { section: 'keys' }, acsCfg)) as { returned: number };
    expect(keys.returned).toBe(1);
  });

  it('never shows the SIP password', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ DeviceCommunication: { regNumber: '10010100000', regPassword: 'hunter2', ServerAddressList: [{ id: 2, unitType: 'sip', ipAddress: '0.0.0.0' }] } });
    const r = (await runTool('hd_acs_intercom', { section: 'sip' }, acsCfg)) as { sip: { registered_number: string } };
    expect(r.sip.registered_number).toBe('10010100000');
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });

  it('is a read-only tool: it is not declared as a write', () => {
    const def = TOOL_DEFS.find((t) => t.name === 'hd_acs_intercom');
    expect(def).toBeTruthy();
    expect(def?.write).toBe(false);
  });
});

describe('hd_acs_voice', () => {
  const routes = () => {
    vi.mocked(isapiGet).mockImplementation(async (_c, path: string) => {
      if (path === '/AccessControl/customPrompt?format=json') {
        return { enabled: false, PromptList: [{ promptType: 'stranger', promptContent: '' }, { promptType: 'authenticationSuccess', promptContent: '' }] };
      }
      if (path === '/AccessControl/AccessControlCustomAudioMgr/CustomAudioParams?format=json') {
        return { customAudioList: [{ customAudioType: 'callCenter', enabled: true }, { customAudioType: 'verifyFailed', enabled: false }] };
      }
      throw new Error(`unexpected path ${path}`);
    });
  };

  it('reads the prompt and the custom audio with the flat roots the terminal sends', async () => {
    routes();
    const r = (await runTool('hd_acs_voice', {}, acsCfg)) as {
      prompt: { enabled: boolean; prompts: { type: string }[] };
      audio: { type: string; enabled: boolean }[];
    };
    expect(r.prompt.enabled).toBe(false);
    expect(r.prompt.prompts[0]?.type).toBe('stranger');
    expect(r.audio.find((a) => a.type === 'verifyFailed')?.enabled).toBe(false);
  });

  it('sends a prompt body without a root node and keeps the other prompts', async () => {
    routes();
    const r = (await runTool('hd_acs_voice', { action: 'prompt', set: { prompt: { enabled: true, PromptList: [{ promptType: 'stranger', promptContent: 'Pase a RRHH' }] } }, confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: { enabled: boolean; PromptList: { promptType: string; promptContent: string }[] };
    };
    expect(r.path).toBe('/AccessControl/customPrompt?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.enabled).toBe(true);
    expect(r.body.PromptList.find((p) => p.promptType === 'stranger')?.promptContent).toBe('Pase a RRHH');
    // The prompts nobody mentioned are not blanked.
    expect(r.body.PromptList.find((p) => p.promptType === 'authenticationSuccess')).toBeTruthy();
    expect(r.body).not.toHaveProperty('customPrompt');
  });

  it('needs confirmed:true and refuses the write in readonly mode', async () => {
    await expect(runTool('hd_acs_voice', { action: 'prompt', set: { prompt: { enabled: true } } }, acsCfg)).rejects.toThrow(/confirmed:true/);
    await expect(
      runTool('hd_acs_voice', { action: 'prompt', set: { prompt: { enabled: true } }, confirmed: true }, { ...acsCfg, readOnly: true }),
    ).rejects.toThrow(/READONLY/);
  });
});

describe('hd_acs_users can edit and delete a person', () => {
  const search = () => {
    vi.mocked(isapiPost).mockResolvedValue({
      UserInfoSearch: {
        responseStatusStrg: 'OK',
        numOfMatches: 1,
        totalMatches: 1,
        UserInfo: [{ employeeNo: '1', name: 'Tony', userType: 'normal', password: '0505', doorRight: '1', Valid: { enable: true, beginTime: '2000-01-01T00:00:00', endTime: '2037-12-31T23:59:59' } }],
      },
    });
  };

  it('modifies a person with a read-modify-write: the record the terminal had, with the new fields on top', async () => {
    search();
    const r = (await runTool('hd_acs_users', { action: 'modify', employeeNo: '1', name: 'Tony N', confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: { UserInfo: Record<string, unknown> };
    };
    expect(r.path).toBe('/AccessControl/UserInfo/Modify?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.UserInfo.name).toBe('Tony N');
    expect(r.body.UserInfo.doorRight).toBe('1');
    // The password of the person is not echoed back into the chat.
    expect(r.body.UserInfo.password).not.toBe('0505');
  });

  it('deletes a person with the UserInfoDelCond body the collection shows', async () => {
    const r = (await runTool('hd_acs_users', { action: 'delete', employeeNo: '1', confirmed: true, dry_run: true }, acsCfg)) as {
      path: string;
      method: string;
      body: { UserInfoDelCond: { EmployeeNoList: { employeeNo: string }[] } };
    };
    expect(r.path).toBe('/AccessControl/UserInfo/Delete?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.UserInfoDelCond.EmployeeNoList[0]?.employeeNo).toBe('1');
  });

  it('needs confirmed:true and refuses the write in readonly mode', async () => {
    await expect(runTool('hd_acs_users', { action: 'delete', employeeNo: '1' }, acsCfg)).rejects.toThrow(/confirmed:true/);
    await expect(runTool('hd_acs_users', { action: 'modify', employeeNo: '1', confirmed: true }, { ...acsCfg, readOnly: true })).rejects.toThrow(/READONLY/);
  });
});

describe('the Fase 3 tools are hybrid and stay listed in readonly', () => {
  it('declares them without the write flag and keeps them visible', () => {
    for (const name of ['hd_acs_biometrics', 'hd_acs_readers', 'hd_acs_doors_config', 'hd_acs_groups', 'hd_acs_voice', 'hd_acs_users']) {
      const def = TOOL_DEFS.find((t) => t.name === name);
      expect(def, `${name} is not in TOOL_DEFS`).toBeTruthy();
      expect(def?.write).toBe(false);
    }
    const visible = visibleTools({ ...acsCfg, readOnly: true });
    for (const name of ['hd_acs_biometrics', 'hd_acs_readers', 'hd_acs_doors_config', 'hd_acs_groups', 'hd_acs_voice', 'hd_acs_intercom', 'hd_acs_users']) {
      expect(visible).toContain(name);
    }
  });
});
