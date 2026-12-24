import { execSync } from 'node:child_process';
const tracked = execSync('git ls-files', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const bad = tracked.split('\n').map(f => f.trim()).filter(f => f && !/\.env\.example$/.test(f) && /(^|\/)\.env(\.|$)|(^|\/)secrets\/.+\.env$|config\.local\.json|\.pem$|\.key$/.test(f));
if (bad.length) { console.error('BLOCKED: secret files tracked:\n' + bad.join('\n')); process.exit(1); }
console.log('secrets-guard OK');
