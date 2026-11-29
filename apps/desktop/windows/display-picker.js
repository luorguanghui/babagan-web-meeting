/* global window, location, navigator, MediaStream, MediaStreamTrack, crypto, setInterval, clearInterval, EventTarget */
(() => {
  'use strict';
  const origin = "__BABAGAN_PICKER_ORIGIN__";
  if (window !== window.top || location.protocol !== 'https:' || location.origin !== origin) return;
  const credential = "__BABAGAN_PICKER_CREDENTIAL__";

  const devices = navigator.mediaDevices;
  const webview = window.chrome?.webview;
  if (typeof devices?.getDisplayMedia !== 'function' || typeof webview?.postMessage !== 'function'
    || typeof webview.addEventListener !== 'function'
    || typeof MediaStream === 'undefined' || typeof MediaStreamTrack === 'undefined'
    || typeof crypto.randomUUID !== 'function') return;

  // This runs before any page scripts. Keep the browser methods used for proof
  // and the WebView sender here even when the page changes their properties.
  const bindCall = method => Function.prototype.call.bind(method);
  const pick = devices.getDisplayMedia.bind(devices);
  const post = webview.postMessage.bind(webview);
  const nextId = crypto.randomUUID.bind(crypto);
  const startTimer = setInterval.bind(window);
  const stopTimer = clearInterval.bind(window);
  const then = bindCall(Promise.prototype.then);
  const getTracks = bindCall(MediaStream.prototype.getVideoTracks);
  const getSettings = bindCall(MediaStreamTrack.prototype.getSettings);
  const ownProperty = Object.getOwnPropertyDescriptor;
  const stateGetter = ownProperty(MediaStreamTrack.prototype, 'readyState')?.get;
  if (typeof stateGetter !== 'function') return;
  const readyState = bindCall(stateGetter);
  const listen = bindCall(EventTarget.prototype.addEventListener);
  const unlisten = bindCall(EventTarget.prototype.removeEventListener);
  const create = Object.create;
  const define = Object.defineProperty;
  const promiseConstructor = create(null);
  promiseConstructor[Symbol.species] = Promise;
  const promiseDescriptor = create(null);
  promiseDescriptor.value = Object.freeze(promiseConstructor);

  let epoch = null;
  webview.addEventListener('message', event => {
    // WebView2 supplies its own host-message event shape.
    const message = ownProperty(event, 'data')?.value ?? event.data;
    if (message === null || typeof message !== 'object'
      || ownProperty(message, 'type')?.value !== 'displayPicker.epoch') return;
    const next = ownProperty(message, 'epoch')?.value;
    if (next === null || typeof next === 'string' && next.length === 36) epoch = next;
  });

  const isLiveMonitor = track => readyState(track) === 'live'
    && ownProperty(getSettings(track), 'displaySurface')?.value === 'monitor';

  function watch(track, sessionId, pickerEpoch) {
    const selectionId = nextId();
    const send = state => {
      // Only primitive fields on a null-prototype object reach the serializer.
      const message = create(null);
      message.v = 1;
      message.type = 'displayPicker';
      message.credential = credential;
      message.epoch = pickerEpoch;
      message.state = state;
      message.sessionId = sessionId;
      message.selectionId = selectionId;
      try { post(message); } catch { /* The native lease expires without messages. */ }
    };
    const cleanup = () => {
      stopTimer(timer);
      unlisten(track, 'ended', ended);
    };
    const ended = () => {
      if (isLiveMonitor(track)) return;
      cleanup();
      send('ended');
    };
    listen(track, 'ended', ended);
    const timer = startTimer(() => {
      if (epoch !== pickerEpoch) { cleanup(); return; }
      // Calling track.stop() does not emit an ended event.
      if (isLiveMonitor(track)) send('live');
      else ended();
    }, 2000);
    send('selected');
  }

  define(window, '__babaganPickDisplay', {
    value: function (options, sessionId) {
      const pickerEpoch = epoch;
      const pending = pick(options);
      if (pickerEpoch === null || typeof sessionId !== 'string' || sessionId.length !== 36) return pending;
      try {
        // Native then still resolves the promise's species at call time.
        define(pending, 'constructor', promiseDescriptor);
        return then(pending, stream => {
          if (epoch === pickerEpoch) {
            try {
              const tracks = getTracks(stream);
              if (tracks.length === 1 && isLiveMonitor(tracks[0])) watch(tracks[0], sessionId, pickerEpoch);
            } catch { /* The picker stream can still be shared by the browser. */ }
          }
          return stream;
        });
      } catch { return pending; }
    }
  });
})();
