"""Exercise both STUN families on the packaged libnice using loopback only."""
import ipaddress
from pathlib import Path
import select
import socket
import struct
import sys
import time

sys.path.insert(0, str(Path(sys.executable).resolve().parents[2] / 'apps/native-capture/gstreamer'))
import sender


def reflect(sock, address):
    packet, peer = sock.recvfrom(2048)
    assert packet[:2] == b'\0\1' and packet[4:8] == bytes.fromhex('2112a442')
    ip = ipaddress.ip_address(address)
    masked = bytes(x ^ y for x, y in zip(ip.packed, packet[4:20]))
    value = struct.pack('!HH', 1 if ip.version == 4 else 2, peer[1] ^ 0x2112) + masked
    attr = struct.pack('!HH', 0x20, len(value)) + value
    sock.sendto(struct.pack('!HH', 0x101, len(attr)) + packet[4:20] + attr, peer)
    return peer[1]


def check(gst, webrtc, primary, relay):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as v4, socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as v6:
        v4.bind(('127.0.0.1', 0))
        v6.bind(('::1', 0))
        external = {v4: '192.0.2.11', v6: '2001:db8::11'}
        first, second = (v4, v6) if primary == 4 else (v6, v4)
        pc = gst.ElementFactory.make('webrtcbin')
        if relay:
            pc.set_property('ice-transport-policy', webrtc.WebRTCICETransportPolicy.RELAY)
        assert sender.configure_nice_local_addresses(pc, ['127.0.0.1', '::1'],
                                                      extra_stun=second.getsockname()[:2]) == 2
        host, port = first.getsockname()[:2]
        pc.set_property('stun-server', f'stun://[{host}]:{port}' if primary == 6 else f'stun://{host}:{port}')
        observed, reflected, hosts = {}, {}, {}

        def collect(_pc, _index, text):
            fields = text.split() if text else []
            if len(fields) >= 8 and fields[2].lower() == 'udp':
                if fields[7] == 'srflx':
                    reflected[fields[4]] = int(fields[5])
                if fields[7] == 'host':
                    hosts[fields[4]] = int(fields[5])

        pc.connect('on-ice-candidate', collect)
        pc.set_state(gst.State.PLAYING)
        try:
            channel = pc.emit('create-data-channel', 'probe', None)
            assert channel is not None
            offer = gst.Promise.new()
            pc.emit('create-offer', None, offer)
            offer.wait()
            reply = offer.get_reply()
            local = gst.Promise.new()
            pc.emit('set-local-description', reply.get_value('offer'), local)
            local.wait()
            until = time.monotonic() + 5
            while time.monotonic() < until:
                for sock in select.select([v4, v6], [], [], .05)[0]:
                    observed[external[sock]] = reflect(sock, external[sock])
                if pc.get_property('ice-gathering-state').value_nick == 'complete':
                    break
            else:
                raise TimeoutError('ICE gathering did not finish')
            if relay:
                assert not (hosts or reflected or observed), (hosts, reflected, observed)
            else:
                assert observed == reflected == {external[v4]: hosts['127.0.0.1'], external[v6]: hosts['::1']}, (hosts, reflected, observed)
            print('Primary IPv%d, relay=%s: OK' % (primary, relay))
        finally:
            pc.set_state(gst.State.NULL)


if __name__ == '__main__':
    _, gst, _, _, webrtc = sender.load_gstreamer()
    for primary in (4, 6):
        for relay in (False, True):
            check(gst, webrtc, primary, relay)
