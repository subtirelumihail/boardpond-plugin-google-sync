// Sanity checks run by `npm run check` and CI: the manifest is valid and "main" was built.
import { existsSync, readFileSync } from 'node:fs';

const m = JSON.parse(readFileSync('boardpond-plugin.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const problems = [];
if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(m.id ?? '')) problems.push('id: 2–64 lowercase letters, digits, ".", "-" or "_"');
if (!m.name) problems.push('name is required');
if (!/^\d+\.\d+\.\d+/.test(m.version ?? '')) problems.push('version must look like 1.0.0');
if (m.apiVersion !== 1) problems.push('apiVersion must be 1');
if (!m.main || !existsSync(m.main)) problems.push(`main file "${m.main}" is missing: run npm run build`);
if (pkg.version !== m.version) problems.push(`package.json version (${pkg.version}) and manifest version (${m.version}) differ`);
if (problems.length) {
  console.error('boardpond-plugin.json problems:\n - ' + problems.join('\n - '));
  process.exit(1);
}
console.log(`✓ ${m.name} ${m.version} (${m.id}) is ready`);
