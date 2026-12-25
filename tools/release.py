# Publishes the built installers as a GitHub release that the app's updater reads.
#
# 1. Raise "version" in src-tauri/tauri.conf.json, package.json and src-tauri/Cargo.toml.
# 2. Build with the updater key (kept outside the repo, never commit it):
#      TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.cybergah/updater.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" npm run app:build
# 3. Put the Linux and macOS packages (from the build-desktop workflow artifacts or a
#    WSL build) in src-tauri/target/release-extra/: *.AppImage, *.deb, *.dmg, *.app.tar.gz.
#    They are signed here with the real key (CI signs with a throwaway one).
# 4. python tools/release.py <repo root> "<short notes>" [release-page.md]
#
# Uploads the installer, its signature, latest.json and SHA256SUMS.txt to
# github.com/SiberNietzche/cybergah-editor-releases (needs `gh` logged in). Installed
# apps fetch .../releases/latest/download/latest.json, verify the signature with the
# public key in tauri.conf.json and offer the update.
"""Writes latest.json for the built installer and publishes it as a GitHub release."""
import datetime, glob, hashlib, json, os, shutil, subprocess, sys, tempfile

REPO = 'SiberNietzche/cybergah-editor-releases'

args = [a for a in sys.argv[1:] if a != '--dry-run']  # --dry-run: build everything, upload nothing
root = args[0]
notes = args[1] if len(args) > 1 else ''
# Optional: a Markdown file for the release page (latest.json keeps the short notes above).
body_file = args[2] if len(args) > 2 else None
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
names = [name, name + '.sig']

# Linux and macOS packages. Updater artifacts: the AppImage, the .deb (a deb install looks
# for linux-x86_64-deb first and cannot install an AppImage) and the universal .app.tar.gz
# (both Mac architectures); the .dmg is for first installs.
extra = f'{root}/src-tauri/target/release-extra'
KINDS = [('.AppImage', f'CYBERGAH-EDITOR_{version}_amd64.AppImage', ['linux-x86_64']),
         ('.deb', f'CYBERGAH-EDITOR_{version}_amd64.deb', ['linux-x86_64-deb']),
         ('.app.tar.gz', f'CYBERGAH-EDITOR_{version}_universal.app.tar.gz', ['darwin-aarch64', 'darwin-x86_64']),
         ('.dmg', f'CYBERGAH-EDITOR_{version}_universal.dmg', [])]
key = os.path.expanduser('~/.cybergah/updater.key')
for suffix, plain, platforms in KINDS:
    found = [f for f in glob.glob(f'{extra}/*{suffix}') if not f.endswith('.sig')]
    if not found:
        print('no', suffix, 'in', extra, '- skipped')
        continue
    if len(found) > 1:
        sys.exit(f'more than one {suffix} in {extra}: {found}')
    dst = os.path.join(tmp, plain)
    shutil.copyfile(found[0], dst)
    names.append(plain)
    if platforms:
        if os.path.exists(dst + '.sig'):
            os.remove(dst + '.sig')
        subprocess.run(['npx', 'tauri', 'signer', 'sign', '-f', key, '-p', '', dst], check=True, cwd=root, shell=os.name == 'nt')
        sig = open(dst + '.sig', encoding='utf-8').read().strip()
        names.append(plain + '.sig')
        for pf in platforms:
            latest['platforms'][pf] = {'signature': sig, 'url': f'https://github.com/{REPO}/releases/download/v{version}/{plain}'}
with open(os.path.join(tmp, 'latest.json'), 'w', encoding='utf-8') as f:
    json.dump(latest, f, ensure_ascii=False, indent=2)

with open(os.path.join(tmp, 'latest.json'), 'w', encoding='utf-8') as f:
    json.dump(latest, f, ensure_ascii=False, indent=2)

# SHA256SUMS.txt lets people check a download by hand (certutil -hashfile <file> SHA256,
# sha256sum, shasum -a 256).
with open(os.path.join(tmp, 'SHA256SUMS.txt'), 'w', encoding='utf-8', newline='\n') as f:
    for n in names:
        if not n.endswith('.sig'):
            f.write(f"{hashlib.sha256(open(os.path.join(tmp, n), 'rb').read()).hexdigest()}  {n}\n")
files = [os.path.join(tmp, n) for n in names + ['latest.json', 'SHA256SUMS.txt']]
if '--dry-run' in sys.argv:
    print(json.dumps(latest, indent=2)[:3000]); print(open(os.path.join(tmp, 'SHA256SUMS.txt')).read()); print(tmp)
    sys.exit(0)
subprocess.run(['gh', 'release', 'create', f'v{version}', '--repo', REPO, '--title', f'CYBERGAH EDİTÖR {version}',
                *(['--notes-file', body_file] if body_file else ['--notes', notes or f'CYBERGAH EDİTÖR {version}']), '--latest', *files], check=True)
shutil.rmtree(tmp, ignore_errors=True)
print('published', url)
