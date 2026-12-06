/**
 * What a piece of legacy mainframe source refers to.
 *
 * A COBOL program is rarely the whole story: its record layouts are in
 * copybooks, its work is shared with the programs it calls, its screens are
 * in map sets, and a job decides which program runs with which files. To
 * modernise a module the agent needs those too. This reads one member and
 * lists what it names, so the rest can be fetched and nothing is guessed.
 *
 * Pure text handling; nothing here talks to a mainframe. It recognises the
 * common forms and reports a call it cannot resolve as dynamic, so the gap is
 * visible and not silently skipped.
 */

export const MEMBER = /^[A-Z#$@][A-Z0-9#$@]{0,7}$/;
/** Names the system supplies; never members to fetch. */
const SUPPLIED = new Set([
  'SQLCA', 'SQLDA', 'DFHAID', 'DFHBMSCA', 'DFHEIBLK', 'DFHCOMMAREA',
  // System utilities a job step runs; there is no application source to fetch for them.
  'IKJEFT01', 'IKJEFT1A', 'IKJEFT1B', 'IEFBR14', 'IEBGENER', 'IEBCOPY', 'IEBUPDTE', 'IDCAMS', 'SORT', 'DFSORT', 'ICEMAN', 'SYNCSORT', 'DSNUTILB', 'DSNTIAUL', 'DSNTEP2', 'IEWL', 'HEWL', 'IGYCRCTL', 'DFSRRC00', 'ICEGENER', 'FTP', 'BPXBATCH',
]);
export const LEGACY_TYPES = Object.freeze(['cobol', 'copybook', 'jcl', 'proc', 'bms', 'pli', 'assembler', 'rexx', 'sql', 'other']);

/**
 * @param {string} text
 * @returns {string}
 */
export function detectType(text) {
  const head = text.slice(0, 20_000).toUpperCase();
  if (/^\/\/\S*\s+(JOB|EXEC|PROC|DD)\b/m.test(head)) return /^\/\/\S+\s+PROC\b/m.test(head) && !/^\/\/\S+\s+JOB\b/m.test(head) ? 'proc' : 'jcl';
  if (/\b(IDENTIFICATION|ID)\s+DIVISION\b/.test(head)) return 'cobol';
  if (/\bDFHMSD\b|\bDFHMDI\b/.test(head)) return 'bms';
  if (/^\s*\/\*\s*REXX\b/.test(head)) return 'rexx';
  if (/\bPROC(EDURE)?\s+OPTIONS\s*\(\s*MAIN\b|%INCLUDE\b/.test(head)) return 'pli';
  if (/^\S*\s+(CSECT|DSECT|START)\b/m.test(head)) return 'assembler';
  if (/^\s*(CREATE|ALTER|DECLARE)\s+(TABLE|INDEX|VIEW)\b/m.test(head) && !/\bEXEC\s+SQL\b/.test(head)) return 'sql';
  if (/^.{6}[ -]\s*\d\d\s+[A-Z0-9-]+/m.test(head) || /^\s*\d\d\s+[A-Z0-9-]+(\s+PIC|\s*\.)/m.test(head)) return 'copybook';
  return 'other';
}

/**
 * COBOL as one line of code: comment lines dropped, the sequence-number and
 * identification columns removed, continuation lines joined.
 * @param {string} text
 */
function cobolCode(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    // Fixed format when the line is long enough to have an indicator column and it holds one.
    const fixed = raw.length >= 7 && /^[\d ]{6}/.test(raw.slice(0, 6).padEnd(6));
    if (fixed) {
      const indicator = raw[6];
      if (indicator === '*' || indicator === '/') continue;
      out.push(raw.slice(7, 72));
    } else if (!/^\s*\*>?/.test(raw)) {
      out.push(raw.replace(/\*>.*$/, ''));
    }
  }
  return out.join(' ').replace(/\s+/g, ' ').toUpperCase();
}

/**
 * @param {Map<string, Set<string>>} into
 * @param {string} kind
 * @param {string | undefined} name
 */
function add(into, kind, name) {
  const clean = String(name ?? '').replace(/['"]/g, '').trim().toUpperCase();
  if (!MEMBER.test(clean) || SUPPLIED.has(clean)) return;
  if (!into.has(kind)) into.set(kind, new Set());
  /** @type {Set<string>} */ (into.get(kind)).add(clean);
}

/**
 * @param {string} code
 * @param {RegExp} pattern a global pattern with the name in group 1
 * @returns {string[]}
 */
function all(code, pattern) {
  return [...code.matchAll(pattern)].map((match) => match[1]);
}

/**
 * @param {string} text the member's source
 * @param {string} [type] one of LEGACY_TYPES; detected when not given
 * @returns {{ type: string, copybooks: string[], programs: string[], maps: string[], procedures: string[], includes: string[], dynamicCalls: Array<{ via: string, possible: string[] }>, tables: string[], datasets: string[], transactions: string[] }}
 */
export function findReferences(text, type) {
  const kind = type && LEGACY_TYPES.includes(type) ? type : detectType(text);
  /** @type {Map<string, Set<string>>} */
  const found = new Map();
  /** @type {Array<{ via: string, possible: string[] }>} */
  const dynamicCalls = [];
  /** @type {Set<string>} */
  const tables = new Set();
  /** @type {Set<string>} */
  const datasets = new Set();

  if (kind === 'jcl' || kind === 'proc') {
    const lines = text.split(/\r?\n/).filter((line) => line.startsWith('//') && !line.startsWith('//*')).map((line) => line.slice(0, 72).toUpperCase());
    const code = lines.join('\n');
    for (const name of all(code, /\bEXEC\s+PGM=([A-Z0-9#$@]+)/g)) add(found, 'programs', name);
    for (const name of all(code, /\bEXEC\s+(?:PROC=)?([A-Z#$@][A-Z0-9#$@]{0,7})(?=[,\s]|$)/gm)) if (name !== 'PGM') add(found, 'procedures', name);
    for (const name of all(code, /\bINCLUDE\s+MEMBER=([A-Z0-9#$@]+)/g)) add(found, 'includes', name);
    for (const name of all(code, /\bDSN(?:AME)?=([A-Z0-9#$@.-]+(?:\([A-Z0-9#$@+-]+\))?)/g)) if (!name.startsWith('&&')) datasets.add(name);
    // Programs run under the DB2 or IMS control program are named in the in-stream data.
    const upper = text.toUpperCase();
    for (const name of all(upper, /\bRUN\s+PROGRAM\s*\(\s*([A-Z0-9#$@]+)\s*\)/g)) add(found, 'programs', name);
  } else if (kind === 'bms') {
    // A map set names nothing else to fetch.
  } else if (kind === 'pli') {
    const upper = text.toUpperCase();
    for (const name of all(upper, /%INCLUDE\s+(?:[A-Z0-9#$@]+\s*\(\s*)?([A-Z0-9#$@]+)/g)) add(found, 'copybooks', name);
    for (const name of all(upper, /\bCALL\s+([A-Z#$@][A-Z0-9#$@]{0,7})\b/g)) add(found, 'programs', name);
  } else if (kind === 'assembler') {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('*')) continue;
      const copy = /^\S*\s+COPY\s+([A-Z0-9#$@]+)/i.exec(line.slice(0, 71));
      if (copy) add(found, 'copybooks', copy[1]);
      const call = /^\S*\s+(?:CALL|LINK|XCTL|LOAD)\s+(?:EP=)?([A-Z#$@][A-Z0-9#$@]{0,7})\b/i.exec(line.slice(0, 71));
      if (call) add(found, 'programs', call[1]);
    }
  } else {
    const code = cobolCode(text);
    for (const name of all(code, /\bCOPY\s+['"]?([A-Z0-9#$@-]+)['"]?/g)) add(found, 'copybooks', name);
    for (const name of all(code, /\bEXEC\s+SQL\s+INCLUDE\s+([A-Z0-9#$@]+)/g)) add(found, 'copybooks', name);
    for (const name of all(code, /\bCALL\s+['"]([A-Z0-9#$@]+)['"]/g)) add(found, 'programs', name);
    for (const name of all(code, /\bEXEC\s+CICS\s+(?:LINK|XCTL|LOAD)\b[^.]*?\bPROGRAM\s*\(\s*['"]([A-Z0-9#$@]+)['"]\s*\)/g)) add(found, 'programs', name);
    for (const name of all(code, /\bMAPSET\s*\(\s*['"]([A-Z0-9#$@]+)['"]\s*\)/g)) add(found, 'maps', name);
    for (const name of all(code, /\bTRANSID\s*\(\s*['"]([A-Z0-9#$@]{1,4})['"]\s*\)/g)) add(found, 'transactions', name);

    // CALL WS-PROGRAM, PROGRAM(WS-PROGRAM): the name is in a data item. Look for the literals that item is given.
    const viaNames = new Set([
      ...all(code, /\bCALL\s+([A-Z][A-Z0-9-]*)\b(?!\s*['"])/g),
      ...all(code, /\bEXEC\s+CICS\s+(?:LINK|XCTL|LOAD)\b[^.]*?\bPROGRAM\s*\(\s*([A-Z][A-Z0-9-]*)\s*\)/g),
    ]);
    for (const via of viaNames) {
      const escaped = via.replace(/[-]/g, '\\-');
      const possible = new Set([
        ...all(code, new RegExp(`\\bMOVE\\s+['"]([A-Z0-9#$@]+)['"]\\s+TO\\s+${escaped}\\b`, 'g')),
        ...all(code, new RegExp(`\\b${escaped}\\s+PIC(?:TURE)?\\s+\\S+\\s+VALUE\\s+['"]([A-Z0-9#$@]+)['"]`, 'g')),
      ].map((name) => name.trim()).filter((name) => MEMBER.test(name)));
      dynamicCalls.push({ via, possible: [...possible].sort() });
    }

    for (const block of code.matchAll(/\bEXEC\s+SQL\b(.*?)\bEND-EXEC\b/g)) {
      for (const name of all(block[1], /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?!:)([A-Z#$@][A-Z0-9_#$@]*(?:\.[A-Z#$@][A-Z0-9_#$@]*)?)\b/g)) {
        if (!['SELECT', 'SET', 'VALUES', 'WHERE', 'TABLE'].includes(name)) tables.add(name);
      }
    }
  }

  const list = (/** @type {string} */ key) => [...(found.get(key) ?? [])].sort();
  return {
    type: kind, copybooks: list('copybooks'), programs: list('programs'), maps: list('maps'), procedures: list('procedures'), includes: list('includes'),
    dynamicCalls: dynamicCalls.sort((a, b) => a.via.localeCompare(b.via)), tables: [...tables].sort(), datasets: [...datasets].sort(), transactions: list('transactions'),
  };
}

/** The kinds of reference that name another member to fetch, and the library role each is looked for in. */
export const FETCHABLE = Object.freeze({ copybooks: 'copybook', programs: 'cobol', maps: 'bms', procedures: 'proc', includes: 'jcl' });
