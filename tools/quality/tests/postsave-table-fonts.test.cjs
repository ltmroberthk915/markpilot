'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const host = readFileSync(path.join(__dirname, '../../../MarkPilot-CM6/renderer/host.js'), 'utf8');
const start = host.indexOf('function ordinarySaveFontIntent()');
const end = host.indexOf('async function doSave(', start);
assert(start >= 0 && end > start);

function session(platform = 'Win32') {
  const source = {epoch: 'doc-1', sourceRevision: 7};
  let requests = 0;
  const state = {documentId: 'one', filePath: 'x.md', revision: 5, recoverySerial: 1,
    saveAsSerial: 2, fontSaveDocumentId: null, navigator: {platform}, window: {mpEngine: {
      documentSession: () => ({...source}), prepareSavedTableFonts: () => { requests++; },
    }}};
  const context = vm.createContext(state);
  vm.runInContext(host.slice(start, end), context);
  const receipt = {documentId: state.documentId, filePath: state.filePath, revision: state.revision};
  return {context, source, receipt, requests: () => requests};
}

test('a confirmed save prepares table fonts once for its current document', () => {
  const {context, receipt, requests} = session();
  const intent = context.ordinarySaveFontIntent();
  context.prepareAcknowledgedSaveFonts(intent, receipt);
  context.prepareAcknowledgedSaveFonts(intent, receipt);
  assert.equal(requests(), 1);
  assert.equal(context.ordinarySaveFontIntent(), null);
});

test('a changed document or stale receipt preserves the next opportunity', () => {
  const {context, source, receipt, requests} = session();
  const intent = context.ordinarySaveFontIntent();
  context.prepareAcknowledgedSaveFonts(intent, {...receipt, filePath: 'other.md'});
  source.sourceRevision++;
  context.prepareAcknowledgedSaveFonts(intent, receipt);
  assert.equal(requests(), 0);
  context.prepareAcknowledgedSaveFonts(context.ordinarySaveFontIntent(), receipt);
  assert.equal(requests(), 1);
});

test('other desktop platforms leave table fonts to the normal renderer', () => {
  for (const platform of ['MacIntel', 'Linux x86_64', '']) {
    const {context, requests} = session(platform);
    assert.equal(context.ordinarySaveFontIntent(), null);
    assert.equal(requests(), 0);
  }
});
