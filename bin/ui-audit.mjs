#!/usr/bin/env node
/*
 * UI quality gate for a data-dense web front end.
 *
 * It drives the running app headless as a real signed-in seat, walks every
 * screen that seat can reach from the navigation, and measures what a human
 * would otherwise have to notice by hand: broken pages, horizontal scroll on a
 * phone, text you cannot read, controls you cannot hit, fields without labels,
 * buttons without a type, focus that disappears, clipped text with no way to
 * see the whole of it, and the styling drift that makes one screen look like
 * three different products.
 *
 * Why it exists: whoever shipped the screen should not be the last one to find
 * the fault. Every rule below comes from a published floor — WCAG 2.2 AA for
 * contrast, targets and names; Material 3 and Apple HIG for density and touch;
 * web.dev Core Web Vitals for layout.
 *
 *   node bin/ui-audit.mjs                        # desktop pass, every reachable screen
 *   node bin/ui-audit.mjs --mobile               # 390px pass
 *   node bin/ui-audit.mjs --only=/customers      # one screen, while fixing
 *   node bin/ui-audit.mjs --max=40 --seeds=/a,/b
 *   node bin/ui-audit.mjs --selftest             # contrast fixtures, no app needed
 *
 * Everything configurable is an environment variable (see README). Nothing is
 * written outside UI_AUDIT_OUT, and the session cookie is supplied by your own
 * command and never appears in a report.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PNGJS = (await import('pngjs')).PNG ?? (await import('pngjs')).default?.PNG;

/* playwright-core is the only runtime requirement. A real browser is preferred
   over the bundled build, so point UI_AUDIT_BROWSER at your Chrome or Edge
   executable if you have one; otherwise `npx playwright install chromium`. */
const PW = process.env.UI_AUDIT_PLAYWRIGHT ?? 'playwright-core';
const CHROME = process.env.UI_AUDIT_BROWSER ?? '';
const BASE = (process.env.UI_AUDIT_BASE ?? 'http://127.0.0.1:8000').replace(/\/$/, '');
const OUT = resolve(process.env.UI_AUDIT_OUT ?? 'ui-audit-out');
const LOCALE = process.env.UI_AUDIT_LOCALE ?? 'en-IN';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
};
/**
 * A route may arrive as `dashboard`, `/dashboard`, a full URL, or — because
 * Git-Bash rewrites anything that starts with a slash — as a mangled Windows
 * path. Unmangle it here so the caller never has to think about the shell.
 */
const route = (v) => {
    if (!v) return null;
    if (v.includes('://')) return new URL(v).pathname;
    const msys = v.match(/[/\\]Git[/\\](.*)$/i);
    if (msys) return '/' + msys[1];
    return v.startsWith('/') ? v : '/' + v;
};
const SEEDS = (flag('seeds', process.env.UI_AUDIT_SEEDS ?? '/') ?? '/')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => route(s));
const wanted = route(flag('only'));
const maxPages = Number(flag('max', process.env.UI_AUDIT_MAX ?? '120'));
const seat = flag('seat', process.env.UI_AUDIT_SEAT ?? 'default');
process.env.UI_AUDIT_SEAT = seat;
const flows = args.includes('--flows');
const flowCap = Number(flag('clicks', '10'));
const mobile = args.includes('--mobile');
const viewport = mobile
    ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }
    : { width: 1440, height: 900, deviceScaleFactor: 1 };

/**
 * The cookie your app would issue for this seat, or null to audit the
 * logged-out surface. Either set UI_AUDIT_COOKIE to `name=value` (or a JSON
 * object with name and value), or set UI_AUDIT_COOKIE_CMD to a command that
 * prints one of those on its last line — that command is yours, so the tool
 * never needs to know how your framework signs a session.
 */
function sessionCookie() {
    const inline = process.env.UI_AUDIT_COOKIE ?? '';
    const fromCmd = process.env.UI_AUDIT_COOKIE_CMD ?? '';
    let text = inline;
    if (!text && fromCmd) {
        text = execFileSync(fromCmd, { shell: true, encoding: 'utf8' })
            .trim()
            .split('\n')
            .filter(Boolean)
            .pop();
    }
    if (!text) return null;
    if (text.trim().startsWith('{')) return JSON.parse(text);
    const [name, ...rest] = text.trim().split('=');
    return { name: name.trim(), value: rest.join('=').trim() };
}

/* ---------------------------------------------------------------- measuring */

/**
 * Runs inside the page. Returns findings grouped by a stable code so the report
 * can rank like with like. Every list is capped: one screen with a thousand
 * small text nodes must not produce a thousand rows.
 */
const MEASURE = (mobile) => {
    const CAP = 12;
    const out = {};
    const add = (code, item) => {
        out[code] = out[code] || [];
        if (out[code].length < CAP) out[code].push(item);
    };

    const rect = (el) => (el ? el.getBoundingClientRect() : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 });
    const styleOf = (el) => (el ? getComputedStyle(el) : {});

    /* A URL that answers JSON or plain text is not a screen. The browser wraps it
       in its own viewer, so every check below would grade Chrome's viewer and
       report the app as broken — a sev 0 "no stylesheet applied" for an endpoint
       that is behaving exactly as designed. */
    const served = document.contentType || '';
    if (/^(application\/json|text\/plain)/i.test(served)) {
        add('rawDocument', `${served.split(';')[0]} opened as a page at ${location.pathname}`);
        return out;
    }
    const visible = (el) => {
        if (!el || !el.tagName) return false;
        const r = rect(el);
        if (r.width < 2 || r.height < 2) return false;
        const s = styleOf(el);
        if (s.visibility === 'hidden' || s.display === 'none') return false;
        if (s.clipPath && s.clipPath !== 'none' && /inset\(50%\)|inset\(50%/.test(s.clipPath)) return false;
        if (Number(s.opacity) < 0.15) return false;
        return true;
    };
    const path = (el) => {
        const parts = [el.tagName.toLowerCase()];
        if (el.id) parts.unshift('#' + el.id);
        else if (typeof el.className === 'string' && el.className.trim()) {
            parts.unshift('.' + el.className.trim().split(/\s+/).slice(0, 3).join('.'));
        }
        const own = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 44);
        return parts.join('') + (own ? ` "${own}"` : '');
    };
    const textOf = (el) =>
        (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '')
            .trim()
            .replace(/\s+/g, ' ');

    /* structure of what is actually on screen */
    out.title = [document.title];
    out.component = [document.querySelector('#app')?.dataset?.page?.component ?? ''];
    const root = document.documentElement;
    const ox = Math.max(0, root.scrollWidth - root.clientWidth);
    if (ox > 2) {
        out.overflowX = [ox + 'px'];
        const wide = [...document.querySelectorAll('body *')]
            .filter((el) => visible(el) && rect(el).right > root.clientWidth + 4)
            .slice(0, CAP)
            .map(path);
        out.overflowOffenders = wide;
    }

    const meta = document.querySelector('meta[name="viewport"]');
    out.viewportMeta = [meta ? meta.getAttribute('content') : '(missing)'];
    if (meta && /user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?\b/.test(meta.getAttribute('content') || '')) {
        add('zoomBlocked', meta.getAttribute('content'));
    }

    /* headings */
    const hs = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible);
    out.h1Count = [hs.filter((h) => h.tagName === 'H1').length];
    for (let i = 1; i < hs.length; i++) {
        const a = +hs[i - 1].tagName[1];
        const b = +hs[i].tagName[1];
        if (b > a + 1) add('headingSkip', `${hs[i - 1].tagName} -> ${hs[i].tagName} at ${path(hs[i])}`);
    }

    /* interactive controls */
    const isControl = (el) => {
        if (!el || !el.tagName) return false;
        if (['BUTTON', 'SUMMARY'].includes(el.tagName)) return true;
        if (el.getAttribute('role') === 'button') return true;
        if (el.tagName === 'A' && el.getAttribute('href')) return true;
        return false;
    };
    const buttonLike = (el) => {
        const s = styleOf(el);
        const cls = el.getAttribute('class') || '';
        return (
            el.tagName === 'BUTTON' ||
            el.getAttribute('role') === 'button' ||
            s.cursor === 'pointer' ||
            /(^|\s)(btn|rounded|px-|py-)/.test(cls)
        );
    };
    const controls = [...document.querySelectorAll('a,button,[role="button"],summary,input,select,textarea,[tabindex]')]
        .filter(visible);

    for (const el of controls.slice(0, 900)) {
        if (!isControl(el)) continue;
        const r = rect(el);
        const min = mobile ? 44 : 26;
        if (buttonLike(el) && (r.height < min || r.width < 24)) {
            add('smallTarget', `${path(el)} — ${Math.round(r.width)}x${Math.round(r.height)}px`);
        }
        if (styleOf(el).cursor !== 'pointer' && el.tagName !== 'A') {
            add('noPointer', path(el));
        }
        if (!textOf(el) && !el.querySelector('img[alt]:not([alt=""])')) {
            add('unnamedControl', `${el.tagName.toLowerCase()} ${path(el)} at ${Math.round(r.top)},${Math.round(r.left)}`);
        }
        if (el.tagName === 'BUTTON' && !el.hasAttribute('type')) {
            add('buttonNoType', path(el));
        }
        if (/\p{Extended_Pictographic}/u.test(textOf(el)) && textOf(el).length <= 3) {
            add('emojiIcon', `${path(el)}`);
        }
    }

    /* disabled controls that still look tappable */
    for (const el of controls.slice(0, 900)) {
        if (!isControl(el)) continue;
        const dead = el.disabled || el.getAttribute('aria-disabled') === 'true';
        if (dead && styleOf(el).cursor !== 'not-allowed' && Number(styleOf(el).opacity) > 0.75) {
            add('deadLooksLive', path(el));
        }
    }

    /* fields */
    for (const el of [...document.querySelectorAll('input,select,textarea')].filter(visible)) {
        if (['hidden', 'submit', 'button', 'reset', 'checkbox', 'radio'].includes(el.type)) continue;
        const id = el.getAttribute('id');
        const bound = id && document.querySelector(`label[for="${CSS.escape(id)}"]`);
        const wrapped = el.closest('label');
        const named = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
        if (!bound && !wrapped && !named) {
            if (el.getAttribute('placeholder')) add('placeholderOnly', `${el.tagName.toLowerCase()}[name=${el.getAttribute('name')}] ${path(el)}`);
            else add('unlabelledField', `${el.tagName.toLowerCase()}[name=${el.getAttribute('name')}] ${path(el)}`);
        }
        const r = rect(el);
        if (r.height < (mobile ? 44 : 30)) add('shortField', `${path(el)} — ${Math.round(r.height)}px tall`);
        if (!el.getAttribute('placeholder') && !el.getAttribute('aria-describedby') && el.tagName === 'INPUT' && el.type === 'number') {
            add('bareNumber', path(el));
        }
    }

    /* clipped text with no way to read it */
    for (const el of [...document.querySelectorAll('body *')].slice(0, 4000)) {
        if (!visible(el)) continue;
        const s = styleOf(el);
        const clipped = s.overflow === 'hidden' || s.textOverflow === 'ellipsis' || s.webkitLineClamp !== 'none';
        if (!clipped) continue;
        if (el.scrollWidth - el.clientWidth > 4 && !el.getAttribute('title') && !el.getAttribute('aria-label')) {
            const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ');
            if (own) add('clippedNoTitle', `${path(el)} — "${own.slice(0, 40)}" cut at ${el.clientWidth}px`);
        }
    }

    /* images */
    for (const img of [...document.querySelectorAll('img')].filter(visible)) {
        if (!img.hasAttribute('alt')) add('imgNoAlt', img.getAttribute('src')?.slice(-60) ?? '(no src)');
    }

    /* contrast, on the text a person reads */
    const parse = (str) => {
        if (!str) return null;
        if (/^transparent$/.test(str)) return { r: 255, g: 255, b: 255, a: 0 };
        const hex = str.match(/^#([0-9a-f]{3,8})$/i);
        if (hex) {
            let h = hex[1];
            if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
            return {
                r: parseInt(h.slice(0, 2), 16),
                g: parseInt(h.slice(2, 4), 16),
                b: parseInt(h.slice(4, 6), 16),
                a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
            };
        }
        const m = str.match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
        if (Number.isNaN(p[0])) return null;
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    };
    const over = (fg, bg) => ({
        r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
        g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
        b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
        a: 1,
    });
    const lum = (c) => {
        const f = (v) => {
            const x = v / 255;
            return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (a, b) => {
        const l1 = lum(a) + 0.05;
        const l2 = lum(b) + 0.05;
        return l1 > l2 ? l1 / l2 : l2 / l1;
    };
    const stopsOf = (img) => {
        const hits = img.match(/rgba?\([^)]*\)|#[0-9a-f]{3,8}|transparent/gi) || [];
        return hits.map(parse).filter(Boolean);
    };
    /** Split `background-image` on its top-level commas; colours have commas too. */
    const layersOf = (img) => {
        const out = [];
        let depth = 0;
        let cur = '';
        for (const ch of img) {
            if (ch === '(') depth++;
            if (ch === ')') depth--;
            if (ch === ',' && depth === 0) {
                out.push(cur.trim());
                cur = '';
                continue;
            }
            cur += ch;
        }
        if (cur.trim()) out.push(cur.trim());
        return out;
    };
    const key = (c) => `${c.r},${c.g},${c.b}`;
    /**
     * What colour the text really sits on, following CSS painting order from the
     * root down: each element lays its own background colour first, then its
     * background-image layers, topmost last in the declaration so bottommost
     * first to paint. A gradient stop that is transparent lets the layer under
     * it show, which is why the set of possible colours is carried rather than
     * averaged. A white sheen over a dark band must not read as white-on-white.
     */
    const backgroundsOf = (el) => {
        const chain = [];
        for (let n = el; n; n = n.parentElement) chain.unshift(n);
        let set = [{ r: 255, g: 255, b: 255, a: 1 }];
        let photographic = false;
        let sawGradient = false;
        for (const n of chain) {
            if (n.nodeType !== 1) continue;
            const s = styleOf(n);
            const solid = parse(s.backgroundColor);
            if (solid && solid.a > 0) set = set.map((under) => over(solid, under));
            const img = s.backgroundImage;
            if (!img || img === 'none') continue;
            for (const layer of layersOf(img).reverse()) {
                if (/url\(/.test(layer)) {
                    photographic = true;
                    continue;
                }
                if (!/gradient\(/.test(layer)) continue;
                sawGradient = true;
                const stops = stopsOf(layer);
                if (!stops.length) continue;
                const next = [];
                for (const under of set) {
                    for (const st of stops) {
                        if (st.a === 0) next.push(under);
                        else next.push(over(st, under));
                    }
                }
                set = [...new Map(next.map((c) => [key(c), c])).values()].slice(0, 24);
            }
        }
        return { candidates: set, photographic, sawGradient };
    };
    const textNodes = [...document.querySelectorAll('body *')].filter(
        (el) => visible(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1),
    );
    let checked = 0;
    const flags = [];
    for (const el of textNodes) {
        if (checked >= 220) break;
        checked++;
        if (el.closest('[aria-hidden="true"]') || el.closest('.sr-only')) continue;
        const s = styleOf(el);
        const rgb = parse(s.color);
        if (!rgb) continue;
        const { candidates, photographic, sawGradient } = backgroundsOf(el);
        const size = parseFloat(s.fontSize);
        const heavy = Number(s.fontWeight) >= 600;
        const large = size >= 24 || (size >= 18.66 && heavy);
        const need = large ? 3 : 4.5;
        let got = Infinity;
        let worst = candidates[0];
        for (const c of candidates) {
            const r = ratio(over(rgb, c), c);
            if (r < got) {
                got = r;
                worst = c;
            }
        }
        if (got < need || sawGradient || photographic || size < 12) {
            const r = rect(el);
            /* Everything inside the viewport, because the verdict is taken from
               the pixels that were actually painted. */
            if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) continue;
            flags.push({
                where: path(el),
                box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
                ink: [rgb.r, rgb.g, rgb.b],
                size: Math.round(size),
                weight: Number(s.fontWeight) || 400,
                model: +got.toFixed(2),
                on: worst ? [worst.r, worst.g, worst.b] : null,
                painted: sawGradient || photographic,
            });
        }
    }
    out.contrastFlags = flags.slice(0, 60);

    /* styling drift */
    const radii = new Map();
    const fontSizes = new Map();
    const shadows = new Map();
    for (const el of [...document.querySelectorAll('body *')].filter(visible).slice(0, 2500)) {
        const s = styleOf(el);
        const r = s.borderTopLeftRadius;
        if (r && r !== '0px') radii.set(r, (radii.get(r) || 0) + 1);
        const f = s.fontSize;
        fontSizes.set(f, (fontSizes.get(f) || 0) + 1);
        if (s.boxShadow && s.boxShadow !== 'none') shadows.set(s.boxShadow.slice(0, 40), (shadows.get(s.boxShadow) || 0) + 1);
    }
    out.radii = [[...radii.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(' ')];
    out.fontSizes = [[...fontSizes.keys()].length];
    out.shadows = [[...shadows.keys()].length];
    const tiny = [...fontSizes.entries()].filter(([f, n]) => parseFloat(f) < 11.5 && n > 3);
    if (tiny.length) add('tinyFont', tiny.map(([f, n]) => `${f} on ${n} elements`).join(', '));
    if (radii.size > 6) add('radiusSpread', `${radii.size} different corner radii on one screen: ${out.radii[0]}`);
    if (shadows.size > 7) add('shadowSpread', `${shadows.size} different shadows on one screen`);

    /* things that mean the page is broken, not ugly */
    const body = (document.body.innerText || '').slice(0, 4000);
    for (const [marker, label] of [
        ['This action is unauthorized', 'unauthorized text'],
        ['whoops, something went wrong', 'laravel error page'],
        ['Internal Server Error', '500 page'],
        ['Page not found', '404 page'],
        ['Something went wrong.', 'react error boundary'],
        ['Undefined property', 'php notice in view'],
        ['Warning: ', 'php warning in view'],
    ]) {
        if (body.toLowerCase().includes(marker.toLowerCase())) add('brokenPage', label);
    }
    const unstyled = (() => {
        const link = [...document.querySelectorAll('link[rel="stylesheet"]')].pop();
        return link ? getComputedStyle(link).length === 0 : true;
    })();
    if (unstyled) add('brokenPage', 'no stylesheet applied');

    /* sticky furniture hiding content */
    const furniture = [...document.querySelectorAll('body *')].filter((el) => {
        const s = styleOf(el);
        return ['fixed', 'sticky'].includes(s.position) && rect(el).height > 8 && rect(el).height < 260;
    });
    out.furniture = [furniture.length];
    const scrollable = document.scrollingElement;
    if (scrollable && furniture.some((f) => {
        const s = styleOf(f);
        if (s.position !== 'fixed') return false;
        const r = rect(f);
        return r.bottom > 0 && r.top < 60;
    }) && !/pt-|padding-top/.test('')) {
        /* handled by the overlap test below */
    }
    for (const f of furniture.filter((el) => styleOf(el).position === 'fixed').slice(0, 12)) {
        const fr = rect(f);
        const cx = Math.min(fr.left + 6, fr.right - 6);
        const cy = Math.min(fr.top + 6, fr.bottom - 6);
        const under = document.elementFromPoint(cx, Math.max(0, Math.min(window.innerHeight - 1, cy)));
        if (under && !f.contains(under) && !under.contains(f) && isControl(under.closest('a,button,[role="button"]'))) {
            add('coveredControl', `${path(under.closest('a,button,[role="button"]'))} sits under fixed ${path(f)}`);
        }
    }

    return out;
};

/* ---------------------------------------------------------- verdict on pixels */

/** WCAG relative luminance, Node side, for judging the captured pixels. */
function luminance([r, g, b]) {
    const f = (v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(ink, back) {
    const a = luminance(ink) + 0.05;
    const b = luminance(back) + 0.05;
    return a > b ? a / b : b / a;
}

/**
 * The colour a patch of screen is really showing. Text pixels are a minority of
 * a text run's box, so the modal colour in the box is the surface the reader's
 * eye lands on; when the ink itself is the modal colour (big bold numerals) the
 * next cluster is used. This is measured, not modelled, which is what makes the
 * contrast column of the report worth acting on.
 */
function surfaceUnder(png, box, ink) {
    const [x, y, w, h] = box;
    const buckets = new Map();
    const x2 = Math.min(x + w, png.width) - 1;
    const y2 = Math.min(y + h, png.height) - 1;
    for (let py = Math.max(0, y); py <= y2; py++) {
        for (let px = Math.max(0, x); px <= x2; px++) {
            const i = (png.width * py + px) << 2;
            const r = png.data[i];
            const g = png.data[i + 1];
            const b = png.data[i + 2];
            const k = `${r >> 4}-${g >> 4}-${b >> 4}`;
            const hit = buckets.get(k) || { n: 0, r: 0, g: 0, b: 0 };
            hit.n++;
            hit.r += r;
            hit.g += g;
            hit.b += b;
            buckets.set(k, hit);
        }
    }
    const ranked = [...buckets.values()]
        .filter((c) => c.n >= 6)
        .map((c) => ({ n: c.n, rgb: [Math.round(c.r / c.n), Math.round(c.g / c.n), Math.round(c.b / c.n)] }))
        .sort((a, b) => b.n - a.n);
    if (!ranked.length) return null;
    const near = (a, b) => contrast(a, b) < 1.25;
    const chosen = ranked.find((c) => !near(c.rgb, ink)) ?? ranked[0];
    return { rgb: chosen.rgb, share: chosen.n / Math.max(1, w * h) };
}

/** Turn the in-page candidates into findings the pixels agree with. */
function judgeContrast(png, flags) {
    const bad = [];
    const passed = [];
    for (const f of flags) {
        const surface = png ? surfaceUnder(png, f.box, f.ink) : null;
        const back = surface?.rgb ?? f.on;
        if (!back) continue;
        const got = contrast(f.ink, back);
        const need = f.size >= 24 || (f.size >= 18.66 && f.weight >= 600) ? 3 : 4.5;
        const line = `${f.where} — ${got.toFixed(2)}:1 (needs ${need}:1) rgb(${f.ink.join(',')}) on rgb(${back.join(',')}) at ${f.size}px${f.painted ? ' [pixels]' : ''}`;
        if (got >= need) passed.push(line);
        else bad.push({ severity: got < need - 1.5 ? 'unreadable' : 'lowContrast', line, got: +got.toFixed(2), need });
    }
    return { bad, passed };
}

/**
 * `--selftest` proves the contrast column of the report. The checker measures
 * text against a rendered page, so it can be wrong in ways that look exact:
 * grey-777 sits 0.06 off the AA line, and white on a dark band can be made to
 * look like white on white by any model that flattens stacked gradients. These
 * fixtures are the published ratios for those cases, and the run fails if the
 * checker disagrees with them.
 */
async function selfTest(browser) {
    const fixture = `<!doctype html><meta charset=utf8><title>contrast fixtures</title>
<body style="margin:0;font:16px/1.6 system-ui">
<p style="color:#767676;background:#ffffff;padding:8px;margin:0">alphaone grey that passes AA by 0.04</p>
<p style="color:#777777;background:#ffffff;padding:8px;margin:0">bravotwo grey that fails AA by 0.02</p>
<p style="color:#f97316;background:#ffffff;padding:8px;margin:0">charliethree orange brand on white</p>
<p style="color:#ffffff;padding:8px;margin:0;background:radial-gradient(120% 160% at 8% 0%,rgba(255,255,255,0.20),transparent 55%),linear-gradient(112deg,#3b1d7a 0%,#7a2f12 62%,#9a3412 100%)">deltafour white on the dark band</p>
<p style="color:#111827;background:#ffffff;padding:8px;margin:0;font-size:10.5px">epfivefive small but black on white</p>
</body>`;
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(fixture));
    await page.waitForTimeout(250);
    const measured = await page.evaluate(MEASURE, false);
    const png = PNGJS.sync.read(await page.screenshot({ type: 'png' }));
    const { bad, passed } = judgeContrast(png, measured.contrastFlags ?? []);
    await ctx.close();

    const hit = (token) => bad.find((b) => b.line.includes(token));
    const checks = [
        ['alphaone must pass AA', !hit('alphaone')],
        ['bravotwo must fail AA', !!hit('bravotwo') && hit('bravotwo').severity === 'lowContrast'],
        ['charliethree must read as unreadable', !!hit('charliethree') && hit('charliethree').severity === 'unreadable'],
        ['deltafour white on a dark band must pass', !hit('deltafour')],
        ['epfivefive black on white must pass', !hit('epfivefive')],
    ];
    const near = (token, want) => {
        const h = hit(token);
        return h && Math.abs(h.got - want) <= 0.2;
    };
    checks.push(['bravotwo measured ratio lands on 4.48', near('bravotwo', 4.48)]);
    checks.push(['charliethree measured ratio lands on 2.85', near('charliethree', 2.85)]);

    /* A raw answer opened as a page is not a screen. Graded as one, the browser's
       own text viewer produces findings that have nothing to do with the app —
       the sev 0 "no stylesheet applied" was invented this way. */
    const rawCtx = await browser.newContext({ viewport });
    const rawPage = await rawCtx.newPage();
    await rawPage.goto('data:text/plain;charset=utf-8,' + encodeURIComponent('{"success":true}'));
    const rawMeasured = await rawPage.evaluate(MEASURE, false);
    await rawCtx.close();
    checks.push([
        'a plain-text answer is named, not graded as a screen',
        (rawMeasured.rawDocument?.length ?? 0) === 1 && !rawMeasured.brokenPage && !rawMeasured.contrastFlags,
    ]);

    console.log(`contrast fixtures: ${bad.length} findings, ${passed.length} legible`);
    for (const line of [...bad.map((b) => `[${b.severity}] ${b.line}`), ...passed]) console.log('  ' + line);
    let failed = 0;
    for (const [name, ok] of checks) {
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
        if (!ok) failed++;
    }
    console.log(failed ? `\nselftest FAILED (${failed})` : '\nselftest OK');
    return failed ? 1 : 0;
}

/* -------------------------------------------------------------------- runner */

const slug = (u) => new URL(u).pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root';
const results = [];

/* ------------------------------------------------------------- flow pressing */

/**
 * --flows answers a different question from the visual pass: not "does this look
 * right" but "when I press it, does anything happen". A screen can pass every
 * visual rule and still be a wall of buttons that do nothing, and that is exactly
 * what a person discovers first and what no unit test can see.
 *
 * Only safe controls are pressed. Anything that could spend data, mail a customer
 * or end the session is left alone and COUNTED as untested in the report, so the
 * report can never claim a flow works that it never touched.
 */
const FLOW_DENY =
    'delete|remove|cancel|approve|reject|pay|refund|void|close|send|mail|whatsapp|export|download|print|sync|revoke|disconnect|logout|sign ?out|publish|apply|import|merge|convert|generate|reset|save|submit|mark|clock|install|restore|archive|undo|correct|stock|charge|top ?up|run |start|stop|resend|verify|confirm|book|dispatch|deliver|return|bulk|new ?customer|add ?item';

/** Runs in the page: names every control a person could press, and tags the ones we must not. */
const FLOW_LIST = ({ deny }) => {
    const re = new RegExp(`(${deny})`, 'i');
    const out = [];
    for (const el of document.querySelectorAll('button,[role="button"],[role="tab"],summary,a[href]')) {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (el.tagName === 'BUTTON' && el.type === 'submit') continue;
        if (el.closest('form[method="post"],form[method="POST"]')) continue;
        const name = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '')
            .trim()
            .replace(/\s+/g, ' ')
            .slice(0, 60);
        if (!name) continue;
        out.push({ name, risky: re.test(name), href: el.getAttribute('href') });
    }
    return out;
};

/** A cheap fingerprint of "what the person sees", so a press with no effect is provable. */
const FLOW_STATE = () => ({
    url: location.href,
    text: document.body.innerText.length,
    dom: document.body.innerHTML.length,
    overlays: document.querySelectorAll('[role="dialog"],[role="menu"],[aria-modal="true"]').length,
});

async function pressFlows(page, url) {
    const pressed = [];
    const names = new Set();
    let untested = 0;

    for (let round = 0; round < flowCap * 4 && pressed.length < flowCap; round++) {
        const list = await page.evaluate(FLOW_LIST, { deny: FLOW_DENY }).catch(() => []);
        let target = null;
        for (const c of list) {
            if (c.risky) continue;
            if (names.has(c.name)) continue;
            if (/^https?:|^\/\//.test(c.href ?? '')) continue;
            target = c;
            break;
        }
        if (!target) break;
        names.add(target.name);
        if (target.risky) {
            untested++;
            continue;
        }

        /* Mark the chosen node, then find it again by that mark. Re-enumerating every
           round is what keeps this honest after a press navigates or opens a sheet. */
        const idx = await page.evaluate(
            ({ name }) => {
                const hit = [...document.querySelectorAll('button,[role="button"],[role="tab"],summary,a[href]')].find(
                    (el) => (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 60) === name,
                );
                if (!hit) return -1;
                hit.setAttribute('data-flow-target', '1');
                return 1;
            },
            { name: target.name },
        );
        if (idx < 0) continue;

        const before = await page.evaluate(FLOW_STATE);
        const reqs = [];
        const refusals = [];
        const onReq = (r) => {
            if (['xhr', 'fetch', 'document'].includes(r.resourceType())) reqs.push(`${r.method()} ${r.url().replace(BASE, '')}`);
        };
        const onRes = (r) => {
            if (r.status() >= 400 && ['xhr', 'fetch', 'document'].includes(r.request().resourceType())) {
                refusals.push(`${r.status()} ${r.url().replace(BASE, '').slice(0, 120)}`);
            }
        };
        const dialogs = [];
        const onDialog = (d) => {
            dialogs.push(d.message().slice(0, 80));
            d.dismiss().catch(() => {});
        };
        page.on('request', onReq);
        page.on('response', onRes);
        page.on('dialog', onDialog);

        const t0 = Date.now();
        let fault = null;
        await page.click('[data-flow-target="1"]', { timeout: 5000 }).catch((e) => {
            fault = String(e.message).split('\n')[0].slice(0, 140);
        });
        await page.waitForTimeout(900);
        const ms = Date.now() - t0;
        const after = await page.evaluate(FLOW_STATE).catch(() => before);

        page.off('request', onReq);
        page.off('response', onRes);
        page.off('dialog', onDialog);
        await page.evaluate(() => document.querySelectorAll('[data-flow-target]').forEach((e) => e.removeAttribute('data-flow-target'))).catch(() => {});

        let kind = 'ok';
        if (fault && /intercepts pointer events|not visible|outside the viewport/.test(fault)) kind = 'blocked';
        else if (fault) kind = 'unreachable';
        else if (refusals.length) kind = 'error';
        else if (after.url === before.url && after.text === before.text && after.dom === before.dom && after.overlays === before.overlays && !reqs.length) kind = 'dead';

        pressed.push({ name: target.name, kind, ms, refusals: refusals.slice(0, 2), fired: reqs.slice(0, 2) });

        /* Put the screen back before the next press, or the second finding is an artefact
           of the first. */
        if (after.url !== page.url().split('#')[0] || !after.url.startsWith(url)) {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            await page.waitForTimeout(700);
        } else if (after.overlays > before.overlays) {
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(350);
        }
    }

    const risky = await page.evaluate(FLOW_LIST, { deny: FLOW_DENY }).catch(() => []);
    return { pressed, untested: untested + risky.filter((c) => c.risky).length };
}

async function auditPage(browser, url, seen) {
    const ctx = await browser.newContext({ viewport, locale: LOCALE });
    const cookie = sessionCookie();
    if (cookie) await ctx.addCookies([{ ...cookie, url: BASE }]);
    const page = await ctx.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const badResponses = [];
    const missingDocs = [];
    page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 220));
    });
    page.on('pageerror', (e) => pageErrors.push(String(e.message).slice(0, 220)));
    page.on('response', (r) => {
        const t = r.request().resourceType();
        if (r.status() >= 400 && ['document', 'xhr', 'fetch', 'script'].includes(t)) {
            /* A page that has moved or died is a broken link: annoying, and worth
               a row, but the screen that carried it still renders and still has to
               be judged on its own looks. A 500 on a document stays a refusal. */
            if (t === 'document' && r.status() === 404) {
                missingDocs.push(`404 ${r.url().replace(BASE, '')}`.slice(0, 200));
            } else {
                badResponses.push(`${r.status()} ${t} ${r.url().replace(BASE, '')}`.slice(0, 200));
            }
        }
    });
    page.on('requestfailed', (req) => {
        if (['document', 'xhr', 'fetch', 'script'].includes(req.resourceType())) {
            badResponses.push(`FAILED ${req.resourceType()} ${req.url().replace(BASE, '').slice(0, 150)}`);
        }
    });

    const started = Date.now();
    let nav = 'ok';
    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        // Inertia renders after the document; give the tree one settle then a
        // second look so a late-mounted dialog is not missed.
        await page.waitForTimeout(900);
    } catch (e) {
        nav = 'timeout';
    }
    const ms = Date.now() - started;

    let measured = {};
    try {
        measured = await page.evaluate(MEASURE, mobile);
    } catch (e) {
        measured = { brokenPage: [`measurement failed: ${String(e.stack || e.message).split('\n').slice(0, 3).join(' | ')}`] };
    }

    /* The contrast verdict is read off the pixels, so this capture happens before
       anything scrolls the page out from under the measured boxes. */
    let png = null;
    if (measured.contrastFlags?.length && PNGJS) {
        try {
            png = PNGJS.sync.read(await page.screenshot({ type: 'png' }));
        } catch {
            png = null;
        }
    }
    const verdict = judgeContrast(png, measured.contrastFlags ?? []);
    delete measured.contrastFlags;
    measured.contrastChecked = [
        `${verdict.bad.length + verdict.passed.length} text runs measured${png ? ' from pixels' : ' from styles'}${verdict.bad.length ? `, ${verdict.bad.length} below AA` : ', all legible'}`,
    ];
    if (verdict.bad.length) {
        measured.unreadable = verdict.bad.filter((b) => b.severity === 'unreadable').map((b) => b.line);
        measured.lowContrast = verdict.bad.filter((b) => b.severity === 'lowContrast').map((b) => b.line);
    }

    /* keyboard focus must be visible somewhere and reachable everywhere */
    let focusReport = 'not checked';
    try {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        focusReport = await page.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return 'tab does not move focus';
            const s = getComputedStyle(el);
            const ring =
                (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) ||
                (s.boxShadow && s.boxShadow !== 'none');
            return ring ? 'ok' : `no visible focus ring on ${el.tagName.toLowerCase()}`;
        });
    } catch (e) {
        focusReport = `unavailable: ${e.message}`;
    }
    if (focusReport !== 'ok') measured.focusRing = [focusReport];

    /* scroll to the fold and look again for anything that appears late */
    await page.evaluate(() => window.scrollTo(0, Math.min(1200, document.body.scrollHeight))).catch(() => {});
    await page.waitForTimeout(500);
    const stickyOverlap = await page.evaluate(() => {
        const hits = [];
        for (const f of [...document.querySelectorAll('body *')]) {
            const s = getComputedStyle(f);
            if (s.position !== 'fixed' && s.position !== 'sticky') continue;
            const r = f.getBoundingClientRect();
            if (r.height < 10 || r.height > 300 || r.width < 40) continue;
            const probe = document.elementFromPoint(Math.min(r.left + 10, innerWidth - 1), r.top + Math.min(10, r.height / 2));
            if (!probe) continue;
            const owner = probe.closest('a,button,input,[role="button"]');
                if (!owner) continue;
            if (owner && !f.contains(owner) && !owner.contains(f)) {
                hits.push(owner.tagName.toLowerCase() + ' ' + (owner.getAttribute('aria-label') || owner.textContent || '').trim().slice(0, 30));
                if (hits.length >= 6) break;
            }
        }
        return hits;
    }).catch(() => []);
    if (stickyOverlap.length) measured.stickyCoversControls = stickyOverlap;

    const shot = resolve(`${OUT}/shots/${mobile ? 'm-' : ''}${slug(url)}.png`);
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    const full = resolve(`${OUT}/full/${mobile ? 'm-' : ''}${slug(url)}.png`);
    await page.screenshot({ path: full, fullPage: true }).catch(() => {});

    /* links for the crawl */
    const hrefs = await page
        .evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')))
        .catch(() => []);

    await ctx.close();

    return {
        url: url.replace(BASE, ''),
        nav,
        ms,
        consoleErrors: consoleErrors.slice(0, 6),
        pageErrors: pageErrors.slice(0, 6),
        badResponses: badResponses.slice(0, 8),
        missingDocs: missingDocs.slice(0, 8),
        measured,
        hrefs,
        shot,
        full,
    };
}

function severity(r) {
    const m = r.measured || {};
    const has = (k) => (m[k]?.length ?? 0) > 0;
    if (r.nav !== 'ok' || has('brokenPage') || r.pageErrors.length) return 0;
    if (has('unreadable') || has('zoomBlocked') || r.consoleErrors.length || r.badResponses.length) return 1;
    if (has('overflowX') || has('unnamedControl') || has('unlabelledField') || has('smallTarget')) return 2;
    if (has('lowContrast') || has('clippedNoTitle') || has('focusRing') || has('buttonNoType') || has('stickyCoversControls') || has('rawDocument') || (r.missingDocs?.length ?? 0)) return 3;
    return 4;
}

const LABELS = {
    brokenPage: 'Page is broken',
    rawDocument: 'Data opened as a page, not a screen',
    pageErrors: 'JavaScript threw',
    consoleErrors: 'Console errors',
    badResponses: 'Server refused a request',
    missingDocs: 'Link goes to a page that is not there',
    unreadable: 'Text you cannot read (contrast <3:1)',
    lowContrast: 'Text below WCAG AA contrast',
    zoomBlocked: 'Pinch-zoom disabled',
    overflowX: 'Horizontal scroll',
    overflowOffenders: 'What sticks out',
    unnamedControl: 'Control with no name',
    unlabelledField: 'Field with no label',
    placeholderOnly: 'Label only lives in the placeholder',
    shortField: 'Field too short to hit',
    smallTarget: 'Tap target too small',
    focusRing: 'Keyboard focus invisible',
    buttonNoType: 'Button without a type',
    deadLooksLive: 'Disabled control looks live',
    clippedNoTitle: 'Cut-off text with no way to read it',
    emojiIcon: 'Emoji used as an icon',
    tinyFont: 'Font under 12px',
    radiusSpread: 'Corner radii not on a scale',
    shadowSpread: 'Shadows not on a scale',
    imgNoAlt: 'Image with no description',
    headingSkip: 'Heading levels skipped',
    noPointer: 'Clickable but no pointer',
    bareNumber: 'Number field with no unit or hint',
    stickyCoversControls: 'Sticky bar sits on a control',
    coveredControl: 'Fixed bar covers a control',
};

mkdirSync(`${OUT}/shots`, { recursive: true });
mkdirSync(`${OUT}/full`, { recursive: true });

const { chromium } = await import(PW);
const browser = await chromium.launch({ headless: true, ...(CHROME ? { executablePath: CHROME } : {}) });

if (args.includes('--selftest')) {
    const code = await selfTest(browser);
    await browser.close();
    process.exit(code);
}

const queue = SEEDS.map((p) => BASE + p);
const seen = new Set();
const perPrefix = new Map();
let pages = 0;

if (wanted) {
    queue.length = 0;
    queue.push(BASE + wanted);
}

while (queue.length && pages < maxPages) {
    const url = queue.shift();
    const key = url.replace(/[#?].*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);

    const r = await auditPage(browser, url, seen);
    pages++;
    const hrefs = r.hrefs || [];
    delete r.hrefs;
    results.push(r);

    const score = severity(r);
    const counts = Object.keys(r.measured)
        .filter((k) => LABELS[k])
        .map((k) => `${k}:${r.measured[k].length}`)
        .join(' ');
    console.log(`[${score}] ${r.url} ${r.ms}ms ${counts}`);

    if (wanted) continue;
    for (const h of hrefs) {
        if (!h || h.startsWith('#') || h.startsWith('mailto') || h.startsWith('javascript')) continue;
        let abs;
        try {
            abs = new URL(h, BASE).href;
        } catch {
            continue;
        }
        if (!abs.startsWith(BASE)) continue;
        const clean = abs.split('#')[0];
        const p = new URL(clean).pathname;
        if (/\.(png|jpg|jpeg|svg|webp|css|js|pdf|zip|xls|xlsx|csv|ico)$/i.test(p)) continue;
        /* Never crawl a route that ends a session, fires a third party, or spends
           the evening building a file. */
        if (
            /logout|signout|unlink|disconnect|revoke|destroy|delete|cancel|impersonate|switch$|webhook|oauth|sync|resend|verify|export|download|print|\bbulk\b/.test(
                p,
            )
        ) {
            continue;
        }
        if (seen.has(clean)) continue;
        /* A record id is a screen, but not a new kind of screen: three examples
           of a desk cover the layout without spending the whole budget on row 4
           of the same table. */
        if (/\/\d+(\/\d+)?$/.test(p)) {
            const prefix = p.split('/').slice(0, 3).join('/');
            const taken = perPrefix.get(prefix) || 0;
            if (taken >= 3) continue;
            perPrefix.set(prefix, taken + 1);
        }
        queue.push(clean);
    }
}

/**
 * Written on the way out as well as at the end: a sweep of a hundred screens is
 * twenty minutes of work, and a crash on screen ninety-eight must not throw
 * ninety-seven findings away.
 */
function writeReport() {
    if (!results.length) return;
    const sorted = [...results].sort((a, b) => severity(a) - severity(b) || a.url.localeCompare(b.url));
    const slowest = Math.max(...sorted.map((r) => r.ms));

    const totals = new Map();
    for (const r of sorted) {
        for (const [code, items] of Object.entries(r.measured)) {
            if (!LABELS[code] && !['pageErrors', 'consoleErrors', 'badResponses'].includes(code)) continue;
            totals.set(code, (totals.get(code) || 0) + (Array.isArray(items) ? items.length : 1));
        }
    }

    let md = `# UI audit — ${mobile ? 'phone 390px' : 'desktop 1440px'} — ${new Date().toISOString()}\n\n`;
    md += `Seat ${seat} · ${BASE} · ${sorted.length} screens walked · slowest ${slowest}ms\n\n`;
    md += '## Defect classes found\n\n| Defect | Occurrences | Screens |\n|---|---:|---|\n';
    for (const [code, n] of [...totals.entries()].sort((a, b) => b[1] - a[1])) {
        const where = sorted.filter((r) => (r.measured[code]?.length ?? 0) > 0).map((r) => r.url);
        md += `| ${LABELS[code] ?? code} | ${n} | ${where.slice(0, 8).join(', ')}${where.length > 8 ? ` +${where.length - 8} more` : ''} |\n`;
    }
    md += '\n## Slowest screens\n\n';
    for (const r of [...sorted].sort((a, b) => b.ms - a.ms).slice(0, 10)) {
        md += `- ${r.ms}ms ${r.url}\n`;
    }
    md += '\n## Screens, worst first\n\n';
    for (const r of sorted) {
        const s = severity(r);
        const codes = Object.keys(r.measured).filter((k) => LABELS[k]);
        if (s > 3 && process.env.UI_AUDIT_VERBOSE !== '1') continue;
        md += `### [P${s}] ${r.url} — ${r.ms}ms\n`;
        if (r.nav !== 'ok') md += `- navigation: ${r.nav}\n`;
        if (r.measured.contrastChecked) md += `- contrast: ${r.measured.contrastChecked[0]}\n`;
        for (const list of ['pageErrors', 'badResponses', 'missingDocs', 'consoleErrors']) {
            if (r[list]?.length) md += `- ${LABELS[list]}: ${r[list].slice(0, 4).join(' | ')}\n`;
        }
        for (const code of codes.sort()) {
            if (code === 'overflowOffenders' && !r.measured.overflowX) continue;
            md += `- ${LABELS[code]}: ${r.measured[code].slice(0, 5).join(' | ')}\n`;
        }
        md += `- shot: ${r.shot}\n\n`;
    }

    writeFileSync(`${OUT}/results${mobile ? '-mobile' : ''}.json`, JSON.stringify(sorted, null, 1));
    writeFileSync(`${OUT}/report${mobile ? '-mobile' : ''}.md`, md);
}

process.on('exit', () => {
    try {
        writeReport();
    } catch (e) {
        console.log(`report could not be written: ${e.message}`);
    }
});

await browser.close().catch(() => {});

writeReport();
console.log(`\nwrote ${OUT}/report${mobile ? '-mobile' : ''}.md (${results.length} screens)`);
