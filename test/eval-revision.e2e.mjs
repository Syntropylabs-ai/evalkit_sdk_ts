// Eval() sends the commit and pull request it runs on as `revision`, so the server never picks a run of the
// same code as its automatic baseline: a retried pull request is compared with main's run, not its own.
import assert from 'node:assert';
import http from 'node:http';

const RULE = '665f0c1234567890abcdef12';
const SHA = '4f1c2a9e0b7d6c5a3e2f1d0c9b8a7f6e5d4c3b2a';
const CI_VARS = ['GITHUB_SHA', 'GITHUB_REF', 'CI_COMMIT_SHA', 'CI_MERGE_REQUEST_IID'];
const fail = (m) => { console.error('FAIL:', m); process.exit(1); };
setTimeout(() => fail('timeout'), 30000);

let mode = 'append';
const requests = [];
const api = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    // The CLI points span export at the same URL; those gzip batches are not part of this test.
    if (req.url.startsWith('/v1/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    const body = JSON.parse(raw || '{}');
    requests.push({ path: req.url, body });
    let status = 404;
    let payload = { statusCode: 404, message: `Cannot POST ${req.url}` };
    if (req.url === '/evaluation-runs' && 'rows' in body) {
      status = 200;
      payload = { jobId: 'job_1', name: body.name, totalRows: body.rows.length, averageScore: 1, passRate: 1, gateResult: null, comparison: null, results: [] };
    } else if (req.url === '/evaluation-runs') {
      status = 201;
      payload = { runId: 'run_1', url: 'https://app.test/runs/run_1' };
    } else if (req.url.endsWith('/rows') && mode === 'append') {
      status = 202;
      payload = { accepted: body.rows.length };
    } else if (req.url.endsWith('/complete')) {
      status = 200;
      payload = { runId: 'run_1', jobId: 'job_1', totalRows: 1, averageScore: 1, passRate: 1, gateResult: null, results: [] };
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${api.address().port}`;

const evalkit = await import('../dist/index.mjs');
evalkit.init({ subscriptionKey: 'tk_test', baseUrl: 'http://127.0.0.1:9', apiUrl, serviceName: 'eval-revision' });

function withEnv(values) {
  for (const k of CI_VARS) delete process.env[k];
  Object.assign(process.env, values);
}
async function creates(extra = {}, env = {}) {
  withEnv(env);
  requests.length = 0;
  await evalkit.Eval({ name: 'ci', data: [{ input: 'q', output: 'a' }], evaluators: [RULE], apiUrl, ...extra });
  return requests.filter((r) => r.path === '/evaluation-runs').map((r) => r.body);
}

try {
  let bodies = await creates({}, { GITHUB_SHA: SHA, GITHUB_REF: 'refs/pull/42/merge' });
  assert.deepStrictEqual(bodies[0].revision, { commit: SHA, pullRequest: '42' }, 'GitHub pull request');
  bodies = await creates({}, { GITHUB_SHA: SHA, GITHUB_REF: 'refs/heads/main' });
  assert.deepStrictEqual(bodies[0].revision, { commit: SHA }, 'a branch push sends the commit only');
  bodies = await creates({}, { CI_COMMIT_SHA: SHA, CI_MERGE_REQUEST_IID: '7' });
  assert.deepStrictEqual(bodies[0].revision, { commit: SHA, pullRequest: '7' }, 'GitLab merge request');
  bodies = await creates({}, {});
  assert.ok(!('revision' in bodies[0]), 'no revision outside CI');

  bodies = await creates({ revision: { commit: 'abc123', pullRequest: '9' } }, { GITHUB_SHA: SHA });
  assert.deepStrictEqual(bodies[0].revision, { commit: 'abc123', pullRequest: '9' }, 'an explicit revision wins');
  bodies = await creates({ revision: {} }, { GITHUB_SHA: SHA });
  assert.ok(!('revision' in bodies[0]), 'an empty revision sends none');

  mode = 'no-rows-endpoint';
  bodies = await creates({}, { GITHUB_SHA: SHA, GITHUB_REF: 'refs/pull/42/merge' });
  const legacy = bodies.filter((b) => 'rows' in b);
  assert.deepStrictEqual(legacy[0].revision, { commit: SHA, pullRequest: '42' }, 'the one-call path sends it too');
  mode = 'append';

  for (const bad of [{ commit: 42 }, { pullRequest: '' }, { branch: 'main' }, 'abc']) {
    withEnv({});
    requests.length = 0;
    await assert.rejects(() => evalkit.Eval({ name: 'x', data: [{ input: 'q', output: 'a' }], evaluators: [RULE], apiUrl, revision: bad }), /revision/, JSON.stringify(bad));
    assert.deepStrictEqual(requests, [], 'a malformed revision is refused before anything is sent');
  }
  // eval.json takes revision as an Eval() field.
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { main } = await import('../dist/cli/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'evalkit-revision-'));
  const cfg = join(dir, 'eval.json');
  writeFileSync(cfg, JSON.stringify({ name: 'ci', data: [{ input: 'q', output: 'a' }], evaluators: [RULE], revision: { commit: 'from-config' } }));
  withEnv({ GITHUB_SHA: SHA });
  requests.length = 0;
  const err = [];
  const code = await main(['eval', 'run', cfg, '--api-url', apiUrl, '--key', 'tk_test'], { out: () => {}, err: (l) => err.push(l), home: join(dir, 'home'), cwd: dir, sdk: () => import('../dist/index.mjs') });
  assert.notStrictEqual(code, 3, err.join('\n'));
  assert.deepStrictEqual(requests.find((r) => r.path === '/evaluation-runs').body.revision, { commit: 'from-config' });
} catch (err) {
  fail(err.stack ?? err.message);
}

api.close();
console.log('eval-revision.e2e OK');
process.exit(0);
