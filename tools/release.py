# Publishes the built Windows installer as a GitHub release that the app's updater reads.
#
# 1. Raise "version" in src-tauri/tauri.conf.json, package.json and src-tauri/Cargo.toml.
# 2. Build with the updater key (kept outside the repo, never commit it):
#      TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.cybergah/updater.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" npm run app:build
# 3. python tools/release.py <repo root> "<short notes>" [release-page.md]
#
# Uploads the installer, its signature, latest.json and SHA256SUMS.txt to
# github.com/SiberNietzche/cybergah-editor-releases (needs `gh` logged in). Installed
# apps fetch .../releases/latest/download/latest.json, verify the signature with the
# public key in tauri.conf.json and offer the update.
"""Writes latest.json for the built installer and publishes it as a GitHub release."""
import datetime, glob, hashlib, json, os, shutil, subprocess, sys, tempfile

REPO = 'SiberNietzche/cybergah-editor-releases'

root = sys.argv[1]
notes = sys.argv[2] if len(sys.argv) > 2 else ''
# Optional: a Markdown file for the release page (latest.json keeps the short notes above).
body_file = sys.argv[3] if len(sys.argv) > 3 else None
conf = json.load(open(f'{root}/src-tauri/tauri.conf.json', encoding='utf-8'))
version = conf['version']
bundle = f'{root}/src-tauri/target/release/bundle/nsis'
setup = [p for p in glob.glob(f'{bundle}/*_{version}_x64-setup.exe')]
if len(setup) != 1:
    sys.exit(f'expected one installer for {version} in {bundle}, found {setup}')
setup = setup[0]
sig_path = setup + '.sig'
if not os.path.isfile(sig_path):
    sys.exit('no .sig next to the installer: build with TAURI_SIGNING_PRIVATE_KEY set')

# GitHub rewrites spaces and non-ASCII letters in asset names: upload under a plain name
# (the signature covers the bytes, not the name).
name = f'CYBERGAH-EDITOR_{version}_x64-setup.exe'
url = f'https://github.com/{REPO}/releases/download/v{version}/{name}'
latest = {
    'version': version,
    'notes': notes,
    'pub_date': datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z'),
    'platforms': {'windows-x86_64': {'signature': open(sig_path, encoding='utf-8').read().strip(), 'url': url}},
}
tmp = tempfile.mkdtemp(prefix='cybergah-release-')
shutil.copyfile(setup, os.path.join(tmp, name))
shutil.copyfile(sig_path, os.path.join(tmp, name + '.sig'))
with open(os.path.join(tmp, 'latest.json'), 'w', encoding='utf-8') as f:
    json.dump(latest, f, ensure_ascii=False, indent=2)

# SHA256SUMS.txt lets people check a download by hand (certutil -hashfile <file> SHA256).
digest = hashlib.sha256(open(os.path.join(tmp, name), 'rb').read()).hexdigest()
with open(os.path.join(tmp, 'SHA256SUMS.txt'), 'w', encoding='utf-8', newline='\n') as f:
    f.write(f'{digest}  {name}\n')
files = [os.path.join(tmp, n) for n in (name, name + '.sig', 'latest.json', 'SHA256SUMS.txt')]
subprocess.run(['gh', 'release', 'create', f'v{version}', '--repo', REPO, '--title', f'CYBERGAH EDİTÖR {version}',
                *(['--notes-file', body_file] if body_file else ['--notes', notes or f'CYBERGAH EDİTÖR {version}']), '--latest', *files], check=True)
shutil.rmtree(tmp, ignore_errors=True)
print('published', url)
