/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { consumeSearchStream } from './api.ts';

function response(text: string, fragmented = false) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    if (fragmented) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    else controller.enqueue(bytes);
    controller.close();
  } }));
}

test('SSE handles fragmented UTF8, CRLF, multiline data and successful completion', async () => {
  const events: Array<[string, Record<string, unknown>]> = [];
  const stream = response(': heartbeat\r\nevent: logs\r\ndata: {"logs": [],\r\ndata: "mode": "keyword"}\r\n\r\nevent: chunk\r\ndata: {"text":"café 🚀"}\r\n\r\nevent: done\r\ndata: {"logs_searched":0}\r\n\r\n', true);
  await consumeSearchStream(stream, (event, data) => { events.push([event, data]); });
  assert.deepEqual(events.map(([event]) => event), ['logs', 'chunk', 'done']);
  assert.equal(events[1][1].text, 'café 🚀'); assert.equal(stream.body?.locked, false);
});

test('SSE rejects server errors, malformed data, premature EOF and HTTP failures', async () => {
  const noop = () => undefined;
  for (const [text, message] of [
    ['event: error\ndata: {"message":"Search failed"}\n\n', /Search failed/],
    ['event: chunk\ndata: {"text":"partial"}\n\n', /before completion/],
    ['', /before completion/],
    ['event: done\ndata: invalid\n\n', /JSON|Unexpected/],
  ] as const) {
    const stream = response(text); await assert.rejects(consumeSearchStream(stream, noop), message);
    assert.equal(stream.body?.locked, false);
  }
  await assert.rejects(consumeSearchStream(new Response(null, { status: 500 }), noop), /Search failed/);
});

test('SSE cancellation unblocks a pending read, cancels transport and releases reader', async () => {
  const controller = new AbortController(); let cancelled = false;
  const stream = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  const reading = consumeSearchStream(stream, () => undefined, controller.signal);
  controller.abort(); await assert.rejects(reading, { name: 'AbortError' });
  assert.equal(cancelled, true); assert.equal(stream.body?.locked, false);
});

test('SSE stops reading after done and cancels an otherwise open connection', async () => {
  let cancelled = false;
  const stream = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n')); },
    cancel() { cancelled = true; },
  }));
  await consumeSearchStream(stream, () => undefined);
  assert.equal(cancelled, true); assert.equal(stream.body?.locked, false);
});

test('dashboard visibility, polling, filters and cancellation prevent overlap and stale updates', async () => {
  // Exercise the actual component effects with deferred API responses and a
  // manual clock. No DOM renderer, browser, network or extra dependency needed.
  const source = fs.readFileSync(new URL('../pages/Dashboard.tsx', import.meta.url), 'utf8');
  const calls: Array<{ method: string; args: unknown[]; resolve: (value: unknown) => void }> = [];
  const api = Object.fromEntries(['getLogs', 'getStats', 'getServices', 'getAlerts', 'getAlertRules'].map(method => [method,
    (...args: unknown[]) => new Promise(resolve => { calls.push({ method, args, resolve }); }),
  ]));
  const hooks: Array<{ value?: unknown; deps?: unknown[]; cleanup?: () => void }> = [];
  const effects: Array<() => void> = [];
  const timeouts = new Map<number, () => void>(); const intervals = new Map<number, () => void>();
  const visibilityListeners = new Set<() => void>();
  const document = {
    hidden: false,
    addEventListener: (_event: string, callback: () => void) => { visibilityListeners.add(callback); },
    removeEventListener: (_event: string, callback: () => void) => { visibilityListeners.delete(callback); },
  };
  let cursor = 0; let timerId = 0;
  const changed = (previous?: unknown[], next?: unknown[]) => !previous || !next || next.some((value, i) => value !== previous[i]);
  const fakeReact = {
    useState(initial: unknown) {
      const hook = hooks[cursor++] ||= { value: initial };
      return [hook.value, (next: unknown) => { hook.value = typeof next === 'function' ? next(hook.value) : next; }];
    },
    useRef(initial: unknown) { const hook = hooks[cursor++] ||= { value: { current: initial } }; return hook.value; },
    useCallback(callback: unknown, deps: unknown[]) {
      const hook = hooks[cursor++] ||= {};
      if (changed(hook.deps, deps)) { hook.value = callback; hook.deps = deps; } return hook.value;
    },
    useEffect(callback: () => void | (() => void), deps: unknown[]) {
      const hook = hooks[cursor++] ||= {};
      if (changed(hook.deps, deps)) {
        effects.push(() => { hook.cleanup?.(); const cleanup = callback(); hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined; });
        hook.deps = deps;
      }
    },
  };
  const setTimer = (callback: () => void) => { const id = ++timerId; timeouts.set(id, callback); return id; };
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });
  const module = { exports: {} as { default?: () => unknown } };
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  vm.runInNewContext(compiled, {
    exports: module.exports, module, AbortController, console, document,
    setTimeout: setTimer, clearTimeout: (id: number) => timeouts.delete(id), window: { setTimeout: setTimer, clearTimeout: (id: number) => timeouts.delete(id) },
    setInterval: (callback: () => void) => { const id = ++timerId; intervals.set(id, callback); return id; }, clearInterval: (id: number) => intervals.delete(id),
    require: (id: string) => {
      if (id === 'react') return fakeReact;
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (id.includes('SessionContext')) return { useSession: () => ({ api }) };
      if (id.includes('utils/api')) return { consumeSearchStream };
      return {};
    },
  });
  const render = () => { cursor = 0; const tree = module.exports.default!(); effects.splice(0).forEach(effect => effect()); return tree; };
  const tickInitial = () => { const scheduled = [...timeouts.values()]; timeouts.clear(); scheduled.forEach(callback => callback()); };
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
  const resolveAll = (pending: typeof calls) => pending.forEach(call => call.resolve(call.method === 'getLogs' ? { logs: [{ message: 'initial' }] } : []));
  render(); tickInitial();
  assert.equal(calls.length, 5);
  intervals.forEach(callback => callback()); assert.equal(calls.length, 5, 'pending refreshes must not overlap');
  resolveAll(calls); await settle();
  const beforeHidden = calls.length;
  const oldTimers = [...intervals.values()];
  document.hidden = true; visibilityListeners.forEach(callback => callback());
  assert.equal(intervals.size, 0);
  oldTimers.forEach(callback => callback()); assert.equal(calls.length, beforeHidden);
  document.hidden = false; visibilityListeners.forEach(callback => callback());
  assert.equal(calls.length, beforeHidden + 4, 'visible tabs refresh immediately');
  assert.equal(intervals.size, 2);
  visibilityListeners.forEach(callback => callback());
  assert.equal(calls.length, beforeHidden + 4, 'visibility changes cannot overlap pending requests');
  resolveAll(calls.slice(beforeHidden)); await settle();
  const tree = render();
  const nodes: Array<{ type: unknown; props: Record<string, unknown> }> = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (value && typeof value === 'object' && 'props' in value) {
      const node = value as typeof nodes[number]; nodes.push(node); visit(node.props.children);
    }
  };
  visit(tree);
  const select = nodes.find(node => node.type === 'select' && Array.isArray(node.props.children) && node.props.children.some(option => option?.props?.value === 'ERROR'));
  assert(select);
  intervals.forEach(callback => callback());
  const oldRequest = calls.filter(call => call.method === 'getLogs').at(-1)!;
  const beforeFilter = calls.length;
  (select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'ERROR' } });
  render(); tickInitial();
  assert.equal(calls.length, beforeFilter + 1); assert.equal(calls.at(-1)?.method, 'getLogs');
  const filtered = calls.at(-1)!;
  assert.equal((filtered.args[0] as Record<string, string>).level, 'ERROR');
  assert.deepEqual(Object.keys(filtered.args[0] as object), ['level']);
  assert.equal((oldRequest.args[1] as AbortSignal).aborted, true);
  filtered.resolve({ logs: [{ message: 'new filtered result' }] }); await settle();
  oldRequest.resolve({ logs: [{ message: 'stale result' }] }); await settle();
  assert.deepEqual(hooks[0].value, [{ message: 'new filtered result' }]);
  hooks.forEach(hook => hook.cleanup?.());
  assert.equal(intervals.size, 0);
  assert.equal(visibilityListeners.size, 0);
  assert(calls.slice(beforeFilter - 3, beforeFilter).every(call => (call.args.at(-1) as AbortSignal).aborted));
});
