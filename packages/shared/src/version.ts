// Single source of truth for the release version. The three MCP servers
// report this in `new McpServer({ version })`, and
// `scripts/check-versions.mjs` asserts every package.json in the monorepo
// matches it. To release: bump here, sync the package.json files, run
// `pnpm check-versions`. See AGENTS.md (Versiones semver) for what each
// bump level means.
export const VERSION = '1.10.0';
