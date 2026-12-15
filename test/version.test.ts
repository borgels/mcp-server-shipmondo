import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PACKAGE_VERSION, USER_AGENT } from '../src/version.js';

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, unknown>;
}

describe('version and package metadata', () => {
  const pkg = readJson('../package.json') as { name: string; version: string; mcpName: string };

  it('keeps the version constant in sync with package.json', () => {
    expect(PACKAGE_VERSION).toBe(pkg.version);
    expect(USER_AGENT).toBe(`${pkg.name}/${pkg.version}`);
  });

  it('keeps server.json in sync with package.json', () => {
    const server = readJson('../server.json') as { name: string; version: string };
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
  });

  it('names no npm package in server.json, since the package is not published on npm', () => {
    const server = readJson('../server.json') as { packages?: Array<{ registryType: string }> };
    expect((server.packages ?? []).some(p => p.registryType === 'npm')).toBe(false);
    expect(JSON.stringify(server)).not.toMatch(/\bnpx\b/);
    // The registry needs an install option: the README's quick start, which installs from the GitHub release.
    expect((server as { websiteUrl?: string }).websiteUrl).toBe('https://github.com/borgels/mcp-server-shipmondo#quick-start');
  });
});
