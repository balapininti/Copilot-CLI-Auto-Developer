import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { buildQuery, deployedVersions } from '../../src/adapters/grafana/client.js';
import { main } from '../../src/cli/main.js';
import { readAudit } from '../../src/core/audit.js';
import { protectedPathReason } from '../../src/core/hook-policy.js';
import { parseManifest } from '../../src/core/manifest.js';
import { checkoutDeployed, deployedPath, environmentOf, resolveVersion, serviceOf } from '../../src/workflow/deployed.js';
import { authoriseDoc, docPaths, prepareDoc, readDocs, recordPublished } from '../../src/workflow/docs.js';
import { routeRequest } from '../../src/workflow/route.js';
import { expectCode, fullManifest, tempWorkspace, writeProject } from '../helpers.js';

const P = 'orders';
const deployments = {
  environments: { dev: {}, val: { aliases: ['validation', 'UAT'] }, prod: { label: 'prd', aliases: ['production'], production: true } },
  grafana: { baseUrlEnv: 'TEST_GRAFANA_URL', tokenSecret: 'TEST_GRAFANA_TOKEN', datasourceUid: 'abc123', query: 'app_build_info{app="{service}", env="{environment}"}', commitLabel: 'commit' },
};
const documentation = { enabled: true, skill: 'confluence', space: 'ORDERS', parentPage: 'Auto-Developer documents' };
const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();

describe('the deployed version', () => {
  /** @type {ReturnType<typeof tempWorkspace>} */
  let ws;
  /** @type {Record<string, any>} */
  let manifest;
  /** @type {string} */
  let repoPath;
  /** @type {Record<string, string>} */
  const sha = {};

  beforeEach(() => {
    ws = tempWorkspace();
    writeProject(ws.workspace, fullManifest({ deployments, documentation, services: [{ name: 'orders-service', aliases: ['orders'], repository: 'service-api', deployName: 'orders-svc' }] }), { 'guidelines/architecture.md': '# A\n' });
    manifest = parseManifest(fs.readFileSync(path.join(ws.workspace.projectsDir, P, 'project.yaml'), 'utf8')).manifest;
    const origin = path.join(ws.root, 'origin.git');
    fs.mkdirSync(origin);
    git(origin, 'init', '--quiet', '--bare', '--initial-branch=main');
    repoPath = path.join(ws.workspace.projectsDir, P, 'repos', 'service-api');
    fs.mkdirSync(path.dirname(repoPath), { recursive: true });
    git(ws.root, 'clone', '--quiet', origin, repoPath);
    for (const [key, value] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']]) git(repoPath, 'config', key, value);
    const commit = (/** @type {string} */ body, /** @type {string} */ message) => {
      fs.writeFileSync(path.join(repoPath, 'Pricing.java'), body);
      git(repoPath, 'add', '-A');
      git(repoPath, 'commit', '--quiet', '-m', message);
      return git(repoPath, 'rev-parse', 'HEAD');
    };
    git(repoPath, 'checkout', '--quiet', '-B', 'main');
    sha.old = commit('class Pricing { int total() { return 1; } }\n', 'one');
    git(repoPath, 'tag', 'v1.4.0');
    sha.mid = commit('class Pricing { int total() { return 2; } }\n', 'two');
    git(repoPath, 'push', '--quiet', '--tags', 'origin', 'main');
    // A newer tag that exists only on the remote: it has to be fetched.
    sha.new = commit('class Pricing { int total() { return 3; } }\n', 'three');
    git(repoPath, 'push', '--quiet', 'origin', 'main', `${sha.new}:refs/tags/v1.6.0`);
  });
  afterEach(() => ws.cleanup());

  test('environments and services are matched by the names people use; anything else is refused', async () => {
    assert.deepEqual(environmentOf(manifest, 'Production'), { name: 'prod', label: 'prd', production: true });
    assert.deepEqual(environmentOf(manifest, 'uat'), { name: 'val', label: 'val', production: false });
    await expectCode(() => environmentOf(manifest, 'moon'), 'INVALID_ARGUMENT');
    await expectCode(() => environmentOf(parseManifest('id: p\n').manifest, 'prod'), 'NOT_CONFIGURED');
    assert.equal(serviceOf(manifest, 'Orders').deployName, 'orders-svc');
    await expectCode(() => serviceOf(manifest, 'billing'), 'PROJECT_SCOPE_VIOLATION');
  });

  test('Grafana is asked the project\'s own query; versions are counted per instance; odd input cannot change the query', async () => {
    /** @type {string[]} */
    const asked = [];
    const transport = /** @type {any} */ ({ request: async (/** @type {any} */ request) => {
      asked.push(request.path);
      return { status: 200, body: { status: 'success', data: { result: [
        { metric: { version: '1.4.0', commit: 'aaa1111' }, value: [1, '1'] }, { metric: { version: '1.4.0', commit: 'aaa1111' }, value: [1, '1'] },
        { metric: { version: '1.5.0', commit: 'bbb2222' }, value: [1, '1'] }, { metric: { other: 'x' }, value: [1, '1'] },
      ] } } };
    } });
    const found = await deployedVersions(transport, manifest.deployments.grafana, { service: 'orders-svc', environment: 'prd' });
    assert.deepEqual(found.versions, [{ version: '1.4.0', commit: 'aaa1111', instances: 2 }, { version: '1.5.0', commit: 'bbb2222', instances: 1 }]);
    assert.equal(decodeURIComponent(asked[0]).replace(/\+/g, ' '), '/api/datasources/proxy/uid/abc123/api/v1/query?query=app_build_info{app="orders-svc", env="prd"}');
    await expectCode(() => buildQuery(manifest.deployments.grafana, { service: 'x"} or up{a="', environment: 'prd' }), 'QUERY_REJECTED');
    await expectCode(() => buildQuery({ ...manifest.deployments.grafana, datasourceUid: '../x' }, { service: 'a', environment: 'b' }), 'QUERY_REJECTED');
    await expectCode(() => deployedVersions(/** @type {any} */ ({ request: async () => ({ status: 200, body: { status: 'error' } }) }), manifest.deployments.grafana, { service: 'a', environment: 'b' }), 'UPSTREAM_ERROR');
  });

  test('a version is found as the commit Grafana reports, else as a tag or branch; a version that is not there is an error, not the newest code', async () => {
    assert.deepEqual(await resolveVersion(repoPath, { version: '9.9.9', commit: sha.mid.slice(0, 10) }), { sha: sha.mid, ref: sha.mid.slice(0, 10), by: 'commit' });
    assert.deepEqual(await resolveVersion(repoPath, { version: '1.4.0' }), { sha: sha.old, ref: 'v1.4.0', by: 'tag' });
    assert.equal((await resolveVersion(repoPath, { version: 'main', refPatterns: ['{version}'] })).by, 'branch');
    await expectCode(() => resolveVersion(repoPath, { version: '7.0.0' }), 'NOT_FOUND');
    await expectCode(() => resolveVersion(repoPath, { version: '--upload-pack=x' }), 'INVALID_ARGUMENT');
  });

  test('the deployed version goes into its own folder; the clone is not touched; the difference from the newest code is reported', async () => {
    git(repoPath, 'checkout', '--quiet', '-b', 'feature/S-01001-work');
    fs.writeFileSync(path.join(repoPath, 'wip.txt'), 'work in progress\n');
    const result = await checkoutDeployed(ws.workspace, { projectId: P, repoName: 'service-api', repoPath, environment: 'prod', version: '1.4.0' });
    assert.equal(result.path, deployedPath(ws.workspace, P, 'service-api', 'prod'));
    assert.match(fs.readFileSync(path.join(String(result.path), 'Pricing.java'), 'utf8'), /return 1/);
    assert.deepEqual([result.commit, result.foundBy, result.latestIsAheadBy, result.sameAsLatest, result.filesChangedSince], [sha.old, 'tag', 2, false, ['Pricing.java']]);
    assert.equal(git(repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/S-01001-work');
    assert.equal(fs.readFileSync(path.join(repoPath, 'wip.txt'), 'utf8'), 'work in progress\n');

    // The environment is redeployed: the same folder moves, and a tag only the remote had is found.
    git(repoPath, 'tag', '-d', 'v1.6.0');
    const again = await checkoutDeployed(ws.workspace, { projectId: P, repoName: 'service-api', repoPath, environment: 'prod', version: '1.6.0' });
    assert.match(fs.readFileSync(path.join(String(again.path), 'Pricing.java'), 'utf8'), /return 3/);
    assert.equal(again.sameAsLatest, true);
    assert.equal((await checkoutDeployed(ws.workspace, { projectId: P, repoName: 'service-api', repoPath, environment: 'val', version: '1.4.0', dryRun: true })).dryRun, true);
    assert.equal(fs.existsSync(deployedPath(ws.workspace, P, 'service-api', 'val')), false);

    const roots = { workspaceRoot: ws.root, automationRoot: path.join(ws.root, 'automation') };
    assert.match(String(protectedPathReason(path.join(String(result.path), 'Pricing.java'), roots)), /as it is deployed/);
  });

  test('the command line: a version given by the user is checked out and audited; without Grafana it says to ask', async () => {
    const run = async (/** @type {string[]} */ argv) => {
      /** @type {string[]} */
      const out = [];
      await main([...argv, '--workspace', ws.root, '--project', P], { env: { AUTODEV_DISABLE_CREDENTIAL_STORE: '1' }, stdout: (text) => { out.push(text); } });
      return JSON.parse(out[0]);
    };
    assert.deepEqual((await run(['deployed', 'environments'])).data.environments.map((/** @type {any} */ e) => e.name), ['dev', 'val', 'prod']);
    const out = await run(['deployed', 'checkout', '--service', 'orders', '--environment', 'production', '--version', '1.4.0']);
    assert.deepEqual([out.data.service, out.data.environment, out.data.production, out.data.versionFrom, out.data.commit], ['orders-service', 'prod', true, 'given', sha.old], JSON.stringify(out));
    assert.ok(readAudit(ws.workspace, P).some((event) => event.action === 'deployed.checkout'));
    assert.equal((await run(['deployed', 'checkout', '--service', 'orders', '--environment', 'prod', '--version', '7.7.7'])).error.code, 'NOT_FOUND');
    assert.equal((await run(['deployed', 'version', '--service', 'orders', '--environment', 'prod'])).ok, false, 'no Grafana address is set in this test');
    assert.equal((await run(['deployed', 'version', '--service', 'orders', '--environment', 'mars'])).error.code, 'INVALID_ARGUMENT');
  });

  test('a problem in an environment is routed to the investigator, with the environment named', () => {
    const agents = ['auto-developer', 'incident-investigator'];
    const routed = routeRequest('there is a production problem with orders, customers see wrong totals', { agents });
    assert.deepEqual([routed.agent, routed.environments], ['incident-investigator', ['production']]);
    assert.deepEqual(routeRequest('we have an issue in the val region since this morning', { agents }).environments, ['val']);
    assert.deepEqual(routeRequest('where is the order total calculated?', { agents }).environments, []);
  });
});

describe('documents for the wiki', () => {
  /** @type {ReturnType<typeof tempWorkspace>} */
  let ws;
  /** @type {Record<string, any>} */
  let manifest;
  /** @type {ReturnType<typeof docPaths>} */
  let paths;
  const withPolicy = (/** @type {string} */ publishDocs) => ({ ...manifest, policies: { ...manifest.policies, publishDocs } });
  const draft = (/** @type {string} */ name, /** @type {string} */ text) => {
    fs.mkdirSync(paths.drafts, { recursive: true });
    fs.writeFileSync(path.join(paths.drafts, name), text);
  };

  beforeEach(() => {
    ws = tempWorkspace();
    writeProject(ws.workspace, fullManifest({ documentation }), { 'guidelines/architecture.md': '# A\n' });
    manifest = parseManifest(fs.readFileSync(path.join(ws.workspace.projectsDir, P, 'project.yaml'), 'utf8')).manifest;
    paths = docPaths(ws.workspace, P);
  });
  afterEach(() => ws.cleanup());

  test('publishing needs approval unless the project says otherwise, and is off until a person turns it on', async () => {
    assert.equal(manifest.policies.publishDocs, 'approval-required');
    const off = parseManifest('id: p\n').manifest;
    assert.deepEqual(off.documentation, { enabled: false, skill: 'confluence', space: null, parentPage: null });
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest: off, file: 'a.md', title: 'A title here' }), 'NOT_CONFIGURED');
  });

  test('only a draft from the drafts folder, with no secret in it, is prepared', async () => {
    draft('rca.md', '# Wrong totals\n\nCause: rounding.\n');
    draft('leak.md', '# Notes\n\npassword=Sup3rS3cretValue99\n');
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest, file: '../../project.yaml', title: 'The manifest' }), 'INVALID_ARGUMENT');
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest, file: 'missing.md', title: 'Missing file' }), 'NOT_FOUND');
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest, file: 'leak.md', title: 'Leaky notes' }), 'GATE_FAILED');
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest, file: 'rca.md', title: 'x' }), 'INVALID_ARGUMENT');
    await expectCode(() => prepareDoc(ws.workspace, { projectId: P, manifest, file: 'rca.md', title: 'Wrong totals', kind: 'poem' }), 'INVALID_ARGUMENT');
    const doc = await prepareDoc(ws.workspace, { projectId: P, manifest, file: 'rca.md', title: 'Wrong totals in production', kind: 'root-cause', story: 'D-01001' });
    assert.match(doc.id, /^D-[0-9a-f]{8}$/);
    assert.deepEqual([doc.status, doc.space, doc.parentPage, doc.kind], ['prepared', 'ORDERS', 'Auto-Developer documents', 'root-cause']);
    assert.equal(fs.readFileSync(path.join(paths.outbox, `${doc.id}.md`), 'utf8'), '# Wrong totals\n\nCause: rounding.\n');
  });

  test('the policy decides: approval asked for, allowed, or prohibited; a changed copy is refused; the page is recorded once authorised', async () => {
    draft('rca.md', '# Wrong totals\n\nCause: rounding.\n');
    const doc = await prepareDoc(ws.workspace, { projectId: P, manifest, file: 'rca.md', title: 'Wrong totals in production' });
    await expectCode(() => authoriseDoc(ws.workspace, { projectId: P, manifest, id: doc.id }), 'APPROVAL_REQUIRED');
    await expectCode(() => authoriseDoc(ws.workspace, { projectId: P, manifest: withPolicy('prohibited'), id: doc.id }), 'POLICY_PROHIBITED');
    await expectCode(() => recordPublished(ws.workspace, { projectId: P, manifest, id: doc.id, url: 'https://wiki.example.internal/x/1' }), 'APPROVAL_REQUIRED');
    assert.equal((await authoriseDoc(ws.workspace, { projectId: P, manifest: withPolicy('allowed'), id: doc.id, dryRun: true })).dryRun, true);

    const allowed = await authoriseDoc(ws.workspace, { projectId: P, manifest: withPolicy('allowed'), id: doc.id });
    assert.deepEqual([allowed.authorised, allowed.skill, allowed.space, allowed.parentPage, allowed.file], [true, 'confluence', 'ORDERS', 'Auto-Developer documents', path.join(paths.outbox, `${doc.id}.md`)]);
    await expectCode(() => recordPublished(ws.workspace, { projectId: P, manifest, id: doc.id, url: 'http://wiki.example.internal/x/1' }), 'INVALID_ARGUMENT');
    await expectCode(() => recordPublished(ws.workspace, { projectId: P, manifest, id: 'D-00000000', url: 'https://wiki.example.internal/x/1' }), 'NOT_FOUND');
    const done = await recordPublished(ws.workspace, { projectId: P, manifest, id: doc.id, url: 'https://wiki.example.internal/display/ORDERS/Wrong+totals#top' });
    assert.deepEqual([done.status, done.url], ['published', 'https://wiki.example.internal/display/ORDERS/Wrong+totals']);
    assert.equal(readDocs(ws.workspace, P)[doc.id].status, 'published');
    assert.deepEqual(readAudit(ws.workspace, P).map((event) => event.action).filter((action) => action.startsWith('docs.')), ['docs.authorised', 'docs.published']);

    fs.writeFileSync(path.join(paths.outbox, `${doc.id}.md`), '# Something else\n');
    await expectCode(() => authoriseDoc(ws.workspace, { projectId: P, manifest: withPolicy('allowed'), id: doc.id }), 'INTEGRITY_VIOLATION');
  });

  test('an agent may write drafts only; the command line prepares, authorises and lists', async () => {
    const roots = { workspaceRoot: ws.root, automationRoot: path.join(ws.root, 'automation') };
    assert.equal(protectedPathReason(path.join(paths.drafts, 'rca.md'), roots), null);
    assert.match(String(protectedPathReason(path.join(paths.outbox, 'D-12345678.md'), roots)), /docs\/drafts/);
    assert.match(String(protectedPathReason(paths.index, roots)), /docs\/drafts/);

    const run = async (/** @type {string[]} */ argv) => {
      /** @type {string[]} */
      const out = [];
      await main([...argv, '--workspace', ws.root, '--project', P], { env: { AUTODEV_DISABLE_CREDENTIAL_STORE: '1' }, stdout: (text) => { out.push(text); } });
      return JSON.parse(out[0]);
    };
    const inbox = await run(['docs', 'inbox']);
    assert.deepEqual([inbox.data.skill, inbox.data.space, inbox.data.policy], ['confluence', 'ORDERS', 'approval-required']);
    fs.writeFileSync(path.join(inbox.data.drafts, 'design.md'), '# Design\n\nHow the new pricing works.\n');
    const prepared = await run(['docs', 'prepare', '--file', 'design.md', '--title', 'Pricing design', '--kind', 'design']);
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const publish = await run(['docs', 'publish', '--name', prepared.data.id]);
    assert.equal(publish.error.code, 'APPROVAL_REQUIRED');
    assert.deepEqual((await run(['docs', 'list'])).data.documents.map((/** @type {any} */ d) => [d.title, d.status]), [['Pricing design', 'prepared']]);
  });
});
