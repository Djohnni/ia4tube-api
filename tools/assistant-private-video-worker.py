"""Process private chat videos with the installed iA4tube laboratory renderer."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid


BASE_URL = 'https://ia4tube-api.onrender.com/bot/empresa/assistente/downloads/videos'
UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
DIGEST = re.compile(r'[0-9a-f]{64}')
ASSET = re.compile(r'(?:foto-[1-4]|logo)\.png')
MAX_ASSET_BYTES = 32 * 1024 * 1024
POLL_ERRORS = {'pending_check', 'preflight_unconfirmed', 'read_unconfirmed', 'submission_unconfirmed'}


def write_json(path, value):
    temporary = path.with_name(f'.{uuid.uuid4().hex}.tmp')
    try:
        with temporary.open('x', encoding='utf-8') as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


class BridgeError(Exception):
    def __init__(self, status):
        super().__init__(f'bridge_http_{status}')
        self.status = status


class Bridge:
    def __init__(self, session, token):
        self.session = session
        self.token = token

    def fetch(self, method, suffix, claim=None, **kwargs):
        headers = {'Authorization': 'Bearer ' + self.token()}
        if claim:
            headers['X-IA4tube-Claim'] = claim
        response = self.session.request(method, BASE_URL + suffix, headers=headers, timeout=(15, 150),
                                        allow_redirects=False, **kwargs)
        if response.status_code != 200:
            response.close()
            raise BridgeError(response.status_code)
        return response

    def json(self, method, suffix, claim=None, **kwargs):
        with self.fetch(method, suffix, claim, **kwargs) as response:
            value = response.json()
        if not isinstance(value, dict) or value.get('ok') is not True:
            raise BridgeError(503)
        return value

    def input(self, request_id, claim, asset, directory):
        name, expected = asset['name'], asset['sha256']
        if not ASSET.fullmatch(name) or not DIGEST.fullmatch(expected):
            raise ValueError('invalid_asset_identity')
        target = directory / name
        if target.exists():
            if target.is_file() and not target.is_symlink() and digest(target) == expected:
                return target
            raise ValueError('cached_asset_changed')
        temporary = directory / f'.{uuid.uuid4().hex}.png'
        try:
            with self.fetch('GET', f'/{request_id}/input/{name}', claim, stream=True) as response:
                if response.headers.get('X-IA4tube-Sha256') != expected:
                    raise ValueError('asset_receipt_mismatch')
                with temporary.open('xb') as stream:
                    for chunk in response.iter_content(64 * 1024):
                        if stream.tell() + len(chunk) > MAX_ASSET_BYTES:
                            raise ValueError('asset_too_large')
                        stream.write(chunk)
            if digest(temporary) != expected:
                raise ValueError('asset_digest_mismatch')
            os.replace(temporary, target)
            return target
        finally:
            temporary.unlink(missing_ok=True)

    def complete(self, request_id, claim, output):
        with output.open('rb') as stream:
            result = self.json('POST', f'/{request_id}/complete', claim,
                               data={'sha256': digest(output)},
                               files={'video': ('iA4tube.mp4', stream, 'video/mp4')})
        if result.get('requestId') != request_id or result.get('status') != 'ready':
            raise BridgeError(503)


def prepare_download(source, target):
    from edit_calendar_media import CalendarMediaError, faststart
    from site_ambient_production import probe_delivery
    from site_showcase_audio import preserve_audio

    try:
        faststart(source)
    except CalendarMediaError:
        temporary = target.with_name(f'.{uuid.uuid4().hex}.mp4')
        try:
            subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-n',
                            '-protocol_whitelist', 'file,pipe', '-i', str(source), '-map', '0:v:0',
                            '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', str(temporary)],
                           capture_output=True, check=True, timeout=60,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            faststart(temporary)
            probe_delivery(temporary, 10)
            os.replace(temporary, target)
        except subprocess.SubprocessError as error:
            raise RuntimeError('private_video_remux_failed') from error
        finally:
            temporary.unlink(missing_ok=True)
    else:
        preserve_audio(source, target)


def generate(job, inputs, directory):
    import marca_grande_production as records
    from my_images_mode import VIDEO_STYLE
    from my_images_production import CAMERA_MOTION_REVISION, SCENE_TEXT_REVISION
    from site_ambient_production import probe_delivery
    from site_ready_posts_image import VIDEO_DIMENSIONS, edit_asset
    from site_ready_posts_video import generate_video
    from site_showcase_audio import MODE

    frame = directory / 'arte.png'
    prompt = job['prompt'].replace('Entregue um PNG opaco 1024x1536', 'Entregue um PNG opaco 720x1280', 1)
    edit_asset(inputs, frame, records.api_key(), prompt, dimensions=VIDEO_DIMENSIONS,
               step='assistant-private-video-v1')
    animation, output = directory / 'animacao.mp4', directory / 'pronto.mp4'
    generate_video(frame, animation, lambda **_update: None, settings={
        'creativeTemplate': VIDEO_STYLE, 'sceneTextRevision': SCENE_TEXT_REVISION,
        'cameraMotionRevision': CAMERA_MOTION_REVISION, 'audioMode': MODE,
        'maxWaitSeconds': 90,
    })
    if not output.exists():
        prepare_download(animation, output)
    probe_delivery(output, 10)
    return output


def pending_directory(root, bridge):
    for directory in sorted(root.iterdir()):
        if directory.is_dir() and not directory.is_symlink() and UUID.fullmatch(directory.name) and \
                (directory / 'claim.json').is_file() and not (directory / 'done.json').exists():
            return directory
    next_job = bridge.json('GET', '/next').get('next')
    if next_job is None:
        return None
    request_id = next_job.get('requestId', '')
    if not UUID.fullmatch(request_id):
        raise ValueError('invalid_job_identity')
    directory = root / request_id
    directory.mkdir(exist_ok=True)
    if directory.is_symlink() or (directory / 'done.json').exists():
        raise ValueError('invalid_job_directory')
    if not (directory / 'claim.json').exists():
        write_json(directory / 'claim.json', {'claimId': str(uuid.uuid4())})
    return directory


def deliver(bridge, request_id, claim, directory, output):
    try:
        bridge.complete(request_id, claim, output)
        state = 'ready'
    except BridgeError as error:
        if error.status not in {400, 409, 413, 422}:
            raise
        receipt = bridge.json('POST', f'/{request_id}/attention', claim)
        state = 'ready' if receipt.get('status') == 'ready' else 'attention'
    write_json(directory / 'done.json', {'state': state})
    return True


def process(root, bridge, producer_lock, renderer=generate):
    from contextlib import ExitStack
    from site_ready_posts_video import VideoError

    directory = pending_directory(root, bridge)
    if directory is None:
        return False
    request_id, claim = directory.name, read_json(directory / 'claim.json')['claimId']
    if not UUID.fullmatch(claim):
        raise ValueError('invalid_claim_identity')
    try:
        job = bridge.json('POST', f'/{request_id}/claim', json={'claimId': claim})['job']
    except BridgeError as error:
        if error.status != 409:
            raise
        write_json(directory / 'done.json', {'state': 'owned_by_another_worker'})
        return True
    if job.get('requestId') != request_id or job.get('claimId') != claim:
        raise ValueError('claim_receipt_mismatch')
    output = directory / 'pronto.mp4'
    generated = directory / 'generated.json'
    if generated.exists():
        if not output.is_file() or output.is_symlink() or read_json(generated) != {'sha256': digest(output)}:
            raise ValueError('recorded_video_changed')
        return deliver(bridge, request_id, claim, directory, output)
    try:
        inputs = [bridge.input(request_id, claim, asset, directory) for asset in [*job['photos'], job['logo']]]
        with ExitStack() as stack:
            try:
                stack.enter_context(producer_lock())
            except OSError:
                return False
            if renderer(job, inputs, directory) != output:
                raise ValueError('unexpected_output')
            write_json(generated, {'sha256': digest(output)})
    except BridgeError:
        raise
    except VideoError as error:
        if error.code in POLL_ERRORS:
            return False  # The provider journal will only consult that same attempt.
        bridge.json('POST', f'/{request_id}/attention', claim)
        write_json(directory / 'done.json', {'state': 'attention'})
        return True
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
        bridge.json('POST', f'/{request_id}/attention', claim)
        write_json(directory / 'done.json', {'state': 'attention'})
        return True
    return deliver(bridge, request_id, claim, directory, output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--lab', type=Path, required=True)
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    lab = args.lab.resolve(strict=True)
    sys.path.insert(0, str(lab))
    import requests
    import marca_grande as inbox
    from edit_calendar_return import _token
    from marca_grande_production import worker_lock

    config = inbox._config(lab)
    root = lab / 'assistant-private-videos'
    root.mkdir(exist_ok=True)
    with worker_lock(root / 'worker.lock'), requests.Session() as session:
        bridge = Bridge(session, _token)
        while True:
            try:
                processed = process(root, bridge, lambda: worker_lock(config['productionDirectory'] / 'sextou-worker.lock'))
            except (BridgeError, ValueError, OSError, requests.RequestException) as error:
                print(f'Consulta de vídeo privado pendente ({type(error).__name__}).', flush=True)
                processed = False
            if args.once:
                return
            time.sleep(3 if processed else 20)


if __name__ == '__main__':
    main()
