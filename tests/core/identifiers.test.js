import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createMasker, hideIdentifiers, isLabel, maskStoredStory, valueOfLabel } from '../../src/core/identifiers.js';

// Numbers of the 000 area are never issued.
const A = '000-12-3456';
const B = '000987654';

describe('Social Security numbers in a ticket', () => {
  test('the same number has one label however it is written, across texts', () => {
    const { mask, identifiers } = createMasker([`SSN: ${A}`, `again ${A.replace(/-/g, '')}, a copy is ${B}`]);
    assert.equal(mask(`SSN: ${A}`), 'SSN: [SSN-1]');
    assert.equal(mask(`again ${A.replace(/-/g, '')}, a copy is ${B}`), 'again [SSN-1], a copy is [SSN-2]');
    assert.equal(mask('SSN000 12 3456.'), 'SSN[SSN-1].');
    assert.deepEqual([...identifiers()], [['SSN-1', '000123456'], ['SSN-2', B]]);
    assert.equal(mask(null), null);
  });

  test('nine digits are left alone in a ticket that has nothing to do with SSNs', () => {
    const text = 'Order 123456789 of build 2025-01-1234 failed';
    assert.equal(createMasker([text]).mask(text), text);
    const near = 'SSN missing for ORD123456789 and 1234567890';
    assert.equal(createMasker([near]).mask(near), near);
  });

  test('a label gives the number back only to a lookup, and results are labelled again', () => {
    const known = new Map([['SSN-1', '000123456'], ['SSN-2', B]]);
    for (const label of ['SSN-1', '[SSN-2]', 'ssn-1:dashed']) assert.ok(isLabel(label), label);
    for (const other of ['SSN', 'X-1', '42']) assert.equal(isLabel(other), false, other);
    assert.equal(valueOfLabel('[SSN-1]', known), '000123456');
    assert.equal(valueOfLabel('SSN-1:dashed', known), A);
    assert.equal(valueOfLabel('SSN-3', known), null);
    const when = new Date(0);
    assert.deepEqual(
      hideIdentifiers([{ KEY: '000123456', NUM: 987654, TEXT: `for ${A}!`, OTHER: '10001234567', N: 5, AT: when, NONE: null }], known),
      [{ KEY: '[SSN-1]', NUM: '[SSN-2]', TEXT: 'for [SSN-1]!', OTHER: '10001234567', N: 5, AT: when, NONE: null }],
    );
  });

  test('a ticket stored before this existed is masked once', () => {
    const story = maskStoredStory({ title: 'T', description: `SSN ${A}`, acceptanceCriteria: null });
    assert.deepEqual(story, { title: 'T', description: 'SSN [SSN-1]', acceptanceCriteria: null, labelsKey: null });
    const current = { description: 'SSN [SSN-1]', acceptanceCriteria: 'Order 123456789 is paid', labelsKey: 'k' };
    assert.equal(maskStoredStory(current).acceptanceCriteria, 'Order 123456789 is paid');
  });
});
