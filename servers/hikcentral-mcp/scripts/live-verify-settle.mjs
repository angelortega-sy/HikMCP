// Verificación EN VIVO del fix de saveDownload(): baja el clip del gateway y
// comprueba que lo que llega a disco es un MP4 de verdad (ftyp), no el cuerpo
// provisional (IMKH) que el gateway sirve en el instante del percent 100.
//
// Manual, fuera de la suite de tests.
// Run: node servers/hikcentral-mcp/scripts/live-verify-settle.mjs
// Necesita HIKCENTRAL_HOST / HIKCENTRAL_APPKEY / HIKCENTRAL_APPSECRET en el
// entorno o en el .env (lo carga solo). Para gateways locales con certificado
// autofirmado: NODE_TLS_REJECT_UNAUTHORIZED=0.
import { hcPost, readConfig, loadEnvFile } from '@hikmcp/shared';
import { saveDownload, pollDownloadStatus } from '../dist/tools.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

loadEnvFile(process.env);
process.env.HIKCENTRAL_TIMEOUT_MS ??= '60000';

const cfg = readConfig(process.env);
console.log('gateway:', cfg.host);

const CAM = process.env.SETTLE_CAMERA ?? '316';
const begin = process.env.SETTLE_BEGIN ?? '2026-10-20T11:05:00-06:00';
const end = process.env.SETTLE_END ?? '2026-10-20T11:06:00-06:00';

const pb = await hcPost(cfg, '/api/video/v1/cameras/playbackURLs', {
  cameraIndexCode: CAM, beginTime: begin, endTime: end, recordType: '0',
  protocol: 'rtsp', transmode: '1', uuid: '', requestWebsocketProtocol: 0,
  mergeSegment: 0, storageLocation: 0, internationalStandardTime: 0,
});
const dl = await hcPost(cfg, '/api/video/v1/download', {
  url: pb.url, authentication: pb.authentication, beginTime: begin, endTime: end, videoType: 1,
});
const downloadID = dl.downloadID;
console.log('downloadID:', downloadID);

const { status, attempts, waited_ms } = await pollDownloadStatus(cfg, downloadID, 60_000);
console.log(`poll: percent=${status?.percent} attempts=${attempts} waited_ms=${waited_ms}`);

const t0 = Date.now();
const saved = await saveDownload(cfg, downloadID, status.url);
const buf = readFileSync(saved.file);
const head = buf.subarray(0, 12);
console.log(`save: attempts=${saved.attempts} bytes=${saved.bytes} en ${Date.now() - t0} ms`);
console.log(`file: ${saved.file}`);
console.log(`head: ${head.toString('hex')} -> "${head.subarray(4, 8).toString('latin1')}"`);
console.log(`sha256: ${createHash('sha256').update(buf).digest('hex')}`);
console.log(`VEREDICTO: ${head.subarray(4, 8).toString('latin1') === 'ftyp' ? 'MP4 REAL OK' : 'SIGUE SIENDO PROVISIONAL'}`);
