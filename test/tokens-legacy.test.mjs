import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

test('concurrent token issuance preserves every client and scoped brain', async () => {
  const issueTokens = fileURLToPath(new URL('../tokens.mjs', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'pac-token-store-test-'));
  try {
    const names = Array.from({ length: 4 }, (_, i) => `test-${i}`);
    const results = await Promise.all(names.map(name => new Promise(resolveResult => {
      const child = spawn(process.execPath, [issueTokens, 'add-client', name], {
        env: { ...process.env, PAC_SECRETS: scratch, PAC_TOKENS_DIR: scratch },
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', data => { stderr += data; });
      child.on('error', error => resolveResult({ code: -1, stderr: error.message }));
      child.on('exit', code => resolveResult({ code, stderr }));
    })));
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    const hashes = JSON.parse(readFileSync(join(scratch, 'tokens.json'), 'utf8'));
    assert.equal(Object.keys(hashes.clients).length, names.length);
    assert.equal(Object.keys(hashes.brains).length, names.length);
    const sha = value => createHash('sha256').update(value).digest('hex');
    for (const name of names) {
      assert.equal(hashes.clients[name], sha(readFileSync(join(scratch, `${name}.token`), 'utf8')));
      assert.deepEqual(hashes.brains[sha(readFileSync(join(scratch, `brain-${name}.token`), 'utf8'))], [name]);
    }
  } finally { rmSync(scratch, { recursive: true }); }
});
