import { mediaRoutes } from './screen-moq-transport.js';

function supportsTransport(): boolean {
  return globalThis.isSecureContext && mediaRoutes().length > 0;
}

export function supportsMoqPublisher(): boolean {
  return supportsTransport() && typeof VideoEncoder === 'function' && typeof VideoFrame === 'function';
}

export function supportsMoqSubscriber(): boolean {
  return supportsTransport() && typeof VideoDecoder === 'function'
    && typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}
