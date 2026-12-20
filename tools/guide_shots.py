# Retakes the user guide screenshots (public/guide/<lang>/*.jpg) from the demo project.
# Run `npx vite --port 5179` first, then: python tools/guide_shots.py <repo root> [only1,only2].
# Needs Playwright + Edge.
"""Takes the user guide screenshots from the dev server's demo project.

Only made-up demo content is shown (colour clips, sample text, fake media names under
C:/Demo): no personal files, paths, names or accounts end up in the pictures.
"""
import os, re, sys
from playwright.sync_api import sync_playwright

root = sys.argv[1]
only = set(sys.argv[2].split(',')) if len(sys.argv) > 2 else None
BASE = 'http://localhost:5179/'
W, H = 1600, 900


def label(lang, key):
    s = open(f'{root}/src/i18n/{lang}.ts', encoding='utf-8').read()
    return re.search(r'^  "' + re.escape(key) + r'": "([^"]*)"', s, re.M).group(1)


def want(name):
    return only is None or name in only


def save(target, path, clip=None):
    kw = dict(path=path, type='jpeg', quality=86)
    if clip:
        target.screenshot(clip=clip, **kw)
    else:
        target.screenshot(**kw)


def around(pg, box, pad_x=260, pad_top=70, pad_bottom=90, width=None):
    """A clip rectangle around `box` that stays inside the viewport."""
    x = max(0, box['x'] - pad_x)
    y = max(0, box['y'] - pad_top)
    w = min(W - x, width or box['width'] + 2 * pad_x)
    h = min(H - y, box['y'] - y + box['height'] + pad_bottom)
    return {'x': x, 'y': y, 'width': w, 'height': h}


with sync_playwright() as p:
    b = p.chromium.launch(channel='msedge')
    for lang in ['tr', 'en', 'ku']:
        out = f'{root}/public/guide/{lang}'
        os.makedirs(out, exist_ok=True)
        ctx = b.new_context(viewport={'width': W, 'height': H})
        ctx.add_init_script(f"localStorage.setItem('kurgu.locale','{lang}');localStorage.setItem('kurgu.theme','studio');")
        pg = ctx.new_page()
        # Inspector sections taller than the panel: a tall window shows them whole.
        tall = b.new_context(viewport={'width': W, 'height': 2200})
        tall.add_init_script(f"localStorage.setItem('kurgu.locale','{lang}');localStorage.setItem('kurgu.theme','studio');")
        pt = tall.new_page()
        L = lambda key: label(lang, key)

        def go(q):
            pg.goto(BASE + '?demo' + q)
            pg.wait_for_timeout(1400)
            pg.mouse.move(5, 895)

        def section(key, name, q=''):
            """One Inspector section, opened, on its own."""
            if not want(name):
                return
            pt.goto(BASE + '?demo' + q)
            pt.wait_for_timeout(1400)
            pt.mouse.move(5, 5)
            t = L(key)
            sec = pt.locator('.inspector section.section').filter(
                has=pt.locator('.section-toggle', has_text=re.compile('^\\W?' + re.escape(t) + '$')))
            sec.first.scroll_into_view_if_needed()
            pt.wait_for_timeout(300)
            save(sec.first, f'{out}/{name}.jpg')

        if want('overview'):
            go('')
            save(pg, f'{out}/overview.jpg')
        if want('timeline'):
            go('')
            save(pg.locator('.timeline').first, f'{out}/timeline.jpg')
        if want('preview'):
            go('')
            save(pg.locator('.preview').first, f'{out}/preview.jpg')
        if want('inspector'):
            go('&video')
            save(pg.locator('.inspector').first, f'{out}/inspector.jpg')

        for tab, name, q in [('media', 'media', '&video'), ('templates', 'templates', ''), ('text', 'text', ''),
                             ('transitions', 'transitions', ''), ('effects', 'effects', ''), ('looks', 'looks', '&video'),
                             ('elements', 'stickers', ''), ('subtitles', 'subtitles', ''), ('colors', 'colors', '')]:
            if want(name):
                go(q + '&tab=' + tab)
                save(pg.locator('.left-panel').first, f'{out}/{name}.jpg')

        # Inspector sections (a made-up video clip is selected with &video).
        section('fit.title', 'fit', '&video')
        section('inspector.layout', 'layout', '&video')
        section('inspector.mask', 'mask', '&mask')
        section('inspector.filters', 'adjust', '&video')
        section('ctool.title', 'colortools', '&video')
        section('inspector.anim', 'anim', '&video')
        section('kf.title', 'keyframes', '&video')
        section('ramp.title', 'speed', '&video&ramp')
        section('zoom.title', 'zoom', '&video&ramp')
        section('inspector.audio', 'clipaudio', '&video')
        section('textAnim.title', 'textanim', '')
        section('text.content', 'textstyle', '')

        if want('audio'):
            go('&audio')
            save(pg.locator('.audio-editor').first, f'{out}/audio.jpg')

        for dlg, name in [('export', 'export'), ('shortcuts', 'shortcuts'), ('about', 'about'), ('prefs', 'prefs'),
                          ('projectSettings', 'project')]:
            if want(name):
                go('&dialog=' + dlg)
                save(pg.locator('.modal').first, f'{out}/{name}.jpg')

        # Right-click menu of a clip.
        if want('context'):
            go('&video')
            clip = pg.locator('.clip').filter(has_text='B-roll').first
            clip.click(button='right')
            pg.wait_for_timeout(500)
            m = pg.locator('.context-menu').first.bounding_box()
            save(pg, f'{out}/context.jpg', around(pg, m, pad_x=200, pad_top=40, pad_bottom=40))

        # Cover menu on the timeline toolbar.
        if want('cover'):
            go('')
            pg.locator('.timeline button').filter(has_text=L('btn.cover')).first.click()
            pg.wait_for_timeout(500)
            m = pg.locator('.context-menu').first.bounding_box()
            save(pg, f'{out}/cover.jpg', around(pg, m, pad_x=220, pad_top=70, pad_bottom=40))

        # Smart tools menu, with the timeline toolbar around it.
        if want('smart'):
            go('')
            pg.locator(f'button[title="{L("smart.title")}"]').first.click()
            pg.wait_for_timeout(500)
            m = pg.locator('.context-menu').first.bounding_box()
            save(pg, f'{out}/smart.jpg', around(pg, m, pad_x=260, pad_top=70, pad_bottom=90, width=m['width'] + 520))

        # Theme menu with the top bar.
        if want('themes'):
            go('')
            pg.locator(f'button[title="{L("theme.label")}"]').first.click()
            pg.wait_for_timeout(500)
            m = pg.locator('.theme-pop').first.bounding_box()
            x = max(0, m['x'] - 120)
            save(pg, f'{out}/themes.jpg', {'x': x, 'y': 0, 'width': min(W - x, 760), 'height': m['y'] + m['height'] + 20})
        ctx.close()
        tall.close()
        print(lang, len(os.listdir(out)), 'files')
    b.close()
