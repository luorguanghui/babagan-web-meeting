import io
import struct
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import sender


class SenderProtocolTest(unittest.TestCase):
    def test_accepts_binary_and_json_records(self):
        body = b'K' + struct.pack('>Q', 1790000000000000) + b'\x01\x02'
        stream = io.BytesIO(struct.pack('>I', len(body)) + body)
        self.assertEqual(sender.read_record(stream), (b'K', body[1:]))
        self.assertIsNone(sender.read_record(stream))

    def test_reads_complete_record_from_partial_pipe_reads(self):
        class PartialPipe(io.BytesIO):
            def read(self, size):
                return super().read(min(size, 2))
        command = b'J{}'
        pipe = PartialPipe(struct.pack('>I', len(command)) + command)
        self.assertEqual(sender.read_record(pipe), (b'J', b'{}'))

    def test_rejects_truncated_and_overlong_records(self):
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(b'\x00\x01'))
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(struct.pack('>I', sender.MAX_RECORD + 1)))
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(struct.pack('>I', 6) + b'J{}'))

    def test_video_overflow_waits_for_independent_key_without_dropping_audio(self):
        pending = sender.Inbox()
        pending.put(b'K', b'first')
        pending.put(b'A', b'audio')
        for _ in range(sender.MAX_VIDEO_INBOX):
            pending.put(b'V', b'delta')
        self.assertTrue(pending.need_keyframe)
        pending.put(b'V', b'discard')
        pending.put(b'J', b'{}')
        pending.put(b'K', b'new')
        pending.put(b'V', b'dependent')
        self.assertEqual(pending.take(), [(b'A', b'audio'), (b'J', b'{}'),
                                          (b'K', b'new'), (b'V', b'dependent')])

    def test_only_explicit_selected_non_relay_pairs_allow_control(self):
        def candidate(kind):
            return SimpleNamespace(stats=SimpleNamespace(type=kind))
        pair = SimpleNamespace(local=candidate('host'), remote=candidate('relay'))
        self.assertEqual(sender.selected_candidate_types(pair), ('host', 'relay'))
        self.assertFalse(sender.is_direct_pair(*sender.selected_candidate_types(pair)))
        pair.remote = candidate('srflx')
        self.assertTrue(sender.is_direct_pair(*sender.selected_candidate_types(pair)))
        self.assertEqual(sender.selected_candidate_types(None), (None, None))

    def test_default_and_explicit_relay_leave_ice_agent_alone(self):
        peer = Mock()
        with patch.dict('os.environ', {}, clear=True):
            sender.configure_local_ice_address(peer, 'all')
        with patch.dict('os.environ', {'BABAGAN_GSTREAMER_ICE_LOCAL_IPV4': '192.168.10.25'}):
            sender.configure_local_ice_address(peer, 'relay')
        self.assertEqual(peer.mock_calls, [])

    def test_explicit_ice_address_requires_the_verified_binary_before_accessing_the_agent(self):
        peer = Mock()
        with patch.dict('os.environ', {'BABAGAN_GSTREAMER_ICE_LOCAL_IPV4': '192.168.10.25'}):
            with patch.object(sender, 'has_fixed_ice_agent', return_value=False):
                with self.assertRaisesRegex(ValueError, 'verified GStreamer'):
                    sender.configure_local_ice_address(peer, 'all')
        peer.get_property.assert_not_called()

    def test_fixed_runtime_still_requires_an_active_physical_address(self):
        peer = Mock()
        with patch.dict('os.environ', {'BABAGAN_GSTREAMER_ICE_LOCAL_IPV4': '192.168.10.25'}):
            with patch.object(sender, 'has_fixed_ice_agent', return_value=True):
                with patch.object(sender, 'is_physical_ipv4', return_value=False):
                    with self.assertRaisesRegex(ValueError, 'physical adapter'):
                        sender.configure_local_ice_address(peer, 'all')
        peer.get_property.assert_not_called()

    def test_verified_and_physical_address_is_added_before_gathering(self):
        agent = Mock()
        peer = Mock()
        peer.get_property.return_value = agent
        with patch.dict('os.environ', {'BABAGAN_GSTREAMER_ICE_LOCAL_IPV4': '192.168.10.25'}):
            with patch.object(sender, 'has_fixed_ice_agent', return_value=True):
                with patch.object(sender, 'is_physical_ipv4', return_value=True):
                    sender.configure_local_ice_address(peer, 'all')
        peer.get_property.assert_called_once_with('ice-agent')
        agent.emit.assert_called_once_with('add-local-ip-address', '192.168.10.25')


if __name__ == '__main__':
    unittest.main()
