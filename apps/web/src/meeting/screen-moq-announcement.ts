// @moq/net returns from announce() when the *local* table changes. It logs a
// remote refusal and keeps the connection open. A publisher-only draft-18
// connection opens exactly one outgoing bidi stream, for PUBLISH_NAMESPACE.
// Observe the answer on that control stream, leaving every media stream alone.
const requestOk = 0x07;

export function watchMoqAnnouncement(transport: WebTransport) {
  const result = Promise.withResolvers<boolean>();
  let opened = false;
  const observed = new Proxy(transport, {
    get(target, key) {
      if (key === 'createBidirectionalStream') {
        return async (options?: WebTransportSendStreamOptions) => {
          const stream = await target.createBidirectionalStream(options);
          if (opened) return stream;
          opened = true;
          const [readable, response] = stream.readable.tee();
          void accepted(response).then(result.resolve, () => result.resolve(false));
          return { readable, writable: stream.writable };
        };
      }
      // WebTransport methods and property accessors require the real receiver.
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { transport: observed, accepted: result.promise };
}

// The type is followed by a big-endian uint16 message length. Wait for the
// whole answer even when its three-byte header arrives in separate reads.
async function accepted(response: ReadableStream<Uint8Array>): Promise<boolean> {
  const reader = response.getReader();
  const header = new Uint8Array(3);
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (bytes < 3) header.set(value.subarray(0, 3 - bytes), bytes);
      bytes += value.length;
      if (bytes > 0 && header[0] !== requestOk) return false;
      if (bytes >= 3 && bytes >= 3 + header[1] * 256 + header[2]) return true;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
