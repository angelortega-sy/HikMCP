import { describe, expect, it } from 'vitest';
import { guide, type GuideReader } from '../src/guide.js';

// Same contract as guide.test.ts: the guide only interprets what the reader
// returns, never writes, and only offers a fix for a curated field. Records are
// the ones measured on the lab (2026-12-11, HikCentral Professional V3.1.0.0).

const reader = (byLabel: Record<string, unknown>, seen: string[] = []): GuideReader =>
  async (label, path) => {
    seen.push(path);
    if (!(label in byLabel)) {
      return { degraded: { section: label, path, code: 217, meaning: 'ruta no legible' } };
    }
    return { data: byLabel[label] };
  };

const NTP_OK = {
  Enable: 1,
  TimeSyncMode: 2,
  NTPServerAddress: '10.0.0.1',
  NTPServerPort: 123,
  SynchronizationIntervaTime: 60,
  LocalSyncToAllManagerDevice: 1,
  CurrentTimeZone: 'Europe/Madrid',
  LocalTime: '2026-12-11 13:18:28',
};

describe('guide ntp', () => {
  it('blocks when NTP is off and the server is empty', async () => {
    const g = await guide(
      'ntp',
      reader({ ntp: { ...NTP_OK, Enable: 0, NTPServerAddress: '', LocalSyncToAllManagerDevice: 0 } }),
    );
    expect(g.verdict).toBe('bloqueado');
    const enabled = g.checks.find((c) => c.id === 'ntp_enabled')!;
    expect(enabled.state).toBe('fail');
    expect(enabled.fix?.args).toMatchObject({ action: 'ntp_update', ntpEnable: true, confirmed: true, dry_run: false });
    expect(enabled.fix?.needsPhrase).toBeUndefined();
    const server = g.checks.find((c) => c.id === 'ntp_server')!;
    expect(server.state).toBe('fail');
    expect(server.fix).toBeNull();
    expect(server.cannotFix).toContain('ntpServerAddress');
  });

  it('offers the device sync fix and says nothing is wrong when everything is set', async () => {
    const g = await guide('ntp', reader({ ntp: { ...NTP_OK, LocalSyncToAllManagerDevice: 0 } }));
    expect(g.verdict).toBe('incompleto');
    expect(g.checks.find((c) => c.id === 'ntp_devices')!.fix?.args).toMatchObject({ ntpLocalSyncToAllDevices: true });

    const ok = await guide('ntp', reader({ ntp: NTP_OK }));
    expect(ok.verdict).toBe('correcto');
    expect(ok.canDo).toHaveLength(0);
  });

  it('never proposes a value for the undocumented sync mode', async () => {
    const g = await guide('ntp', reader({ ntp: NTP_OK }));
    const mode = g.checks.find((c) => c.id === 'ntp_mode')!;
    expect(mode.fix).toBeNull();
    expect(mode.cannotFix).toContain('TimeSyncMode');
  });

  it('reports sin_datos when the route cannot be read', async () => {
    const g = await guide('ntp', reader({}));
    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(1);
  });
});

describe('guide almacenamiento', () => {
  const OBJECT = { Enable: 1, LimitSpace: 5, EnableLimitSpace: 0, EnableCover: 0 };
  const PICTURE = { LimitSpace: 5, EnableLimitSpace: 0 };
  const CLOUD = { Enable: 1 };
  const INFO = {
    PictureDiskInfoList: {
      PictureDiskInfo: [{ DiskPartition: 'C:\\', DiskType: 1, FreeSpace: 256, FreeSpaceType: 3, TotalSpace: 475, TotalSpaceType: 3 }],
    },
  };
  const BUCKETS = {
    LocalStorageBucket: {
      BucketInfoList: [{ ID: 1, Name: 'vsm_local_pool', Location: 'C:\\', CoverType: 1, Size: 475, RemainingSize: 256, SpaceType: 3, Limit: 0, BucketType: 1 }],
    },
  };

  it('warns when the object disk has neither limit nor overwrite and offers the curated fix', async () => {
    const g = await guide(
      'almacenamiento',
      reader({
        object_disk_config: OBJECT,
        picture_disk_config: PICTURE,
        local_cloud_storage: CLOUD,
        pictureDiskInfo: INFO,
        localStorageBucket: BUCKETS,
      }),
    );
    expect(g.verdict).toBe('incompleto');
    const obj = g.checks.find((c) => c.id === 'object_disk')!;
    expect(obj.state).toBe('warn');
    expect(obj.fix?.args).toMatchObject({ action: 'setting_set', setting: 'object_disk_config', fields: { EnableCover: 1 } });
    expect(obj.fix?.needsPhrase).toBe('CAMBIA object_disk_config');
  });

  it('blocks when a pool has no space left and refuses to invent a fix', async () => {
    const g = await guide(
      'almacenamiento',
      reader({
        object_disk_config: OBJECT,
        picture_disk_config: { ...PICTURE, EnableLimitSpace: 1 },
        local_cloud_storage: CLOUD,
        pictureDiskInfo: INFO,
        localStorageBucket: {
          LocalStorageBucket: { BucketInfoList: [{ Name: 'vsm_local_pool', Size: 475, RemainingSize: 0, SpaceType: 3 }] },
        },
      }),
    );
    const pools = g.checks.find((c) => c.id === 'storage_pools')!;
    expect(pools.state).toBe('fail');
    expect(pools.fix).toBeNull();
    expect(g.cannotDo.join(' ')).toContain('UI');
  });

  it('reads only the five storage routes', async () => {
    const seen: string[] = [];
    await guide(
      'almacenamiento',
      reader(
        {
          object_disk_config: OBJECT,
          picture_disk_config: PICTURE,
          local_cloud_storage: CLOUD,
          pictureDiskInfo: INFO,
          localStorageBucket: BUCKETS,
        },
        seen,
      ),
    );
    expect(seen).toHaveLength(5);
    expect(seen.some((p) => p.endsWith('Storage/PictureDiskInfo'))).toBe(true);
    expect(seen.some((p) => p.endsWith('Storage/LocalStorageBucket'))).toBe(true);
  });
});
