import assert from 'node:assert/strict';
import test from 'node:test';
import { BROAD_SIDS, weakAclFindings } from './acl.mjs';

const stat = (mode) => () => ({ mode });
test('POSIX: 0o644 es WEAK_ACL y 0o600 no', () => {
  const f = weakAclFindings({ paths: ['/x/a.env', '/x/b.env'], platform: 'linux', stat: (p) => ({ mode: p.endsWith('a.env') ? 0o644 : 0o600 }) });
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'WEAK_ACL');
  assert.equal(f[0].severity, 'warn');
});
test('win32: un SID amplio es WEAK_ACL nombrando el SID', () => {
  const f = weakAclFindings({ paths: ['C:\\x\\a.env'], platform: 'win32', stat: () => ({ mode: 0o666 }), aclSids: () => ['S-1-5-32-545'] });
  assert.equal(f[0].code, 'WEAK_ACL');
  assert.ok(f[0].message.includes('S-1-5-32-545'));
  assert.ok(BROAD_SIDS.includes('S-1-5-32-545'));
});
test('win32: si no se puede determinar, WEAK_ACL_UNVERIFIED y nunca ok', () => {
  const f = weakAclFindings({ paths: ['C:\\x\\a.env'], platform: 'win32', stat: () => ({ mode: 0o666 }), aclSids: () => { throw new Error('locale'); } });
  assert.equal(f[0].code, 'WEAK_ACL_UNVERIFIED');
  assert.equal(f[0].severity, 'info');
  assert.ok(!f.some((x) => x.severity === 'ok'));
});
test('todo correcto: un unico ok', () => {
  const f = weakAclFindings({ paths: ['/x/a.env'], platform: 'linux', stat: stat(0o600) });
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'ok');
});
