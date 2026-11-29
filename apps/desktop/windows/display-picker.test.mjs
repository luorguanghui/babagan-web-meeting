/* global DOMException */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { URL } from 'node:url';

const origin = 'https://meet.babagan.cloud';
const credential = '0123456789abcdef'.repeat(4);
const sessionId = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
const epoch = '2b847bc8-2c90-46dc-b8c0-e2ca82acf639';
const nextEpoch = 'cd296748-d35e-439f-b4cc-b9ba91bdc6e2';
const script = readFileSync(new URL('./display-picker.js', import.meta.url), 'utf8')
  .replace('"__BABAGAN_PICKER_ORIGIN__"', JSON.stringify(origin))
  .replace('"__BABAGAN_PICKER_CREDENTIAL__"', JSON.stringify(credential));

function setup({ frame = false, protocol = 'https:', pageOrigin = origin } = {}) {
  const messages = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = createContext({
    accept: value => messages.push(JSON.parse(JSON.stringify(value))),
    location: { origin: pageOrigin, protocol },
    crypto: { randomUUID },
    setInterval: callback => {
      const id = ++nextTimer;
      timers.set(id, callback);
      return id;
    },
    clearInterval: id => timers.delete(id)
  });
  const run = source => runInContext(source, context);
  const fixture = run(String.raw`
    window = globalThis;
    top = ${frame ? '{}' : 'window'};
    const states = new WeakMap();
    class EventTarget {
      addEventListener(name, fn) { states.get(this)[name] = fn; }
      removeEventListener(name) { delete states.get(this)[name]; }
    }
    class MediaStreamTrack extends EventTarget {
      constructor(surface, live = true) {
        super();
        states.set(this, { live, surface });
      }
      get readyState() { return states.get(this).live ? 'live' : 'ended'; }
      getSettings() {
        const surface = states.get(this).surface;
        return surface === undefined ? {} : { displaySurface: surface };
      }
      stop() { states.get(this).live = false; }
      endInBrowser() { states.get(this).live = false; states.get(this).ended?.(); }
    }
    const streamTracks = new WeakMap();
    class MediaStream {
      constructor(track) { streamTracks.set(this, [track]); }
      getVideoTracks() { return streamTracks.get(this).slice(); }
    }
    let options, allow, deny;
    const mediaDevices = { getDisplayMedia(value) {
      options = value;
      return new Promise((resolve, reject) => { allow = resolve; deny = reject; });
    } };
    const listeners = new Map();
    navigator = { mediaDevices };
    chrome = { webview: { postMessage(value) { accept(value); },
      addEventListener(name, listener) { listeners.set(name, listener); }
    } };
    ({ MediaStreamTrack, MediaStream, then: Promise.prototype.then, options: () => options,
      approve: stream => allow(stream), reject: error => deny(error),
      hostMessage: data => listeners.get('message')?.({ data }) })
  `);
  run(script);
  const receiveEpoch = value => fixture.hostMessage({ v: 1, type: 'displayPicker.epoch', epoch: value });
  receiveEpoch(epoch);
  const wait = promise => {
    Object.defineProperty(promise, 'constructor', { value: { [Symbol.species]: Promise } });
    return new Promise((resolve, reject) => Reflect.apply(fixture.then, promise, [resolve, reject]));
  };
  return {
    run, messages, receiveEpoch,
    pick: options => wait(Reflect.apply(run('__babaganPickDisplay'), undefined, [options, sessionId])),
    stream: (surface, live) => {
      const video = new fixture.MediaStreamTrack(surface, live);
      const stream = new fixture.MediaStream(video);
      return { stream, video };
    },
    getOptions: fixture.options,
    approve: fixture.approve,
    reject: fixture.reject,
    tick: () => [...timers.values()].forEach(callback => callback())
  };
}

test('installs the picker helper only in the HTTPS production top frame', () => {
  assert.equal(setup().run('typeof __babaganPickDisplay'), 'function');
  assert.equal(setup({ frame: true }).run('typeof __babaganPickDisplay'), 'undefined');
  assert.equal(setup({ protocol: 'blob:' }).run('typeof __babaganPickDisplay'), 'undefined');
  assert.equal(setup({ pageOrigin: origin + ':8443' }).run('typeof __babaganPickDisplay'), 'undefined');
  assert.equal(setup({ pageOrigin: origin + '.example' }).run('typeof __babaganPickDisplay'), 'undefined');
});

test('identifies an affirmative monitor choice and reports its browser Stop directly', async () => {
  const picker = setup();
  const options = { video: true, audio: false };
  const pending = picker.pick(options);
  assert.equal(picker.getOptions(), options);
  assert.deepEqual(picker.messages, []);
  const { stream, video } = picker.stream('monitor');
  picker.approve(stream);
  assert.equal(await pending, stream);
  assert.equal(picker.messages.length, 1);
  assert.deepEqual(picker.messages[0], {
    v: 1, type: 'displayPicker', state: 'selected', credential, epoch, sessionId,
    selectionId: picker.messages[0].selectionId
  });
  assert.match(picker.messages[0].selectionId, /^[0-9a-f-]{36}$/);
  picker.tick();
  video.endInBrowser();
  picker.tick();
  assert.deepEqual(picker.messages, ['selected', 'live', 'ended'].map(state => ({ ...picker.messages[0], state })));
});

test('a picker opened under a previous room or topology cannot authorize a native grant', async () => {
  const picker = setup();
  const pending = picker.pick({ video: true });
  picker.receiveEpoch(nextEpoch);
  const old = picker.stream('monitor');
  picker.approve(old.stream);
  assert.equal(await pending, old.stream);
  assert.deepEqual(picker.messages, []);

  const current = picker.pick({ video: true });
  const fresh = picker.stream('monitor');
  picker.approve(fresh.stream);
  assert.equal(await current, fresh.stream);
  assert.equal(picker.messages[0].epoch, nextEpoch);
  picker.receiveEpoch(null);
  picker.tick();
  assert.deepEqual(picker.messages.map(message => message.state), ['selected']);
});

test('leaves rejected, non-monitor and already-ended choices on the browser path', async () => {
  const picker = setup();
  const cancelled = picker.pick({ video: true });
  picker.reject(new DOMException('Selection cancelled', 'NotAllowedError'));
  await assert.rejects(cancelled, { name: 'NotAllowedError' });
  for (const [surface, live] of [['window', true], ['browser', true], ['monitor', false]]) {
    const pending = picker.pick({ video: true });
    const { stream } = picker.stream(surface, live);
    picker.approve(stream);
    assert.equal(await pending, stream);
  }
  picker.tick();
  assert.deepEqual(picker.messages, []);
});

test('checks native track state even when stop() does not emit an ended event', async () => {
  const picker = setup();
  const pending = picker.pick({ video: true });
  const { stream, video } = picker.stream('monitor');
  picker.approve(stream);
  await pending;
  video.stop();
  picker.tick();
  assert.deepEqual(picker.messages.map(message => message.state), ['selected', 'ended']);
});

test('late page patches cannot forge a choice or intercept the credential', async () => {
  const picker = setup();
  picker.run(`
    let intercepted = 0;
    const intercept = () => { intercepted++; throw new Error('untrusted replacement'); };
    mediaDevices.getDisplayMedia = intercept;
    MediaStream.prototype.getVideoTracks = intercept;
    MediaStreamTrack.prototype.getSettings = intercept;
    Object.defineProperty(MediaStreamTrack.prototype, 'readyState', { get: intercept });
    EventTarget.prototype.addEventListener = intercept;
    EventTarget.prototype.removeEventListener = intercept;
    Promise.prototype.then = intercept;
    Object.defineProperty(Promise.prototype, 'constructor', { get: intercept });
    Object.defineProperty(Promise, Symbol.species, { get: intercept });
    crypto.randomUUID = intercept;
    setInterval = clearInterval = chrome.webview.postMessage = intercept;
    Object.prototype.toJSON = intercept;
    Object.prototype.displaySurface = 'monitor';
  `);
  for (const surface of [undefined, 'monitor']) {
    const pending = picker.pick({ video: true });
    const { stream, video } = picker.stream(surface);
    picker.approve(stream);
    assert.equal(await pending, stream);
    if (surface === 'monitor') video.endInBrowser();
  }
  assert.deepEqual(picker.messages.map(message => message.state), ['selected', 'ended']);
  assert.equal(picker.messages[0].credential, credential);
  assert.equal(picker.run('intercepted'), 0);
  assert.equal(picker.run('__babaganPickDisplay.toString().includes("0123456789abcdef")'), false);
});
