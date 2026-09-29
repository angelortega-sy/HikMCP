import { execSync } from 'node:child_process';
const tracked = execSync('git ls-files 2>nul || echo ""', { encoding: 'utf8' });
const bad = tracked.split('\n').map(f => f.trim()).filter(f => f && !/\.env\.example$/.test(f) && /(^|\/)\.env(\.|$)|config\.local\.json|\.pem$|\.key$/.test(f));
if (bad.length) { console.error('BLOCKED: secret files tracked:\n' + bad.join('\n')); process.exit(1); }
console.log('secrets-guard OK');
