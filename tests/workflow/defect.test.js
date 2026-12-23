import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { downloadImages, imagePath, imageTypeOf } from '../../src/adapters/agility/images.js';
import { resolveLabels } from '../../src/cli/commands/integrations.js';
import { main } from '../../src/cli/main.js';
import { decideApproval } from '../../src/core/approvals.js';
import { AutoDevError, ErrorCodes } from '../../src/core/errors.js';
import { nullLogger } from '../../src/core/logger.js';
import { parseManifest } from '../../src/core/manifest.js';
import { clearRegisteredSecrets } from '../../src/core/redact.js';
import { keepGoing } from '../../src/core/session-activity.js';
import { asset, createMockState, startMockServer } from '../../src/mocks/server.js';
import { normalizeCriteria } from '../../src/workflow/criteria.js';
import { loadRun, updateRun } from '../../src/workflow/run-store.js';
import { fullManifest, serviceEnv, setEnv, tempWorkspace, writeProject } from '../helpers.js';
import YAML from 'yaml';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SSN = '000-12-3456';

describe('what a defect has to show', () => {
  const item = { criterion: 'The invoice total includes tax.', today: 'The total leaves tax out.', source: 'ticket', basis: 'Description: tax is missing' };
  const whole = { criteria: [item], checked: ['Compared two invoices'], alsoSeen: [] };
  const read = (/** @type {any} */ input) => normalizeCriteria(input, { defect: true });

  test('today against expected, what was checked, and what else looks wrong', () => {
    assert.equal(read(whole).criteria[0].today, item.today);
    assert.throws(() => read({ ...whole, criteria: [{ ...item, today: undefined }] }), /"today"/);
    assert.throws(() => read({ ...whole, checked: [] }), /"checked"/);
    assert.throws(() => read({ ...whole, alsoSeen: undefined }), /"alsoSeen"/);
    assert.doesNotThrow(() => normalizeCriteria([{ ...item, today: undefined }]), 'a story needs none of it');
  });

  test('the code cannot justify a change to what the code does, only what stays as it is', () => {
    assert.throws(() => read({ ...whole, criteria: [{ ...item, source: 'code' }] }), /may have been wrong from the start/);
    assert.doesNotThrow(() => read({ ...whole, criteria: [item, { criterion: 'Credit notes keep their total.', source: 'code', basis: 'CreditNote.java:12' }] }));
    for (const source of ['data', 'document', 'assumption']) assert.doesNotThrow(() => read({ ...whole, criteria: [{ ...item, source }] }));
  });
});

describe('pictures', () => {
  test('only Agility\'s own picture addresses are fetched', () => {
    const base = 'https://agility.example.internal/Instance';
    assert.equal(imagePath('embedded.img/12', base), '/embedded.img/12');
    assert.equal(imagePath('/Instance/attachment.img/7?x=1', base), '/attachment.img/7');
    for (const src of ['https://elsewhere.example/embedded.img/1', '/Other/embedded.img/1', '/Instance/../embedded.img/1', '/Instance/logout.aspx', 'file:///etc/passwd', 'blob:x', '', 'http://agility.example.internal/Instance/embedded.img/1']) {
      assert.equal(imagePath(src, base), null, src);
    }
  });

  test('what comes back has to be a picture; signing in again is not a failed picture', async () => {
    assert.equal(imageTypeOf(PNG), 'png');
    assert.equal(imageTypeOf(Buffer.from('<html>')), null);
    const transport = (/** @type {() => any} */ answer) => /** @type {any} */ ({ baseUrl: 'https://a.example', request: async () => answer() });
    const images = [{ id: 'image-1', src: 'embedded.img/1' }, { id: 'image-2', src: `data:image/png;base64,${PNG.toString('base64')}` }, { id: 'image-3', src: 'cid:x' }];
    const result = await downloadImages(transport(() => ({ bytes: Buffer.from('<html>') })), images);
    assert.deepEqual(result.found.map((found) => found.id), ['image-2']);
    assert.deepEqual(result.failed.map((failed) => failed.id), ['image-1', 'image-3']);
    await assert.rejects(downloadImages(transport(() => { throw new AutoDevError(ErrorCodes.AUTH_REQUIRED, 'x'); }), images));
  });
});

test('a defect that turned out to be none is a finished story', () => {
  assert.equal(keepGoing(/** @type {any} */ ({ storyId: 'D-1', step: 'not-a-defect', repository: null, title: '', actor: 'auto-developer', asksUser: false }), false), null);
});

describe('a thin defect, from the command line', () => {
  const ws = tempWorkspace();
  const D = 'D-00001';
  /** @type {Awaited<ReturnType<typeof startMockServer>>} */
  let server;
  /** @type {() => void} */
  let restore;
  /** @type {any} */
  let ticket;
  const run = async (/** @type {string[]} */ ...argv) => {
    /** @type {string[]} */
    const out = [];
    await main([...argv, '--project', 'orders', '--workspace', ws.root], { env: process.env, stdout: (text) => { out.push(text); } });
    assert.ok(!out[0].includes(SSN) && !out[0].includes('000123456'), `the number is printed by ${argv.join(' ')}`);
    return JSON.parse(out[0]);
  };
  const file = (/** @type {string} */ name, /** @type {unknown} */ value) => {
    fs.writeFileSync(path.join(ws.root, name), JSON.stringify(value));
    return path.join(ws.root, name);
  };
  const step = async () => (await run('next', '--story', D)).data.next;
  const approve = (/** @type {string} */ id) => decideApproval(ws.workspace, { projectId: 'orders', id, decision: 'approved', decidedBy: 'tester' });
  const folder = path.join(ws.root, 'projects', 'orders', 'ticket-images', D);

  before(async () => {
    const state = createMockState({
      defects: [asset('Defect:9001', {
        Name: 'Invoice total is wrong', Number: D, 'Team.Name': 'Orders',
        Description: `<p>SSN: ${SSN}, release/1.0. See:</p><img src="embedded.img/5" alt="screen"><p>Acceptance criteria:</p><img src='/embedded.img/6'>`,
      })],
      comments: [asset('Expression:1', { Content: 'Same as 000987654 <img src="embedded.img/5">', Mentions: ['Defect:9001'] })],
      attachments: [asset('Attachment:8', { Name: 'x', Filename: 'more.png', ContentType: 'image/png', Asset: 'Defect:9001' })],
      images: { '/embedded.img/5': PNG, '/attachment.img/8': PNG },
    });
    ticket = state.defects[0];
    server = await startMockServer(state);
    restore = setEnv({ ...serviceEnv(server.baseUrl), AUTODEV_SESSION_ID: undefined, AUTODEV_PROJECT: undefined });
    writeProject(ws.workspace, fullManifest());
  });
  after(async () => {
    restore();
    await server.close();
    clearRegisteredSecrets();
    ws.cleanup();
  });

  test('reading it masks the numbers, places the pictures and says what was not seen', async () => {
    const { data: story, error } = await run('agility', 'story', D);
    assert.ok(story, JSON.stringify(error));
    assert.match(story.description, /^SSN: \[SSN-1\], release\/1\.0\. See:\n\[image-1\]Acceptance criteria:\n\[image-2\]$/);
    assert.equal(story.comments[0].text, 'Same as [SSN-2] [image-1]');
    assert.equal(story.acceptanceCriteria, null, 'a picture alone is no criteria');
    assert.deepEqual(story.images, [{ id: 'image-1', where: 'description', name: 'screen' }, { id: 'image-2', where: 'description', name: null }, { id: 'image-3', where: 'attachment', name: 'more.png' }]);
    assert.ok(story.gaps.some((/** @type {string} */ gap) => /image-1.*not opened yet/.test(gap)));
    assert.ok(story.gaps.some((/** @type {string} */ gap) => /\[SSN-1\], \[SSN-2\]/.test(gap)));
    const stored = fs.readFileSync(path.join(ws.root, 'state', 'runs', 'orders', `${D}.json`), 'utf8');
    assert.ok(!stored.includes(SSN) && !stored.includes('000987654'));
  });

  test('pictures are opened only after the user agrees, and failures are carried along', async () => {
    assert.equal((await step()).step, 'view-ticket-images');
    const asked = (await run('agility', 'images', D)).error;
    assert.equal(asked.code, 'APPROVAL_REQUIRED');
    assert.equal(fs.existsSync(folder), false);
    assert.equal((await step()).step, 'approve-ticket-images');
    await approve(asked.details.approvalId);
    assert.match((await step()).command, /agility images .*--approval/);
    const { data } = await run('agility', 'images', D, '--approval', asked.details.approvalId);
    assert.deepEqual(data.images.map((/** @type {any} */ image) => image.file), [path.join(folder, 'image-1.png'), path.join(folder, 'image-3.png')]);
    assert.deepEqual(fs.readFileSync(data.images[0].file), PNG);
    assert.equal(data.failed[0].id, 'image-2');
    const next = await step();
    assert.equal(next.step, 'draft-acceptance-criteria');
    assert.ok(next.details.some((/** @type {string} */ line) => /Not seen: image-2/.test(line)));
    assert.ok(next.details.some((/** @type {string} */ line) => /db2/.test(line)));
    assert.equal((await run('agility', 'images', D, '--delete')).data.deleted, true);
    assert.equal(fs.existsSync(folder), false);
  });

  test('a label stands for the number only while the ticket reads the same', async () => {
    const { manifest } = parseManifest(YAML.stringify(fullManifest()));
    const ctx = /** @type {any} */ ({ flags: { story: D }, need: () => D, env: process.env, logger: nullLogger, workspace: ws.workspace, project: () => ({ projectId: 'orders', manifest }) });
    assert.deepEqual((await resolveLabels(ctx, ['SSN-1', '[SSN-2]', '7'])).params, ['000123456', '000987654', '7']);
    await assert.rejects(resolveLabels(ctx, ['SSN-9']), /has no SSN-9/);
    const before = ticket.Attributes.Description.value;
    ticket.Attributes.Description.value = `Copy of 000-55-5555. ${before}`;
    await assert.rejects(resolveLabels(ctx, ['SSN-1']), /changed since/);
    ticket.Attributes.Description.value = before;
    assert.match((await run('db2', 'query', '--sql', 'SELECT 1', '--param', 'SSN-1')).error.message, /--story/);
  });

  test('not a defect: needs proof from outside the code, the user\'s agreement, and can be taken back', async () => {
    const reason = { reported: 'The total leaves tax out', why: 'Tax is billed separately for these customers', evidence: [{ source: 'code', basis: 'Invoice.java:10 skips tax' }] };
    assert.match((await run('story', 'not-a-defect', '--story', D, '--file', file('r.json', reason))).error.message, /outside the code/);
    const good = file('r.json', { ...reason, evidence: [...reason.evidence, { source: 'document', basis: 'Billing rules, section 3' }] });
    const asked = (await run('story', 'not-a-defect', '--story', D, '--file', good)).error;
    assert.equal((await step()).step, 'approve-not-a-defect');
    await approve(asked.details.approvalId);
    assert.equal((await step()).step, 'record-not-a-defect');
    assert.equal((await run('story', 'not-a-defect', '--story', D, '--file', good, '--approval', asked.details.approvalId)).data.notADefect, true);
    assert.equal((await step()).step, 'not-a-defect');
    assert.ok((await run('agility', 'story', D)).data.gaps.some((/** @type {string} */ gap) => /intended behaviour/.test(gap)));

    const criteria = file('c.json', { criteria: [{ criterion: 'The total includes tax.', today: 'It leaves tax out.', source: 'user', basis: 'The user said so' }], checked: ['Two invoices'], alsoSeen: ['The due date is a day early'] });
    const again = (await run('story', 'criteria', '--story', D, '--file', criteria)).error;
    assert.equal((await step()).step, 'approve-acceptance-criteria');
    const shown = (await run('approvals', 'show', again.details.approvalId)).data;
    assert.match(JSON.stringify(shown), /TODAY: It leaves tax out.*SHOULD BE: The total includes tax/);
    assert.match(JSON.stringify(shown), /due date is a day early/);
    await approve(again.details.approvalId);
    await run('story', 'criteria', '--story', D, '--file', criteria, '--approval', again.details.approvalId);
    assert.equal((await step()).step, 'prepare-repositories');
    assert.equal(loadRun(ws.workspace, 'orders', D).notADefect, null);
  });

  test('left closed, with the reason; new pictures are asked about again', async () => {
    await updateRun(ws.workspace, 'orders', D, (state) => { state.images = null; state.criteria = null; });
    await run('agility', 'story', D);
    assert.equal((await run('agility', 'images', D, '--reason', 'The user described them')).ok, true);
    const next = await step();
    assert.equal(next.step, 'draft-acceptance-criteria');
    assert.ok(next.details.some((/** @type {string} */ line) => /The user described them/.test(line)));
    ticket.Attributes.Description.value += '<img src="embedded.img/9">';
    assert.match((await run('agility', 'images', D)).error.message, /have changed/);
    await run('agility', 'story', D);
    assert.equal((await step()).step, 'view-ticket-images');
  });
});
