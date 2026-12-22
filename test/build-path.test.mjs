import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('packager resolves native paths containing spaces, non-ASCII, # and %', () => {
  const repo = mkdtempSync(join(tmpdir(), 'MeloX 独立 # % '));
  try {
    copyFileSync(new URL('../build.mjs', import.meta.url), join(repo, 'build.mjs'));
    // Stop before producing any archive. Reaching the VERSION guard proves we read the physical file.
    writeFileSync(join(repo, 'VERSION'), 'sentinel-invalid');
    const result = spawnSync(process.execPath, [join(repo, 'build.mjs')], {encoding:'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /VERSION must use x.x.x.x, got sentinel-invalid/);
  } finally {
    rmSync(repo, {recursive:true, force:true});
  }
});
