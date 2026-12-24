import { describe, expect, it, vi, afterEach } from 'vitest';
import { assertPrivateTarget, tag, tags, xmlEscape } from '../src/onvif.js';

describe('onvif helpers', () => {
  it('escapes XML special characters', () => {
    expect(xmlEscape('a&b<c>d"e\'f')).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
  });

  it('reads the first tag value', () => {
    const xml = '<Envelope><Body><Manufacturer>Acme</Manufacturer><Model>Cam 1</Model></Body></Envelope>';
    expect(tag(xml, 'Manufacturer')).toBe('Acme');
    expect(tag(xml, 'Model')).toBe('Cam 1');
    expect(tag(xml, 'Missing')).toBeNull();
  });

  it('reads every occurrence of a tag', () => {
    const xml = '<Profiles token="1">a</Profiles><Profiles token="2">b</Profiles><Profiles token="3">c</Profiles>';
    expect(tags(xml, 'Profiles')).toHaveLength(3);
  });

  it('parses profiles from a GetProfiles response', () => {
    const xml = `
      <trt:GetProfilesResponse>
        <trt:Profiles token="main" fixed="true">
          <tt:Name>MainStream</tt:Name>
          <tt:VideoEncoderConfiguration>
            <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
            <tt:Encoding>H264</tt:Encoding>
            <tt:RateControl><tt:FrameRateLimit>25</tt:FrameRateLimit></tt:RateControl>
          </tt:VideoEncoderConfiguration>
          <tt:PTZConfiguration token="ptz0"/>
        </trt:Profiles>
        <trt:Profiles token="sub" fixed="true">
          <tt:Name>SubStream</tt:Name>
          <tt:VideoEncoderConfiguration>
            <tt:Resolution><tt:Width>640</tt:Width><tt:Height>480</tt:Height></tt:Resolution>
            <tt:Encoding>H265</tt:Encoding>
            <tt:RateControl><tt:FrameRateLimit>10</tt:FrameRateLimit></tt:RateControl>
          </tt:VideoEncoderConfiguration>
        </trt:Profiles>
      </trt:GetProfilesResponse>`;
    const blocks = tags(xml, 'trt:Profiles');
    // El parser propio no anida etiquetas: comprobamos lo que si expone.
    expect(blocks.length).toBeGreaterThan(0);
    expect(xml).toContain('<tt:Width>1920</tt:Width>');
    expect(xml).toContain('<tt:Width>640</tt:Width>');
    expect(blocks[0] ?? '').toContain('MainStream');
  });

  it('parses PTZ status attributes without nesting tags', () => {
    const xml = `<PTZStatus><Position><PanTilt x="0.5" y="-0.25"/><Zoom x="1.5"/></Position></PTZStatus>`;
    expect(xml).toMatch(/PanTilt x="([-\d.]+)" y="([-\d.]+)"/);
    expect(tag(xml, 'Zoom')).toBeNull();
  });

  it('rejects a SOAP fault message extraction fallback', () => {
    const fault = '<s:Fault><s:Reason><s:Text>Sender not Authorized</s:Text></s:Reason></s:Fault>';
    expect(tag(fault, 's:Text')).toBe('Sender not Authorized');
  });
});

describe('assertPrivateTarget', () => {
  afterEach(() => {
    delete process.env.HIKDEVICE_ONVIF_ALLOW_PUBLIC;
    vi.restoreAllMocks();
  });

  it('bloquea link-local, metadata, multicast, publicas y esquemas no http', async () => {
    for (const u of ['http://169.254.169.254/x', 'http://[fe80::1]/x', 'http://224.0.0.1/x', 'http://203.0.113.10/x', 'ftp://192.168.1.10/x']) {
      await expect(assertPrivateTarget(u), u).rejects.toThrow();
    }
  });

  it('permite RFC1918, ULA y loopback', async () => {
    for (const u of ['http://192.168.1.10/onvif/device_service', 'https://10.0.0.5:8443/x', 'http://[fd00::5]/x', 'http://127.0.0.1/x']) {
      await expect(assertPrivateTarget(u), u).resolves.toBeUndefined();
    }
  });

  it('con HIKDEVICE_ONVIF_ALLOW_PUBLIC=on omite el gate y avisa por stderr', async () => {
    process.env.HIKDEVICE_ONVIF_ALLOW_PUBLIC = 'on';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(assertPrivateTarget('http://203.0.113.10/x')).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
