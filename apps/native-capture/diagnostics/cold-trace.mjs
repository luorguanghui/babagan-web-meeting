// Passive event taps retain metadata only; media and decisions pass through the actual production classes.
import { ProjectPeerSender } from '/apps/web/src/meeting/software-media/peer-sender.ts';
import { ChannelSender } from '/apps/web/src/meeting/software-media/channel-sender.ts';
import { MEDIA_LABEL, parseFragment } from '/apps/web/src/meeting/software-media/protocol.ts';
import { MotionDeliveryWindow } from '/apps/web/src/meeting/motion-delivery.ts';
export function coldTrace() {
  const events = [];
  const mark = (name, ...fields) => events.push([Math.round((globalThis.performance.timeOrigin + globalThis.performance.now()) * 10) / 10, name, ...fields]);
  if (globalThis.VideoDecoder) {
    const probe = globalThis.VideoDecoder.isConfigSupported.bind(globalThis.VideoDecoder);
    globalThis.VideoDecoder.isConfigSupported = async (config) => {
      try {
        const result = await probe(config);
        mark('decoderProbe', config, result.supported);
        return result;
      }
      catch (error) {
        mark('decoderProbe', config, false, String(error));
        throw error;
      }
    };
    const configure = globalThis.VideoDecoder.prototype.configure;
    globalThis.VideoDecoder.prototype.configure = function (config) {
      try {
        const result = configure.call(this, config);
        mark('decoderConfig', config);
        return result;
      }
      catch (error) {
        mark('decoderConfigError', config, String(error));
        throw error;
      }
    };
  }
  const channelNumbers = new WeakMap();
  let channelNumber = 0, senderNumber = 0;
  const original = ChannelSender.prototype.send;
  ChannelSender.prototype.send = function (frame) {
    mark('admit', frame.id, frame.keyframe, frame.data.length, frame.timestampUs, this.channel?.bufferedAmount, channelNumbers.get(this.channel), this.generation);
    const sent = original.call(this, frame);
    void sent.then(ok => mark('sendResult', frame.id, ok, this.channel?.bufferedAmount, channelNumbers.get(this.channel), this.generation));
    return sent;
  };
  const sample = MotionDeliveryWindow.prototype.sample;
  MotionDeliveryWindow.prototype.sample = function (...args) {
    const result = sample.apply(this, args);
    mark('deliveryPolicy', ...args, result);
    return result;
  };
  const control = (channel, direction, data) => {
    if (typeof data !== 'string')
      return;
    try {
      const { type, generation, codec, message, decodedFrames, receivedBytes, codecs } = JSON.parse(data);
      mark('control', direction, channel.label, type, generation, codec, message, decodedFrames, receivedBytes, codecs, channelNumbers.get(channel));
    }
    catch { /* Non-media diagnostic channel. */ }
  };
  const send = globalThis.RTCDataChannel.prototype.send;
  globalThis.RTCDataChannel.prototype.send = function (data) {
    control(this, 'send', data);
    const result = send.call(this, data);
    if (this.label === MEDIA_LABEL && data instanceof ArrayBuffer) {
      const fragment = parseFragment(data);
      if (fragment.kind === 'video') mark('dispatch', channelNumbers.get(this), fragment.id, fragment.index, fragment.count);
    }
    return result;
  };
  return { events, mark,
    sender(settings) {
      const index = ++senderNumber;
      mark('sender', settings.nativeCodec ?? 'project', index);
      return new ProjectPeerSender({ ...settings, onError: message => { mark('senderError', message, index); settings.onError(message); } });
    },
    channel(ch) {
      channelNumbers.set(ch, ++channelNumber);
      mark('channel', ch.label, ch.protocol, ch.readyState, channelNumber);
      for (const type of ['open', 'close', 'error'])
        ch.addEventListener(type, () => mark('channel', ch.label, ch.protocol, type));
      ch.addEventListener('message', ({ data }) => control(ch, 'receive', data));
    }
  };
}
