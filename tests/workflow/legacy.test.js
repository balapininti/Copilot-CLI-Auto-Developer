import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { main } from '../../src/cli/main.js';
import { readAudit } from '../../src/core/audit.js';
import { protectedPathReason } from '../../src/core/hook-policy.js';
import { parseManifest } from '../../src/core/manifest.js';
import { buildContext } from '../../src/workflow/context.js';
import { detectType, findReferences } from '../../src/workflow/legacy-deps.js';
import { importInbox, legacyPaths, membersNamedIn, openInbox, readIndex, relatedTree } from '../../src/workflow/legacy.js';
import { expectCode, fullManifest, tempWorkspace, writeProject } from '../helpers.js';

const P = 'orders';
const COBOL = [
  '000100 IDENTIFICATION DIVISION.',
  '000200 PROGRAM-ID. ORDCALC.',
  '000300* COPY NOTTHIS.',
  '000400 DATA DIVISION.',
  '000500 WORKING-STORAGE SECTION.',
  "000600 01  WS-PGM            PIC X(8) VALUE 'ORDTAX'.",
  '000650 01  WS-OTHER          PIC X(8).',
  '000700     COPY ORDREC.',
  '000800     EXEC SQL INCLUDE SQLCA END-EXEC.',
  '000900     EXEC SQL INCLUDE DCLORDER END-EXEC.',
  '001000 PROCEDURE DIVISION.',
  "001100     CALL 'ORDDISC' USING ORD-REC.",
  "001200     MOVE 'ORDSHIP' TO WS-PGM.",
  '001300     CALL WS-PGM USING ORD-REC.',
  '001350     CALL WS-OTHER USING ORD-REC.',
  "001400     EXEC CICS LINK PROGRAM('ORDAUDIT') COMMAREA(ORD-REC) END-EXEC.",
  "001500     EXEC CICS SEND MAP('ORDM01') MAPSET('ORDMS1') END-EXEC.",
  '001600     EXEC SQL SELECT TOTAL INTO :WS-TOTAL FROM ORDERS.ORDER_HDR',
  '001700          WHERE ID = :WS-ID END-EXEC.',
].join('\n');
const COPYBOOK = '000100 01  ORD-REC.\n000200     05  ORD-ID        PIC 9(9).\n000300     COPY ORDKEYS.\n';
const JCL = "//ORDNIGHT JOB (ACCT),'NIGHTLY'\n//* EXEC PGM=NOTTHIS\n//STEP1    EXEC PGM=ORDCALC\n//STEPLIB  DD DSN=PROD.ORDERS.LOADLIB,DISP=SHR\n//STEP2    EXEC ORDPROC,PARM='X'\n//STEP3    EXEC PGM=IKJEFT01\n//SYSTSIN  DD *\n  RUN PROGRAM(ORDDB2) PLAN(ORDPLAN)\n/*\n";
const legacy = { enabled: true, skill: 'pcom-mainframe', maxMembersPerDay: 4, libraries: [{ dataset: 'PROD.ORDERS.COBOL', holds: 'cobol' }, { dataset: 'PROD.ORDERS.COPYLIB', holds: 'copybook' }, { dataset: 'PROD.ORDERS.JCL', holds: 'jcl' }] };

describe('legacy code: what a member refers to', () => {
  test('a COBOL program: copybooks, static and CICS calls, map sets, tables; comments and supplied names are not members', () => {
    const refs = findReferences(COBOL);
    assert.equal(refs.type, 'cobol');
    assert.deepEqual(refs.copybooks, ['DCLORDER', 'ORDREC']);
    assert.deepEqual(refs.programs, ['ORDAUDIT', 'ORDDISC']);
    assert.deepEqual(refs.maps, ['ORDMS1']);
    assert.deepEqual(refs.tables, ['ORDERS.ORDER_HDR']);
    assert.deepEqual(refs.dynamicCalls, [{ via: 'WS-OTHER', possible: [] }, { via: 'WS-PGM', possible: ['ORDSHIP', 'ORDTAX'] }], 'a name worked out at run time is reported, with the literals it is given');
  });

  test('a job: programs, procedures and datasets; utilities and commented steps are left out', () => {
    const refs = findReferences(JCL);
    assert.equal(refs.type, 'jcl');
    assert.deepEqual(refs.programs, ['ORDCALC', 'ORDDB2']);
    assert.deepEqual(refs.procedures, ['ORDPROC']);
    assert.deepEqual(refs.datasets, ['PROD.ORDERS.LOADLIB']);
  });

  test('the type is worked out from the text', () => {
    assert.equal(detectType(COPYBOOK), 'copybook');
    assert.equal(detectType('ORDMS1   DFHMSD TYPE=MAP,MODE=INOUT'), 'bms');
    assert.equal(detectType('//ORDPROC  PROC\n//S1 EXEC PGM=ORDCALC\n'), 'proc');
    assert.equal(detectType('just some notes'), 'other');
  });
});

describe('legacy code: the local copy', () => {
  /** @type {ReturnType<typeof tempWorkspace>} */
  let ws;
  /** @type {Record<string, any>} */
  let manifest;
  /** @type {ReturnType<typeof legacyPaths>} */
  let paths;
  const drop = (/** @type {string} */ library, /** @type {string} */ name, /** @type {string | Buffer} */ content) => {
    fs.mkdirSync(path.join(paths.inbox, library), { recursive: true });
    fs.writeFileSync(path.join(paths.inbox, library, name), content);
  };
  const bring = (source = 'S-01001') => importInbox(ws.workspace, { projectId: P, manifest, source });

  beforeEach(() => {
    ws = tempWorkspace();
    writeProject(ws.workspace, fullManifest({ legacy }), { 'guidelines/architecture.md': '# Architecture\n' });
    manifest = parseManifest(fs.readFileSync(path.join(ws.workspace.projectsDir, P, 'project.yaml'), 'utf8')).manifest;
    paths = legacyPaths(ws.workspace, P);
  });
  afterEach(() => ws.cleanup());

  test('it is off unless a person lists the libraries, and a library name is checked', async () => {
    const off = parseManifest('id: p\n').manifest;
    assert.deepEqual(off.legacy, { enabled: false, skill: 'pcom-mainframe', fetchCommand: null, maxMembersPerDay: 200, libraries: [] });
    await expectCode(() => openInbox(ws.workspace, P, off), 'NOT_CONFIGURED');
    assert.throws(() => parseManifest('id: p\nlegacy:\n  enabled: true\n  libraries:\n    - dataset: "../../etc"\n'));
    assert.throws(() => parseManifest('id: p\nlegacy:\n  enabled: true\n  anything: else\n'));
  });

  test('a downloaded member is checked, stored, indexed and audited, and what it refers to is listed with where to look', async () => {
    const inbox = openInbox(ws.workspace, P, manifest);
    assert.deepEqual(inbox.libraries.map((library) => library.dataset), ['PROD.ORDERS.COBOL', 'PROD.ORDERS.COPYLIB', 'PROD.ORDERS.JCL']);
    drop('PROD.ORDERS.COBOL', 'ordcalc.txt', COBOL.replace(/\n/g, '\r\n'));
    assert.equal((await importInbox(ws.workspace, { projectId: P, manifest, dryRun: true })).imported.length, 1);
    assert.deepEqual(readIndex(ws.workspace, P), {}, 'a dry run stores nothing');

    const result = await bring();
    assert.deepEqual(result.imported.map((entry) => [entry.member, entry.library, entry.type, entry.path]), [['ORDCALC', 'PROD.ORDERS.COBOL', 'cobol', 'legacy/source/PROD.ORDERS.COBOL/ORDCALC.cbl']]);
    assert.deepEqual(result.stillMissing.map((item) => [item.member, item.kind, item.lookIn[0]]), [
      ['DCLORDER', 'copybook', 'PROD.ORDERS.COPYLIB'], ['ORDREC', 'copybook', 'PROD.ORDERS.COPYLIB'], ['ORDAUDIT', 'cobol', 'PROD.ORDERS.COBOL'], ['ORDDISC', 'cobol', 'PROD.ORDERS.COBOL'],
      ['ORDMS1', 'bms', 'PROD.ORDERS.COBOL'], ['ORDSHIP', 'cobol', 'PROD.ORDERS.COBOL'], ['ORDTAX', 'cobol', 'PROD.ORDERS.COBOL'],
    ].map(([member, kind, lookIn]) => [member, kind, kind === 'bms' ? undefined : lookIn]));
    const stored = fs.readFileSync(path.join(paths.source, 'PROD.ORDERS.COBOL', 'ORDCALC.cbl'), 'utf8');
    assert.equal(stored.includes('\r'), false);
    assert.equal(fs.existsSync(path.join(paths.inbox, 'PROD.ORDERS.COBOL', 'ordcalc.txt')), false, 'the inbox is emptied');
    assert.equal(readIndex(ws.workspace, P)['PROD.ORDERS.COBOL(ORDCALC)'].source, 'S-01001');
    assert.ok(readAudit(ws.workspace, P).some((event) => event.action === 'legacy.imported'));
  });

  test('what does not belong is refused and left where it is', async () => {
    drop('SYS1.PROCLIB', 'IEFPROC', '//X PROC\n');
    drop('PROD.ORDERS.COBOL', 'TOOLONGNAME', COBOL);
    drop('PROD.ORDERS.COBOL', 'EMPTY', '');
    drop('PROD.ORDERS.COBOL', 'BINARY', Buffer.from([0xc9, 0xc4, 0x00, 0x00, 0x01, 0x02, 0xc5, 0xd5]));
    fs.writeFileSync(path.join(paths.inbox, 'LOOSE'), COBOL);
    const result = await bring();
    assert.deepEqual(result.imported, []);
    assert.deepEqual(result.refused.map((item) => [item.file, item.why.split(/[.:]/)[0]]).sort(), [
      ['LOOSE', 'Put the file in a folder named after its library'],
      ['PROD.ORDERS.COBOL/BINARY', 'Not readable text'],
      ['PROD.ORDERS.COBOL/EMPTY', 'The file is empty'],
      ['PROD.ORDERS.COBOL/TOOLONGNAME', 'The file name must be the member name'],
      ['SYS1.PROCLIB/', 'Not one of this project\'s legacy libraries'],
    ]);
    assert.ok(fs.existsSync(path.join(paths.inbox, 'SYS1.PROCLIB', 'IEFPROC')));
  });

  test('the tree of a member shows what is held, what is missing and what cannot be known; a daily limit stops a crawl', async () => {
    await expectCode(() => relatedTree(ws.workspace, { projectId: P, manifest, member: 'ORDCALC' }), 'NOT_FOUND');
    drop('PROD.ORDERS.COBOL', 'ORDCALC', COBOL);
    drop('PROD.ORDERS.COPYLIB', 'ORDREC', COPYBOOK);
    drop('PROD.ORDERS.JCL', 'ORDNIGHT', JCL);
    await bring();
    const tree = relatedTree(ws.workspace, { projectId: P, manifest, member: 'ORDNIGHT' });
    assert.deepEqual(tree.held.map((entry) => [entry.member, entry.level, entry.referredToBy]), [['ORDNIGHT', 0, null], ['ORDCALC', 1, 'ORDNIGHT'], ['ORDREC', 2, 'ORDCALC']]);
    assert.deepEqual(tree.missing.map((item) => item.member).sort(), ['DCLORDER', 'ORDAUDIT', 'ORDDB2', 'ORDDISC', 'ORDKEYS', 'ORDMS1', 'ORDPROC', 'ORDSHIP', 'ORDTAX']);
    assert.deepEqual(tree.unresolvedDynamicCalls, [{ in: 'ORDCALC', via: 'WS-OTHER' }]);
    assert.deepEqual(tree.tables, ['ORDERS.ORDER_HDR']);
    assert.equal(tree.complete, false);
    assert.deepEqual(relatedTree(ws.workspace, { projectId: P, manifest, member: 'ORDNIGHT', depth: 1 }).held.map((entry) => entry.member), ['ORDNIGHT', 'ORDCALC']);

    drop('PROD.ORDERS.COBOL', 'ORDDISC', COBOL.replace('ORDCALC', 'ORDDISC'));
    drop('PROD.ORDERS.COBOL', 'ORDTAX', COBOL.replace('ORDCALC', 'ORDTAX'));
    drop('PROD.ORDERS.COBOL', 'ORDCALC', `${COBOL}\n001800     GOBACK.`);
    const more = await bring();
    assert.deepEqual(more.imported.map((entry) => [entry.member, entry.changedSinceLastCopy]).sort(), [['ORDCALC', true], ['ORDDISC', false]], 'a member already held can be refreshed after the limit; a new one cannot');
    assert.match(more.refused[0].why, /limit of 4 new members a day/);
  });

  test('a member that seems to hold a password is kept and flagged; task context names the held members a story mentions', async () => {
    drop('PROD.ORDERS.COBOL', 'ORDCALC', `${COBOL}\n001800     MOVE 'password=Sup3rS3cretValue99' TO WS-CONN.`);
    const result = await bring();
    assert.equal(result.imported[0].mayContainSecret, true);
    assert.deepEqual(membersNamedIn(ws.workspace, P, 'Port the pricing in ordcalc to the new service; ORDXXX is unrelated.').map((entry) => entry.member), ['ORDCALC']);
    const run = { storyId: 'S-01001', story: { id: 'S-01001', title: 'Port ORDCALC pricing', description: 'Replace the batch program.' }, repos: {} };
    const context = buildContext(ws.workspace, { projectId: P, manifest, run, task: 'plan' });
    assert.deepEqual(context.legacy.heldAndNamedHere.map((/** @type {any} */ entry) => entry.path), ['legacy/source/PROD.ORDERS.COBOL/ORDCALC.cbl']);
    const off = buildContext(ws.workspace, { projectId: P, manifest: { ...manifest, legacy: { ...manifest.legacy, enabled: false } }, run, task: 'plan' });
    assert.equal('legacy' in off, false);
  });

  test('an agent may write only to the inbox; the stored copy and the index are not edited', () => {
    const roots = { workspaceRoot: ws.root, automationRoot: path.join(ws.root, 'automation') };
    assert.equal(protectedPathReason(path.join(paths.inbox, 'PROD.ORDERS.COBOL', 'ORDCALC'), roots), null);
    assert.match(String(protectedPathReason(path.join(paths.source, 'PROD.ORDERS.COBOL', 'ORDCALC.cbl'), roots)), /never edited/);
    assert.match(String(protectedPathReason(paths.index, roots)), /never edited/);
    assert.match(String(protectedPathReason(paths.inbox, roots)), /never edited/);
  });

  test('the command line: status, inbox, import, list, related; fetch needs a program the project names', async () => {
    const run = async (/** @type {string[]} */ argv) => {
      /** @type {string[]} */
      const out = [];
      await main([...argv, '--workspace', ws.root, '--project', P], { env: { AUTODEV_DISABLE_CREDENTIAL_STORE: '1' }, stdout: (text) => { out.push(text); } });
      return JSON.parse(out[0]);
    };
    assert.deepEqual([(await run(['legacy', 'status'])).data.enabled, (await run(['legacy', 'status'])).data.held], [true, 0]);
    const inbox = await run(['legacy', 'inbox']);
    assert.equal(inbox.data.skill, 'pcom-mainframe');
    fs.writeFileSync(path.join(inbox.data.inbox, 'PROD.ORDERS.COBOL', 'ORDCALC'), COBOL);
    const imported = await run(['legacy', 'import', '--story', 's-01001']);
    assert.equal(imported.data.imported.length, 1, JSON.stringify(imported));
    assert.deepEqual((await run(['legacy', 'list', '--filter', 'calc'])).data.members.map((/** @type {any} */ entry) => entry.member), ['ORDCALC']);
    assert.equal((await run(['legacy', 'related', '--name', 'ordcalc'])).data.missing.length, 7);
    assert.equal((await run(['legacy', 'list', '--library', 'SYS1.PROCLIB'])).error.code, 'PROJECT_SCOPE_VIOLATION');
    assert.equal((await run(['legacy', 'related', '--name', '../../x'])).error.code, 'INVALID_ARGUMENT');
    assert.equal((await run(['legacy', 'fetch', '--name', 'ORDREC', '--library', 'PROD.ORDERS.COPYLIB'])).error.code, 'NOT_CONFIGURED');
  });

  test('fetch runs the project\'s own program with the member, library and inbox path filled in, then imports', async () => {
    const script = path.join(ws.root, 'download.mjs');
    fs.writeFileSync(script, "import fs from 'node:fs';\nconst [dataset, member, out] = process.argv.slice(2);\nfs.writeFileSync(out, `000100 01  ${member}-REC.\\n000200     05  FROM-LIB PIC X(44) VALUE '${dataset}'.\\n`);\n");
    writeProject(ws.workspace, fullManifest({ legacy: { ...legacy, fetchCommand: [process.execPath, script, '{dataset}', '{member}', '{out}'] } }));
    /** @type {string[]} */
    const out = [];
    await main(['legacy', 'fetch', '--name', 'ordrec', '--library', 'prod.orders.copylib', '--workspace', ws.root, '--project', P], { env: { AUTODEV_DISABLE_CREDENTIAL_STORE: '1' }, stdout: (text) => { out.push(text); } });
    const result = JSON.parse(out[0]);
    assert.equal(result.ok, true, out[0]);
    assert.deepEqual(result.data.imported.map((/** @type {any} */ entry) => [entry.member, entry.type]), [['ORDREC', 'copybook']]);
    assert.match(fs.readFileSync(path.join(paths.source, 'PROD.ORDERS.COPYLIB', 'ORDREC.cpy'), 'utf8'), /PROD\.ORDERS\.COPYLIB/);
  });
});
