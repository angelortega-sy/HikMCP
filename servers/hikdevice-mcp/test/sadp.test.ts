import { describe, expect, it } from 'vitest';
import {
  buildActivateXml,
  buildSetNetworkXml,
  normalizeMac,
  parseProbeMatch,
  redactSadpXml,
  xmlEscape,
} from '../src/sadp.js';

describe('SADP XML helpers', () => {
  it('escapes XML text', () => {
    expect(xmlEscape(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
  });

  it('normalizes MACs and leaves unknown formats alone', () => {
    expect(normalizeMac('4c-bd-8f-61-cc-5c')).toBe('4C:BD:8F:61:CC:5C');
    expect(normalizeMac('4C:BD:8F:61:CC:5C')).toBe('4C:BD:8F:61:CC:5C');
    expect(normalizeMac(null)).toBeNull();
  });

  it('parses a ProbeMatch with the fields SADP sends', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <ProbeMatch>
        <Uuid>abc-123</Uuid>
        <Types>inquiry</Types>
        <DeviceType>NVR</DeviceType>
        <DeviceDescription>DS-7616NXI-K2/16P/VPro</DeviceDescription>
        <DeviceSN>GR7399999</DeviceSN>
        <MAC>4c-bd-8f-61-cc-5c</MAC>
        <IPv4Address>192.168.10.164</IPv4Address>
        <IPv4SubnetMask>255.255.255.0</IPv4SubnetMask>
        <IPv4Gateway>192.168.10.1</IPv4Gateway>
        <DHCP>false</DHCP>
        <CommandPort>8000</CommandPort>
        <HttpPort>80</HttpPort>
        <SDKOverTLSPort>8443</SDKOverTLSPort>
        <SoftwareVersion>V4.90.310</SoftwareVersion>
        <DSPVersion>V5.0</DSPVersion>
        <BootTime>2026-01-28T10:00:00Z</BootTime>
        <Activated>true</Activated>
        <SupportHCPlatform>true</SupportHCPlatform>
        <HCPlatformEnable>false</HCPlatformEnable>
        <AnalogChannelNum>0</AnalogChannelNum>
        <DigitalChannelNum>16</DigitalChannelNum>
      </ProbeMatch>`;

    expect(parseProbeMatch(xml)).toMatchObject({
      ip: '192.168.10.164',
      mac: '4C:BD:8F:61:CC:5C',
      serial: 'GR7399999',
      model: 'DS-7616NXI-K2/16P/VPro',
      deviceType: 'NVR',
      firmware: 'V4.90.310',
      activated: true,
      dhcp: false,
      ipv4: { address: '192.168.10.164', subnetMask: '255.255.255.0', gateway: '192.168.10.1' },
      ports: { command: 8000, http: 80, sdkOverTls: 8443 },
      supportHcPlatform: true,
      hcPlatformEnable: false,
      digitalChannels: 16,
      uuid: 'abc-123',
    });
  });

  it('rejects unrelated or empty packets', () => {
    expect(parseProbeMatch('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>')).toBeNull();
    expect(parseProbeMatch('<ProbeMatch><Uuid>x</Uuid></ProbeMatch>')).toBeNull();
  });

  it('masks sensitive tags in a dry-run echo', () => {
    const xml = '<Probe><Password>secret</Password><Code>1234</Code><SecurityCode>abcd</SecurityCode><MAC>AA</MAC></Probe>';
    expect(redactSadpXml(xml)).toBe('<Probe><Password>***</Password><Code>***</Code><SecurityCode>***</SecurityCode><MAC>AA</MAC></Probe>');
  });
});

describe('SADP command XML', () => {
  it('builds an activate probe with a normalized MAC', () => {
    const xml = buildActivateXml('4c-bd-8f-61-cc-5c', 'Passw0rd!');
    expect(xml).toContain('<Types>activate</Types>');
    expect(xml).toContain('<MAC>4C:BD:8F:61:CC:5C</MAC>');
    expect(xml).toContain('<Password>Passw0rd!</Password>');
    expect(redactSadpXml(xml)).toContain('<Password>***</Password>');
    expect(redactSadpXml(xml)).not.toContain('Passw0rd!');
  });

  it('builds a network update probe with all target fields', () => {
    const xml = buildSetNetworkXml({
      mac: '4C:BD:8F:61:CC:5C',
      password: 'Passw0rd!',
      ip: '192.168.10.170',
      mask: '255.255.255.0',
      gateway: '192.168.10.1',
      dhcp: false,
      commandPort: 8000,
      httpPort: 80,
      uuid: 'uuid-2',
    });
    expect(xml).toContain('<Types>update</Types>');
    expect(xml).toContain('<PWErrorParse>true</PWErrorParse>');
    expect(xml).toContain('<IPv4Address>192.168.10.170</IPv4Address>');
    expect(xml).toContain('<IPv4SubnetMask>255.255.255.0</IPv4SubnetMask>');
    expect(xml).toContain('<IPv4Gateway>192.168.10.1</IPv4Gateway>');
    expect(xml).toContain('<DHCP>false</DHCP>');
    expect(xml).toContain('<CommandPort>8000</CommandPort>');
    expect(xml).toContain('<HttpPort>80</HttpPort>');
    expect(redactSadpXml(xml)).not.toContain('Passw0rd!');
  });
});
