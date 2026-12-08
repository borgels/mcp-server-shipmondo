// How the server is installed and released: from the tarball on the GitHub release, never from npm unless the
// repository opts in. The README must not promise an npm install that does not exist.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

describe('installation', () => {
  it('never tells the reader to fetch the package from npm', () => {
    const readme = read('README.md');
    expect(readme).not.toMatch(/\bnpx\b/);
    // An install by package name would go to the npm registry; an install of a local tarball is fine.
    expect(readme).not.toMatch(/npm (?:install|i)\s+(?:-g\s+|--global\s+)?mcp-server-shipmondo\b/);
    expect(readme).toContain('mcp-server-shipmondo-X.Y.Z.tgz');
  });
});

describe('release workflow', () => {
  const workflow = read('.github/workflows/release.yml');

  it('attaches the packed tarball to the GitHub release of the tag', () => {
    expect(workflow).toContain('gh release upload');
    expect(workflow).toMatch(/contents: write/);
  });

  it('runs every npm and MCP Registry step only when the repository opts in', () => {
    const steps = workflow.split(/\n(?=\s+- (?:name|uses):)/);
    const npmSteps = steps.filter(step => /- name: .*(?:npm|MCP Registry|mcp-publisher|cosign)/.test(step));
    expect(npmSteps.length).toBeGreaterThanOrEqual(3);
    for (const step of npmSteps) expect(step, step.split('\n')[0]).toContain("vars.NPM_PUBLISH == 'true'");
  });
});
