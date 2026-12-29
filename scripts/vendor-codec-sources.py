#!/usr/bin/env python3
"""Package verified corresponding sources alongside local codec artifacts."""
from pathlib import Path, PurePosixPath
import argparse
import hashlib
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parent.parent
RELEASE_SHA256 = 'ec718371836fdfe00b455c8a34c826cfbcf9b72e35cc75b0bc5c739900ad3f01'


def package(archive):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != RELEASE_SHA256:
        raise ValueError('libav release archive hash mismatch')
    output = ROOT / 'artifacts/screen-codecs/libav-6.10.9'
    manifest_path = output / 'manifest.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest.get('package') != '@libav.js/variant-vp8-opus' or manifest.get('version') != '6.10.9':
        raise ValueError('Unexpected libav build, run prepare-libav-codecs.mjs first')
    sources = output / 'sources'
    sources.mkdir(parents=True, exist_ok=True)
    packaged = []
    with zipfile.ZipFile(archive) as release:
        prefix = 'libav.js-6.10.9.0/sources/'
        for member in release.infolist():
            if not member.filename.startswith(prefix) or member.is_dir():
                continue
            relative = PurePosixPath(member.filename[len(prefix):])
            if relative.is_absolute() or '..' in relative.parts:
                raise ValueError('Unsafe release source path')
            target = sources.joinpath(*relative.parts).resolve()
            if not target.is_relative_to(sources.resolve()):
                raise ValueError('Source path escaped package directory')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(release.read(member))
            packaged.append(target)
    if not packaged:
        raise ValueError('Missing libav source files')
    patch = sources / 'project-binding-patch.mjs'
    shutil.copyfile(ROOT / 'scripts/prepare-libav-codecs.mjs', patch)
    packaged.append(patch)
    manifest['sources'] = {file.relative_to(output).as_posix(): {
        'bytes': file.stat().st_size, 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()
    } for file in sorted(packaged)}
    manifest['releaseReady'] = True
    manifest['releaseSourcesArchiveSha256'] = RELEASE_SHA256
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    print('Packaged libav corresponding sources', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', required=True, type=Path)
    package(parser.parse_args().archive.resolve())
