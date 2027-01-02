"""Publish this project using the current Git credential helper; never print credentials."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

REPO = 'sunim87/decky-poe-launcher'
OWNER = REPO.partition('/')[0]
API = 'https://api.github.com'
# The only places that may ever receive the credential.
TARGETS = (API + '/user', API + '/user/repos', API + '/repos/' + REPO,
           'https://uploads.github.com/repos/' + REPO)
COMMANDS = ('create', 'release', 'replace-assets', 'verify', 'notes')
root = Path(__file__).resolve().parents[1]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib repeats the Authorization header on whichever host a redirect names."""
    def redirect_request(self, *args):
        return None


def target(path):
    url = path if path.startswith('https://') else API + path
    base = url.partition('?')[0]
    allowed = base in TARGETS or any(base.startswith(place + '/') for place in TARGETS[2:])
    if not allowed or '%' in base or '\\' in base or any(part in ('.', '..') for part in base.split('/')):
        raise ValueError('Refusing to send the GitHub credential to another address')
    return url


def credential():
    result = subprocess.run(['git', 'credential', 'fill'], input='protocol=https\nhost=github.com\n\n', text=True,
                            capture_output=True, env={**os.environ, 'GCM_INTERACTIVE':'never'})
    fields = dict(line.split('=',1) for line in result.stdout.splitlines() if '=' in line)
    if result.returncode or not fields.get('username') or not fields.get('password'):
        # Never include the helper's output. It can contain the password.
        raise RuntimeError('No GitHub credential is available. Sign in with Git first.')
    return 'Basic ' + base64.b64encode((fields['username'] + ':' + fields['password']).encode()).decode()


def sender(auth, opener=None):
    opener = opener or urllib.request.build_opener(NoRedirect)

    def request(path, data=None, method=None, binary=False):
        url = target(path)
        body = data if binary else json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(url, data=body, method=method,
              headers={'User-Agent':'Decky-POE-Publisher', 'Accept':'application/vnd.github+json',
                       'Content-Type':'application/octet-stream' if binary else 'application/json'})
        req.add_unredirected_header('Authorization', auth)
        with opener.open(req, timeout=600) as response:
            content = response.read()
            return json.loads(content) if content else {}
    return request


def publish(command, request, version):
    tag = 'v' + version
    if request('/user')['login'] != OWNER:
        raise RuntimeError('Unexpected GitHub account')
    if command == 'create':
        try: repo = request('/repos/' + REPO)
        except urllib.error.HTTPError as error:
            if error.code != 404: raise
            repo = request('/user/repos', {'name':'decky-poe-launcher','description':'Steam Deck용 POE 런처 설치·제거와 Steam 라이브러리 이미지 자동 등록 Decky 플러그인', 'private':False,'has_issues':True,'auto_init':False})
        print(json.dumps({'url':repo['html_url'],'size':repo['size'],'default_branch':repo['default_branch']}))
    elif command in ['release', 'replace-assets']:
        sha = subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip()
        body = (root / 'RELEASE_NOTES.md').read_text(encoding='utf8')
        try: release = request('/repos/' + REPO + '/releases/tags/' + tag)
        except urllib.error.HTTPError as error:
            if error.code != 404: raise
            release = request('/repos/' + REPO + '/releases',{'tag_name':tag,'target_commitish':sha,'name':'Decky POE Launcher '+tag,'body':body,'draft':True,'prerelease':False})
        for asset, name in [(root.parent / f'Decky-POE-Launcher-{tag}.zip', f'Decky-POE-Launcher-{tag}.zip'),
                            (root / 'bin/launcher.zip', f'POE-Launcher-runtime-{tag}.zip'),
                            (root / 'bin/launcher-update.json', 'launcher-update.json')]:
            content = asset.read_bytes()
            existing = next((a for a in release['assets'] if a['name'] == name), None)
            if existing:
                if existing.get('digest') == 'sha256:' + hashlib.sha256(content).hexdigest(): continue
                if command != 'replace-assets': raise RuntimeError('Different release asset already exists: '+name)
            upload_name = name + '.replacement' if existing else name
            url = release['upload_url'].split('{')[0] + '?name=' + urllib.parse.quote(upload_name)
            staged = next((a for a in release['assets'] if a['name'] == upload_name), None) if existing else None
            result = staged or request(url, content, method='POST', binary=True)
            if result['size'] != len(content) or result.get('digest') != 'sha256:' + hashlib.sha256(content).hexdigest():
                raise RuntimeError('Uploaded asset does not match the local file: ' + name)
            if existing:
                request('/repos/'+REPO+'/releases/assets/'+str(existing['id']), method='DELETE')
                request('/repos/'+REPO+'/releases/assets/'+str(result['id']), {'name':name}, method='PATCH')
            print('Uploaded',name,result['size'],flush=True)
        if command == 'replace-assets':
            request('/repos/'+REPO+'/git/refs/tags/'+tag, {'sha':sha,'force':True}, method='PATCH')
            release = request('/repos/'+REPO+'/releases/'+str(release['id']), {'body':body,'make_latest':'true'}, method='PATCH')
        if release['draft']: release = request('/repos/'+REPO+'/releases/'+str(release['id']),{'draft':False},method='PATCH')
        print(release['html_url'])
    elif command == 'verify':
        release = request('/repos/' + REPO + '/releases/tags/' + tag)
        print(json.dumps({'release':release['html_url'],'assets':[{'name':a['name'],'bytes':a['size'],'state':a['state'],'digest':a.get('digest')} for a in release['assets']]}))
    elif command == 'notes':
        release = request('/repos/' + REPO + '/releases/tags/' + tag)
        result = request('/repos/' + REPO + '/releases/' + str(release['id']), {'body':(root / 'RELEASE_NOTES.md').read_text(encoding='utf8')}, method='PATCH')
        print(result['html_url'])


def main(args):
    if len(args) != 1 or args[0] not in COMMANDS:
        raise SystemExit('Usage: python scripts/publish.py ' + ' | '.join(COMMANDS))
    version = json.loads((root / 'package.json').read_text(encoding='utf8'))['version']
    if '-beta.' in version:
        raise SystemExit('Price check beta cannot be published with the stable launcher release script.')
    publish(args[0], sender(credential()), version)


if __name__ == '__main__':
    main(sys.argv[1:])
