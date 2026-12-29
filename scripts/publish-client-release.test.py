#!/usr/bin/env python3
"""Isolated publication tests using a newly generated RSA fixture key, never the release key."""

import base64
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("publisher", Path(__file__).with_name("publish-client-release.py"))
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)
OPENSSL = os.environ.get("OPENSSL") or shutil.which("openssl")
if not OPENSSL and Path("C:/Program Files/Git/usr/bin/openssl.exe").is_file():
    OPENSSL = "C:/Program Files/Git/usr/bin/openssl.exe"

WINDOWS_METADATA = ("windows-current/release-manifest.json", "windows-current/release-proof.json",
                    "windows-current/stable.json", "windows-current/catalog.json")
ANDROID_METADATA = ("android-current/release-manifest.json", "android-current/release-proof.json",
                    "android-current/stable.json", "android-current/catalog.json")


@unittest.skipUnless(OPENSSL, "OpenSSL required for real RSA signature tests")
class PublisherTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.keys = tempfile.TemporaryDirectory(prefix="babagan-test-keys-")
        cls.private = Path(cls.keys.name) / "fixture-private.pem"
        subprocess.run([OPENSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", str(cls.private)], check=True, capture_output=True)
        der = subprocess.run([OPENSSL, "pkey", "-in", str(cls.private), "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
        modulus = subprocess.run([OPENSSL, "rsa", "-in", str(cls.private), "-noout", "-modulus"], check=True, capture_output=True).stdout.decode().strip().split("=", 1)[1]
        cls.key = {"schema": 1, "keyId": "babagan-" + publisher.sha(der)[:16], "algorithm": "RS256",
                   "spkiBase64": base64.b64encode(der).decode(), "modulusBase64": base64.b64encode(bytes.fromhex(modulus)).decode(), "exponentBase64": "AQAB"}
        cls.key_path = Path(cls.keys.name) / "fixture-public.json"
        cls.key_path.write_bytes(publisher.encoded(cls.key))

    @classmethod
    def tearDownClass(cls):
        cls.keys.cleanup()

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="babagan-publish-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.downloads = self.root / "downloads"
        self.state = self.root / ".downloads-client-publisher"
        self.windows_state = self.root / ".downloads-windows-client-publisher"

    def sign(self, value):
        payload = publisher.encoded(value)[:-1]
        signature = subprocess.run([OPENSSL, "dgst", "-sha256", "-sign", str(self.private)], input=payload, check=True, capture_output=True).stdout
        return {"schema": 1, "keyId": self.key["keyId"], "payloadBase64": base64.b64encode(payload).decode(), "signatureBase64": base64.b64encode(signature).decode()}

    def stage(self, sequence=1, version="1.0.0", content=b"first", name=None, mutate_manifest=None, mutate_feed=None,
              windows_only=False, android_only=False):
        source = self.root / (name or f"stage-{sequence}")
        source.mkdir()
        channel = "windows" if windows_only else "android" if android_only else None
        metadata_dir = source / (channel + "-current") if channel else source
        metadata_dir.mkdir(exist_ok=True)
        platforms = (channel,) if channel else ("windows", "android")
        manifest = {"schema": 1, "product": "babagan-client-release", "sequence": sequence, "source": "a" * 40, "releases": {}}
        catalog, envelopes = {"schema": 1, "releases": {}}, {}
        for platform in platforms:
            filenames = ["client.zip", f"BabaganClientSetup-{version}.exe"] if platform == "windows" else ["Babagan.apk"]
            if platform == "windows" and publisher.version(version) >= (0, 1, 108):
                filenames.insert(1, "third-party-sources.zip")
            artifacts = []
            for filename in filenames:
                path = f"{platform}/{version}/{filename}"
                data = platform.encode() + filename.encode() + content
                target = source / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                artifacts.append({"path": path, "sha256": publisher.sha(data), "bytes": len(data)})
            manifest["releases"][platform] = {"version": version, "artifacts": artifacts}
            feed = {"schema": 1, "product": "babagan-client", "platform": platform, "channel": "stable", "sequence": sequence,
                    "version": version, "releasedAt": "2026-11-07T00:00:00.000Z", "minHostProtocol": 1,
                    "artifact": {"url": publisher.ORIGIN + artifacts[0]["path"], "sha256": artifacts[0]["sha256"], "bytes": artifacts[0]["bytes"]}}
            if mutate_feed:
                mutate_feed(feed)
            envelope = self.sign(feed)
            feed_dir = metadata_dir if channel else source / platform
            (feed_dir / "stable.json").write_bytes(publisher.encoded(envelope))
            envelopes[platform] = envelope
            catalog["releases"][platform] = {"available": True, "version": version, "url": "/downloads/clients/" + artifacts[-1]["path"],
                                            "sha256": artifacts[-1]["sha256"], "bytes": artifacts[-1]["bytes"]}
        if mutate_manifest:
            mutate_manifest(manifest)
        (metadata_dir / "release-manifest.json").write_bytes(publisher.encoded(self.sign(manifest)))
        (metadata_dir / "catalog.json").write_bytes(publisher.encoded(catalog))
        proof = {"source": "a" * 40, "keyId": self.key["keyId"], "sequence": sequence, "versions": {p: version for p in platforms},
                 "signedFeedSha256": {p: publisher.sha(publisher.encoded(e)[:-1]) for p, e in envelopes.items()}}
        (metadata_dir / "release-proof.json").write_bytes(publisher.encoded(proof))
        return source

    def publish(self, source, **kwargs):
        return publisher.publish(source, self.downloads, self.key_path, OPENSSL, **kwargs)

    def metadata(self):
        return {p: (self.downloads / "clients" / p).read_bytes() for p in publisher.METADATA}

    def test_android_only_publish_preserves_the_legacy_and_windows_channels(self):
        self.publish(self.stage(7, "0.1.6"))
        self.publish(self.stage(34, "0.1.33", windows_only=True), windows_only=True)
        clients = self.downloads / "clients"
        legacy_android = "android/0.1.6/Babagan.apk"
        paths = (*publisher.METADATA, *WINDOWS_METADATA, legacy_android)
        prior = {p: (clients / p).read_bytes() for p in paths}
        android = self.stage(8, "0.1.7", android_only=True)

        self.assertEqual(self.publish(android, dry_run=True, android_only=True),
                         {"dryRun": True, "sequence": 8, "artifacts": 1})
        with publisher.publication_lock(self.state), publisher.publication_lock(self.windows_state):
            self.assertEqual(self.publish(android, android_only=True),
                             {"published": True, "sequence": 8, "versions": {"android": "0.1.7"}})

        for path in (*ANDROID_METADATA, "android/0.1.7/Babagan.apk"):
            self.assertEqual((clients / path).read_bytes(), (android / path).read_bytes())
        self.assertEqual({p: (clients / p).read_bytes() for p in paths}, prior)
        self.assertEqual(len(list((self.root / ".downloads-android-client-publisher" / "history").glob("*.json"))), 1)

    def test_windows_only_publish_uses_its_own_metadata_and_state(self):
        self.publish(self.stage(10))
        legacy = self.metadata()
        windows = self.stage(1, "2.0.0", windows_only=True)
        with publisher.publication_lock(self.state):
            result = self.publish(windows, windows_only=True)

        self.assertEqual(result, {"published": True, "sequence": 1, "versions": {"windows": "2.0.0"}})
        clients = self.downloads / "clients"
        for path in (*WINDOWS_METADATA, "windows/2.0.0/client.zip", "windows/2.0.0/third-party-sources.zip",
                     "windows/2.0.0/BabaganClientSetup-2.0.0.exe"):
            self.assertEqual((clients / path).read_bytes(), (windows / path).read_bytes())
        self.assertEqual(self.metadata(), legacy)
        self.assertFalse((clients / "android/2.0.0").exists())
        self.assertEqual(len(list((self.windows_state / "history").glob("*.json"))), 1)
        self.assertEqual(len(list((self.state / "history").glob("*.json"))), 1)

    def test_windows_requires_the_separate_matching_sources_from_108(self):
        self.publish(self.stage(108, "0.1.107", windows_only=True), windows_only=True)
        bundle = self.stage(109, "0.1.108", windows_only=True)
        (bundle / "windows/0.1.108/third-party-sources.zip").write_bytes(b"another release")
        with self.assertRaises(publisher.ReleaseError):
            self.publish(bundle, windows_only=True)
        self.assertFalse((self.downloads / "clients/windows/0.1.108").exists())

    @unittest.skipUnless(shutil.which("node"), "Node required for release preparation")
    def test_prepare_and_publish_across_the_windows_layout_change(self):
        scripts = self.root / "scripts"
        scripts.mkdir()
        for filename in ("prepare-client-release.mjs", "client-release-tools.mjs"):
            shutil.copyfile(Path(__file__).with_name(filename), scripts / filename)
        shutil.copyfile(self.key_path, scripts / "windows-update-public-key.json")
        build = self.root / "output/desktop-client"
        build.mkdir(parents=True)
        for patch_version in (107, 108, 109):
            sequence = patch_version + 1
            version = f"0.1.{patch_version}"
            info = {"version": version, "sequence": sequence, "source": "a" * 40, "dirty": False,
                    "product": "babagan-client", "updateKeyId": self.key["keyId"]}
            files = {"zip": "client.zip", "installer": f"BabaganClientSetup-{version}.exe"}
            if patch_version >= 108:
                files["sources"] = "third-party-sources.zip"
            for kind, name in files.items():
                data = (name + version).encode()
                (build / name).write_bytes(data)
                info[kind] = {"file": name, "bytes": len(data), "sha256": publisher.sha(data)}
            (build / "release.json").write_bytes(publisher.encoded(info))
            target = self.root / "output" / version
            subprocess.run(["node", str(scripts / "prepare-client-release.mjs"), "--windows-only",
                            "--destination", str(target), "--sequence", str(sequence)], check=True,
                           env={**os.environ, "BABAGAN_WINDOWS_UPDATE_KEY": str(self.private)}, capture_output=True)
            self.publish(target, windows_only=True)
            clients = self.downloads / "clients"
            for name in files.values():
                self.assertEqual((clients / "windows" / version / name).read_bytes(), (build / name).read_bytes())
            catalog = publisher.parse_json((clients / "windows-current/catalog.json").read_bytes())
            self.assertTrue(catalog["releases"]["windows"]["url"].endswith(files["installer"]))

    def test_windows_only_rejects_tampered_feed_signature(self):
        windows = self.stage(windows_only=True)
        path = windows / "windows-current/stable.json"
        envelope = publisher.parse_json(path.read_bytes())
        payload = publisher.parse_json(base64.b64decode(envelope["payloadBase64"]))
        payload["sequence"] = 20
        envelope["payloadBase64"] = base64.b64encode(publisher.encoded(payload)).decode()
        path.write_bytes(publisher.encoded(envelope))
        with self.assertRaisesRegex(publisher.ReleaseError, "signature mismatch"):
            self.publish(windows, windows_only=True)
        self.assertFalse(self.downloads.exists())

    def test_windows_only_rejects_sequence_or_version_rollback(self):
        self.publish(self.stage(5, "2.0.0", windows_only=True), windows_only=True)
        feed = self.downloads / "clients/windows-current/stable.json"
        current = feed.read_bytes()
        for sequence, version in ((4, "3.0.0"), (6, "1.0.0")):
            with self.subTest(sequence=sequence, version=version):
                windows = self.stage(sequence, version, windows_only=True)
                with self.assertRaisesRegex(publisher.ReleaseError, "rollback refused"):
                    self.publish(windows, windows_only=True)
                self.assertEqual(feed.read_bytes(), current)

    def test_windows_only_cli_uses_windows_public_key_by_default(self):
        source = self.stage(windows_only=True)
        script = self.root / "publish-client-release.py"
        shutil.copyfile(publisher.__file__, script)
        shutil.copyfile(self.key_path, self.root / "windows-update-public-key.json")
        result = subprocess.run([sys.executable, "-B", str(script), str(source), "--windows-only", "--dry-run",
                                 "--downloads-root", str(self.downloads), "--openssl", OPENSSL], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
        self.assertEqual(publisher.parse_json(result.stdout), {"dryRun": True, "sequence": 1, "artifacts": 3})
        self.assertFalse(self.downloads.exists())

    def test_publish_idempotent_preserves_legacy_and_runtime(self):
        self.downloads.mkdir()
        (self.downloads / "legacy.exe").write_bytes(b"legacy")
        (self.downloads / "runtime").mkdir()
        (self.downloads / "runtime" / "runtime.zip").write_bytes(b"runtime")
        source = self.stage()
        self.assertTrue(self.publish(source)["published"])
        self.assertEqual(self.metadata(), {p: (source / p).read_bytes() for p in publisher.METADATA})
        self.assertTrue(self.publish(source)["published"])
        self.assertEqual((self.downloads / "legacy.exe").read_bytes(), b"legacy")
        self.assertEqual((self.downloads / "runtime" / "runtime.zip").read_bytes(), b"runtime")
        self.assertFalse((self.state / "pending.json").exists())
        self.assertEqual(len(list((self.state / "history").glob("*.json"))), 2)

    def test_dry_run_creates_no_destination_or_state(self):
        self.assertTrue(self.publish(self.stage(), dry_run=True)["dryRun"])
        self.assertFalse(self.downloads.exists())
        self.assertFalse(self.state.exists())

    def test_signature_tampering_rejected_before_publication(self):
        source = self.stage()
        path = source / "windows/stable.json"
        envelope = publisher.parse_json(path.read_bytes())
        payload = publisher.parse_json(base64.b64decode(envelope["payloadBase64"]))
        payload["sequence"] = 20
        envelope["payloadBase64"] = base64.b64encode(publisher.encoded(payload)).decode()
        path.write_bytes(publisher.encoded(envelope))
        with self.assertRaisesRegex(publisher.ReleaseError, "signature mismatch"):
            self.publish(source)
        self.assertFalse(self.downloads.exists())
        self.assertFalse(self.state.exists())

    def test_unsigned_catalog_cannot_redirect_installer(self):
        source = self.stage()
        path = source / "catalog.json"
        catalog = publisher.parse_json(path.read_bytes())
        catalog["releases"]["windows"]["url"] = "https://evil.example/setup.exe"
        path.write_bytes(publisher.encoded(catalog))
        with self.assertRaisesRegex(publisher.ReleaseError, "Catalog differs"):
            self.publish(source)
        self.assertFalse(self.downloads.exists())

    def test_corrupt_artifact_rejected_before_publication(self):
        source = self.stage()
        (source / "windows/1.0.0/BabaganClientSetup-1.0.0.exe").write_bytes(b"malicious")
        with self.assertRaisesRegex(publisher.ReleaseError, "size mismatch"):
            self.publish(source)
        self.assertFalse(self.downloads.exists())

    def test_signed_unsafe_artifact_path_rejected(self):
        source = self.stage(mutate_manifest=lambda value: value["releases"]["windows"]["artifacts"][1].update(path="../escape.exe"))
        with self.assertRaisesRegex(publisher.ReleaseError, "artifact path"):
            self.publish(source)
        self.assertFalse(self.downloads.exists())

    def test_signed_untrusted_feed_url_rejected(self):
        source = self.stage(mutate_feed=lambda value: value["artifact"].update(url="https://evil.example/update"))
        with self.assertRaisesRegex(publisher.ReleaseError, "Untrusted artifact"):
            self.publish(source)

    def test_duplicate_json_keys_rejected(self):
        source = self.stage()
        path = source / "catalog.json"
        path.write_bytes(path.read_bytes().replace(b'{"schema":1', b'{"schema":1,"schema":1', 1))
        with self.assertRaisesRegex(publisher.ReleaseError, "Duplicate JSON key"):
            self.publish(source)

    def test_same_version_different_bytes_refused(self):
        self.publish(self.stage())
        before = self.metadata()
        with self.assertRaisesRegex(publisher.ReleaseError, "mismatch"):
            self.publish(self.stage(2, content=b"other"))
        self.assertEqual(self.metadata(), before)

    def test_sequence_or_version_rollback_refused(self):
        self.publish(self.stage(5, "2.0.0"))
        for sequence, version in ((4, "3.0.0"), (6, "1.0.0")):
            with self.subTest(sequence=sequence, version=version):
                with self.assertRaisesRegex(publisher.ReleaseError, "rollback refused"):
                    self.publish(self.stage(sequence, version))

    def test_changed_feed_cannot_reuse_sequence(self):
        self.publish(self.stage(1))
        source = self.stage(1, name="changed", mutate_feed=lambda value: value.update(releasedAt="2026-11-08T00:00:00Z"))
        with self.assertRaisesRegex(publisher.ReleaseError, "Sequence reuse"):
            self.publish(source)

    def test_feed_write_failure_rolls_back_all_metadata(self):
        self.publish(self.stage())
        before = self.metadata()
        next_release = self.stage(2, "2.0.0")
        original = publisher.atomic_write
        failed = False
        def fail_once(path, data, mode=0o644):
            nonlocal failed
            if Path(path) == self.downloads / "clients/android/stable.json" and not failed:
                failed = True
                raise OSError("Injected metadata write failure")
            return original(path, data, mode)
        with patch.object(publisher, "atomic_write", fail_once):
            with self.assertRaisesRegex(OSError, "Injected"):
                self.publish(next_release)
        self.assertTrue(failed)
        self.assertEqual(self.metadata(), before)
        self.assertTrue((self.downloads / "clients/windows/2.0.0/client.zip").is_file())
        self.assertFalse((self.state / "pending.json").exists())

    def test_failed_first_publish_restores_empty_legacy_metadata(self):
        clients = self.downloads / "clients"
        clients.mkdir(parents=True)
        (clients / "catalog.json").write_bytes(b"")
        (clients / "release-proof.json").write_bytes(b"")
        source = self.stage()
        original = publisher.atomic_write
        failed = False
        def fail_once(path, data, mode=0o644):
            nonlocal failed
            if Path(path) == clients / "android/stable.json" and not failed:
                failed = True
                raise OSError("Injected first publication failure")
            return original(path, data, mode)
        with patch.object(publisher, "atomic_write", fail_once):
            with self.assertRaisesRegex(OSError, "Injected"):
                self.publish(source)
        self.assertEqual((clients / "catalog.json").read_bytes(), b"")
        self.assertEqual((clients / "release-proof.json").read_bytes(), b"")
        self.assertFalse((clients / "windows/stable.json").exists())
        self.assertFalse((clients / "android/stable.json").exists())
        self.assertFalse((clients / "release-manifest.json").exists())
        self.assertFalse((self.state / "pending.json").exists())

    def interrupt_publication(self, source, feed_path, windows_only=False):
        code = """
import importlib.util, os, pathlib, sys
spec = importlib.util.spec_from_file_location('publisher', sys.argv[1])
p = importlib.util.module_from_spec(spec); spec.loader.exec_module(p)
original = p.atomic_write
feed_path = pathlib.Path(sys.argv[3]) / 'clients' / sys.argv[6]
def crash(path, data, mode=0o644):
    original(path, data, mode)
    if path == feed_path:
        os._exit(73)
p.atomic_write = crash
p.publish(pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), pathlib.Path(sys.argv[4]), sys.argv[5],
          windows_only=sys.argv[7] == 'True')
"""
        result = subprocess.run([sys.executable, "-B", "-c", code, str(publisher.__file__), str(source), str(self.downloads),
                                 str(self.key_path), OPENSSL, feed_path, str(windows_only)], capture_output=True)
        self.assertEqual(result.returncode, 73, result.stderr.decode(errors="replace"))

    def test_process_interruption_leaves_recoverable_journal(self):
        self.publish(self.stage())
        before = self.metadata()
        source = self.stage(2, "2.0.0")
        self.interrupt_publication(source, "windows/stable.json")
        self.assertTrue((self.state / "pending.json").exists())
        self.assertNotEqual(self.metadata(), before)
        with self.assertRaisesRegex(publisher.ReleaseError, "Interrupted publication"):
            self.publish(source, dry_run=True)
        self.assertTrue(self.publish(None, recover_only=True)["recovered"])
        self.assertEqual(self.metadata(), before)
        self.assertTrue(self.publish(source)["published"])

    def test_windows_only_recovers_interrupted_metadata_publication(self):
        self.publish(self.stage())
        legacy = self.metadata()
        first = self.stage(2, "2.0.0", windows_only=True)
        self.publish(first, windows_only=True)
        second = self.stage(3, "3.0.0", windows_only=True)
        self.interrupt_publication(second, "windows-current/stable.json", windows_only=True)
        clients = self.downloads / "clients"
        for path in WINDOWS_METADATA[:-1]:
            self.assertEqual((clients / path).read_bytes(), (second / path).read_bytes())
        self.assertEqual((clients / "windows-current/catalog.json").read_bytes(),
                         (first / "windows-current/catalog.json").read_bytes())
        with self.assertRaisesRegex(publisher.ReleaseError, "--recover-only --windows-only"):
            self.publish(second, dry_run=True, windows_only=True)
        self.assertFalse(self.publish(None, recover_only=True)["recovered"])
        self.assertTrue(self.publish(None, recover_only=True, windows_only=True)["recovered"])
        for path in WINDOWS_METADATA:
            self.assertEqual((clients / path).read_bytes(), (first / path).read_bytes())
        self.assertEqual(self.metadata(), legacy)
        self.assertTrue(self.publish(second, windows_only=True)["published"])

    def test_source_change_during_copy_never_switches_feeds(self):
        source = self.stage()
        original = publisher.copy_immutable
        def changed(incoming, target, metadata):
            incoming.write_bytes(b"replaced after validation")
            return original(incoming, target, metadata)
        with patch.object(publisher, "copy_immutable", changed):
            with self.assertRaisesRegex(publisher.ReleaseError, "changed|grew"):
                self.publish(source)
        self.assertFalse((self.downloads / "clients/windows/stable.json").exists())

    def test_publication_lock_refuses_competing_publisher(self):
        source = self.stage()
        with publisher.publication_lock(self.state):
            with self.assertRaisesRegex(publisher.ReleaseError, "holds the lock"):
                self.publish(source)
        self.assertFalse(self.downloads.exists())

    def test_source_inside_download_root_refused(self):
        source = self.stage()
        self.downloads.mkdir()
        nested = self.downloads / "staging"
        shutil.copytree(source, nested)
        with self.assertRaisesRegex(publisher.ReleaseError, "must not overlap"):
            self.publish(nested)

    def test_source_in_publisher_state_refused(self):
        source = self.stage()
        shutil.copytree(source, self.state)
        with self.assertRaisesRegex(publisher.ReleaseError, "publisher state must not overlap"):
            self.publish(self.state)
        self.assertFalse(self.downloads.exists())

    def test_symlink_or_junction_destination_refused(self):
        source = self.stage()
        self.downloads.mkdir()
        outside = self.root / "outside"
        outside.mkdir()
        link = self.downloads / "clients"
        if os.name == "nt":
            result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(outside)], capture_output=True)
            if result.returncode:
                self.skipTest("Cannot create a junction in this environment")
        else:
            link.symlink_to(outside, target_is_directory=True)
        self.addCleanup(lambda: link.rmdir() if os.name == "nt" and link.exists() else link.unlink(missing_ok=True))
        with self.assertRaisesRegex(publisher.ReleaseError, "Symlink/reparse"):
            self.publish(source)
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
