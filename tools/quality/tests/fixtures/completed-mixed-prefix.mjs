import assert from 'node:assert/strict';
import { EditorState, Transaction } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { LanguageDescription, LanguageSupport, ParseContext, StreamLanguage, syntaxTree } from '@codemirror/language';
import { javascript } from '@codemirror/legacy-modes/mode/javascript';
import { Tree, TreeBuffer, TreeFragment, NodeProp } from '@lezer/common';
import { createAsyncMarkdown } from '../../../../dsh-markpilot/src-cm6/async-markdown.js';
import { createRawTreeCodec } from '../../../../dsh-markpilot/src-cm6/worker-tree-codec.js';

const codec = createRawTreeCodec({ Tree, TreeBuffer, NodeProp });
const rawParser = markdownLanguage.parser;
const fence = String.fromCharCode(96).repeat(3);
const short = '## Heading\n\n' + 'plain **safe**.\n\n'.repeat(15) +
  fence + 'js\nconst n = "abc";\n' + fence + '\n\n<div>good</div>\n\nplain $t$ tail';
const long = short + '\n\n' + fence + 'js\n' + 'let first = 42;\n'.repeat(7500) + fence + '\n\nfinal $t$ tail';
const js = LanguageDescription.of({ name: 'javascript', alias: ['js'], support: new LanguageSupport(StreamLanguage.define(javascript)) });
const lazy = LanguageDescription.of({ name: 'loading', load: () => new Promise(() => {}) });

function stateHarness(text, reuse) {
  const async = createAsyncMarkdown(markdownLanguage, { threshold: 1 });
  const field = async.extension[0], support = markdown({ base: async.language, codeLanguages: [js, lazy] });
  const wrapped = async.withMixedSupport(support, reuse);
  const calls = { pending: 0 };
  const native = support.language.parser.startParse;
  support.language.parser.startParse = function(...args) {
    if (ParseContext.get()?.state.field(field, false)?.status === 'pending') calls.pending++;
    return native.apply(this, args);
  };
  let state = EditorState.create({ doc: text, extensions: [async.extension, wrapped] });
  syntaxTree(state);
  const value = state.field(field), raw = rawParser.parse(text), wire = codec.encode(raw, rawParser.nodeSet);
  value.fragments = TreeFragment.addTree(raw); value.wire = wire; value.status = 'ready'; value.settle();
  return {
    calls, raw, wire, field,
    get state() { return state; },
    parse(viewport, stopAt = null, prepare = null) {
      // A real CM parse context lets each test control the viewport independently
      // of the editor selection and observe genuine nested skipped ranges.
      const cx = ParseContext.create(wrapped.language.parser, state, viewport);
      if (prepare) prepare(cx);
      if (stopAt === null) assert(cx.work(10000));
      else assert(cx.work(10000, stopAt));
      return cx;
    },
    edit(at, input = 'x') {
      state = state.update({ changes: { from: at, insert: input }, selection: { anchor: at + input.length },
        annotations: Transaction.userEvent.of(input === 'x' ? 'input.type' : 'input.type.compose') }).state;
      assert.equal(state.field(field).status, 'pending');
    }
  };
}
function describe(cx, positions) {
  const paths = [];
  for (const pos of positions) for (const side of [-1, 1]) {
    const path = [];
    for (let n = cx.tree.resolveInner(pos, side); n; n = n.parent) path.push([n.name, n.from, n.to]);
    paths.push(path);
  }
  return {
    tree: cx.tree.toString(), paths, rootProperties: cx.tree.propValues.map(([key, value]) => [typeof key === 'number' ? key : key.id, value]),
    valid: cx.fragments.map(f => [f.from, f.to, f.openStart, f.openEnd]),
    skipped: cx.skipped.map(r => [r.from, r.to]), scheduled: !!cx.scheduleOn
  };
}
function repeatedPendingCases() {
  const tests = [
    {name: 'repeated official pending with the same Worker and endpoint', text: short, fast: true},
    {name: 'second revision after a workerless ordinary key', text: short, fast: true, next: true},
    {name: 'pending prefix previously ended inside a supported HTML host', text: short, fast: true, cut: short.indexOf('good') + 1},
    {name: 'new raw identity cannot borrow a pending prefix', text: short, rawChanged: true},
    {name: 'earlier edit changes the exact retained endpoint', text: short, earlier: true},
    {name: 'old pending result stopped within the valid prefix', text: short, limited: true},
    {name: 'old pending result has an incomplete published fragment', text: short, partial: true},
    {name: 'an already scheduled foreign promise prevents a pending proof', text: short, scheduled: true},
    {name: 'an out-of-view nested stream prevents a pending proof', text: long, oldViewport: {from:0,to:1000}},
    {name: 'asynchronous nested load registers a second omitted range', text: short.replace('js\n','loading\n')},
  ];
  for (const test of tests) {
    const observed=[];
    for (const opt of [false,true]) {
      const h=stateHarness(test.text,opt), len=test.text.length;
      const cut=test.cut ?? test.text.lastIndexOf('$t$')+2;
      h.edit(cut); const reset=()=>{
        const raw=rawParser.parse(test.text), v=h.state.field(h.field);
        v.fragments=v.fragments.map(f=>new TreeFragment(f.from,f.to,raw,f.offset,f.openStart,f.openEnd));
      };
      // This intentionally supplies a fresh validated raw root for which a
      // complete ready mixed tree was never published.
      reset(); const locations=[20,cut-1,cut,cut+1,test.text.indexOf('const')+2,test.text.indexOf('good')+1];
      const original=h.calls.pending, first=h.parse(test.oldViewport || {from:0,to:len+1},
        test.limited?cut-3:len, test.scheduled ? cx=>{cx.scheduleOn=Promise.resolve();} : null);
      assert.equal(h.calls.pending-original,1,'a fresh source must first run the official mixed parser');
      const old = describe(first,locations);
      if(test.partial)first.fragments=[new TreeFragment(0,cut-1,first.tree,0,false,true)];
      if(test.rawChanged)reset();
      const prior=h.calls.pending;
      if(test.next)h.edit(h.state.doc.length,'你');
      if(test.earlier)h.edit(cut-45);
      const later=h.parse({from:0,to:h.state.doc.length},h.state.doc.length-1);
      const native=h.calls.pending-prior;
      if(opt && test.fast) assert.equal(native,0,test.name+' reuses all nested work');
      else assert(native>=1,test.name+' performs the authoritative mixed parse');
      const fresh=describe(later,locations);
      if(test.fast)assert.equal(later.scheduleOn,h.state.field(h.field).promise,'only the current Worker suffix remains scheduled');
      assert.deepEqual(describe(first,locations).paths,old.paths,'the first immutable syntax snapshot keeps its own nested tokens');
      observed.push([old,fresh]);
    }
    assert.deepEqual(observed[1],observed[0],test.name+' holds geometry, stop metadata, tokens, valid ranges and scheduling');
  }
  return tests.length;
}
export function run() {
  const old = globalThis.Worker; globalThis.Worker = class {};
  try {
    const waiting = short.replace('js\n', 'loading\n');
    const cases = [
      { name: 'ready prefix with completed JS and HTML', text: short, fast: true },
      { name: 'IME transaction reuses the same complete prefix', text: short, fast: true, input: '你' },
      { name: 'cut inside a retained embedded host', text: short, cut: short.indexOf('const n') + 4 },
      { name: 'cut inside a raw HTML host', text: short, cut: short.indexOf('good') + 1 },
      { name: 'raw snapshot has different identity', text: short, rawChanged: true },
      { name: 'completed fragment has an incomplete end', text: short, partial: true },
      { name: 'explicit stoppedAt stays on the official mixed path', text: short, stop: 200 },
      { name: 'bounded parse exactly at the valid prefix', text: short, stop: short.lastIndexOf('$t$') + 2, fast: true },
      { name: 'bounded read-ahead after all retained nodes', text: short, stop: short.length - 1, fast: true },
      { name: 'new viewport excludes a long retained fence', text: long, viewport: { from: 0, to: 2200 }, checkSkipped: true },
      { name: 'new viewport begins over 100k inside the fence', text: long, viewport: { from: 110000, to: long.length }, checkSkipped: true },
      { name: 'prior StreamLanguage skipped through a long fence', text: long, oldViewport: { from: 110000, to: 111000 }, oldSkipped: true },
      { name: 'unresolved nested parser schedules a second skip', text: waiting, oldScheduled: true },
    ];
    for (const test of cases) {
      const outputs = [];
      for (const opt of [false, true]) {
        const h = stateHarness(test.text, opt), len = test.text.length;
        const cut = test.cut ?? test.text.lastIndexOf('$t$') + 2;
        const locations = [0, 2, cut, len - 2, test.text.indexOf('<div>') + 2, test.text.indexOf('const') + 2];
        if (len > 100000) locations.push(600, 50000, 110020);
        const primary = h.parse(test.oldViewport || { from: 0, to: len });
        if (test.oldSkipped) assert(primary.skipped.length, 'the real StreamLanguage skipped an out-of-view interval');
        if (test.oldScheduled) assert(primary.scheduleOn && primary.fragments[0].to < len, 'nested promise cut the full fragment');
        const prior = describe(primary, locations);
        if (test.rawChanged) h.state.field(h.field).fragments = TreeFragment.addTree(rawParser.parse(test.text));
        if (test.partial) primary.fragments = [new TreeFragment(0, len - 5, primary.tree, 0, false, true)];
        h.edit(cut, test.input);
        const before = h.calls.pending, cx = h.parse(test.viewport || { from: 0, to: len + 1 }, test.stop ?? null);
        assert.equal(h.calls.pending - before, opt && test.fast ? 0 : 1, test.name + ' actual native mixed parse count');
        if (test.checkSkipped) assert(cx.skipped.length, 'the real current viewport must preserve its scheduled skips');
        assert.deepEqual(codec.encode(h.raw, rawParser.nodeSet), h.wire, 'shared prefix must not mutate the cached raw Worker tree');
        const held = describe(primary, locations);
        assert.equal(held.tree, prior.tree);
        assert.deepEqual(held.paths, prior.paths, 'an earlier published tree retains its nested tokens');
        outputs.push(describe(cx, locations));
      }
      assert.deepEqual(outputs[1], outputs[0], test.name + ' tree, nested tokens, fragments and scheduling');
    }
    return cases.length + repeatedPendingCases();
  } finally { if (old === undefined) delete globalThis.Worker; else globalThis.Worker = old; }
}
