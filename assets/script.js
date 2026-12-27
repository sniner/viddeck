'use strict';

const PAGE_SIZE = 50;
const CONFIG_KEY = 'viddeck_config';
// The video list must match BROWSER_COMPAT_VIDEO in ffmpeg.rs.
const BROWSER_COMPAT_VIDEO = ['H264', 'VP8', 'VP9', 'AV1'];
const BROWSER_COMPAT_AUDIO = ['AAC', 'MP3', 'OPUS', 'VORBIS', 'FLAC', 'PCM', 'MP2'];
const CODEC_NAMES = { H264: 'H.264', MPEG2VIDEO: 'MPEG-2', MPEG4: 'MPEG-4' };

const APP = {
    videos: {},
    root: '',
    scanning: true,
    remote: false,
    readOnly: false,
    loaded: false,
    settings: {
        style: 'lighttable',
        sort: 'name',
        zoom: window.innerWidth <= 640 ? 150 : 220,
        mode: 'percent',
        offset: 50,
        width: 1280,
    },
    searchTerm: sessionStorage.getItem('viddeck_search') || '',
    page: parseInt(sessionStorage.getItem('viddeck_tab') || '0') || 0,
    visibleIds: [],
};

// --- Utilities ---

const $ = id => document.getElementById(id);

function humanTs(sec) {
    const total = Math.max(0, sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = Math.floor(total % 60);
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function humanSize(bytes) {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let size = bytes;
    for (const unit of units) {
        if (size < 1024) return `${size.toFixed(1)} ${unit}`;
        size /= 1024;
    }
    return `${size.toFixed(1)} EB`;
}

function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v == null || v === false) continue;
        if (k === 'className') e.className = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
        else e.setAttribute(k, v);
    }
    e.append(...children.filter(c => c != null));
    return e;
}

function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
}

function iconButton(name, label, onClick, attrs) {
    return el('button', { className: 'icon-btn', title: label, 'aria-label': label, onClick, ...attrs }, icon(name));
}

// --- Settings ---

function loadSettings() {
    try {
        const stored = JSON.parse(localStorage.getItem(CONFIG_KEY)) || {};
        for (const [key, fallback] of Object.entries(APP.settings)) {
            const value = stored[key];
            if (value == null) continue;
            if (typeof fallback === 'number') {
                if (Number.isFinite(Number(value))) APP.settings[key] = Number(value);
            } else {
                APP.settings[key] = value;
            }
        }
    } catch (e) { /* unreadable settings: keep the defaults */ }
}

function setSetting(key, value) {
    APP.settings[key] = value;
    try {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(APP.settings));
    } catch (e) { /* storage disabled: the setting applies until reload */ }
}

function applyLook() {
    document.body.dataset.style = APP.settings.style;
    document.documentElement.style.setProperty('--thumb', `${APP.settings.zoom}px`);
    $('offset-label').textContent = APP.settings.mode === 'seconds'
        ? 'Seconds into the chapter' : 'Percent of the chapter';
}

function initControls() {
    const s = APP.settings;
    const bind = (id, key, convert, apply) => {
        const input = $(id);
        input.value = String(s[key]);
        // A stored value without a matching option, e.g. from another version
        if (input.tagName === 'SELECT' && input.selectedIndex < 0) {
            input.selectedIndex = 0;
            s[key] = convert(input.value);
        }
        input.addEventListener(input.type === 'range' ? 'input' : 'change', () => {
            setSetting(key, convert(input.value));
            apply();
        });
    };
    bind('set-style', 'style', String, applyLook);
    bind('zoom', 'zoom', Number, applyLook);
    bind('sort', 'sort', String, () => { setPage(0); showVideos(); });
    bind('set-mode', 'mode', String, () => { applyLook(); updateThumbnails(); });
    bind('set-offset', 'offset', Number, updateThumbnails);
    bind('set-width', 'width', Number, updateThumbnails);

    $('search').value = APP.searchTerm;
    $('search').addEventListener('input', e => {
        APP.searchTerm = e.target.value;
        sessionStorage.setItem('viddeck_search', APP.searchTerm);
        setPage(0);
        showVideos();
    });

    document.addEventListener('click', e => {
        if (!$('settings').contains(e.target)) $('settings').open = false;
    });
    applyLook();
}

// --- API ---

let fetchTimer = null;
let fetchInFlight = false;
let fetchAgain = false;

function scheduleFetch(delayMs) {
    clearTimeout(fetchTimer);
    fetchTimer = setTimeout(fetchVideos, delayMs);
}

async function fetchVideos() {
    clearTimeout(fetchTimer);
    if (fetchInFlight) {
        fetchAgain = true;
        return;
    }
    fetchInFlight = true;
    try {
        const res = await fetch('/api/videos');
        const data = await res.json();
        APP.videos = data.videos;
        APP.root = data.root;
        APP.scanning = data.scanning;
        APP.remote = data.remote;
        APP.readOnly = data.read_only;
        APP.loaded = true;

        // During the scan, videos already on the page stay where they are;
        // the complete list replaces them at the end.
        if (APP.scanning && $('videos').childElementCount > 0) showCount();
        else showVideos();
        if (APP.scanning) scheduleFetch(2000);
    } catch (e) {
        console.error('Failed to fetch videos:', e);
    } finally {
        fetchInFlight = false;
        if (fetchAgain) {
            fetchAgain = false;
            fetchVideos();
        }
    }
}

async function apiCall(endpoint, id) {
    try {
        const res = await fetch(`/api/${endpoint}?id=${encodeURIComponent(id)}`, { method: 'POST' });
        if (!res.ok) alert(`Command failed: ${await res.text() || res.statusText}`);
    } catch (e) {
        alert(`Error: ${e}`);
    }
}

// --- Rename ---

// Video id -> text in the rename field. Cards are rebuilt whenever the library
// changes, so the text cannot be kept in the input element alone.
const renameDrafts = new Map();

function startRename(id) {
    renameDrafts.set(id, APP.videos[id].rel_path);
    refreshCard(id);
    const input = $(`rename-${id}`);
    input.focus();
    input.select();
}

function cancelRename(id) {
    renameDrafts.delete(id);
    refreshCard(id);
}

async function submitRename(id) {
    const newName = (renameDrafts.get(id) || '').trim();
    if (!newName) return;
    try {
        const res = await fetch('/api/rename', {
            method: 'POST',
            body: new URLSearchParams({ id, new_name: newName }),
        });
        if (!res.ok) {
            alert(`Rename failed: ${await res.text()}`);
            return;
        }
        const result = await res.json();
        renameDrafts.delete(id);
        const entry = APP.videos[result.old_id];
        if (entry) {
            delete APP.videos[result.old_id];
            entry.rel_path = result.rel_path;
            APP.videos[result.new_id] = entry;
        }
        showVideos();
    } catch (e) {
        alert(`Error: ${e}`);
    }
}

function renderRename(id) {
    const input = el('input', {
        type: 'text',
        id: `rename-${id}`,
        value: renameDrafts.get(id),
        'aria-label': 'New name',
        onInput: e => renameDrafts.set(id, e.target.value),
        onKeydown: e => {
            if (e.key === 'Enter') submitRename(id);
            if (e.key === 'Escape') cancelRename(id);
        },
    });
    return el('div', { className: 'rename' },
        input,
        iconButton('check', 'Save', () => submitRename(id)),
        iconButton('close', 'Cancel', () => cancelRename(id)));
}

// --- Playback sources ---

function needsTranscode(video) {
    const compatible = (codec, list) => list.some(ok => codec.toUpperCase().includes(ok));
    return (video.codec && !compatible(video.codec, BROWSER_COMPAT_VIDEO))
        || video.audio_codecs.some(c => !compatible(c, BROWSER_COMPAT_AUDIO));
}

function thumbUrl(id, idx) {
    const s = APP.settings;
    return `/thumb/${id}/${idx}.jpg?mode=${s.mode}&offset=${s.offset}&width=${s.width}`;
}

function updateThumbnails() {
    document.querySelectorAll('.frame img').forEach(img => {
        img.src = thumbUrl(img.dataset.id, img.dataset.idx);
    });
}

// --- Cards ---

function chapterTitle(video, idx) {
    return video.chapters[idx].title || (video.chapters.length > 1 ? `Chapter ${idx + 1}` : 'Whole video');
}

function facts(video) {
    const codec = c => CODEC_NAMES[c.toUpperCase()] || c.toUpperCase();
    return [
        humanTs(video.duration),
        humanSize(video.size),
        video.width > 0 ? `${video.width}×${video.height}` : '',
        video.fps > 0 ? `${parseFloat(video.fps.toFixed(2))} fps` : '',
        video.codec ? codec(video.codec) : '',
        video.audio_codecs.map(codec).join(', '),
        needsTranscode(video) ? 'converted for the browser' : '',
    ].filter(Boolean).join(' · ');
}

// Directory, tags such as [1080p] and the extension are set apart from the name.
function renderName(relPath) {
    const [, dir, name, rest] = relPath.match(/^(.*[\\/])?(.+?)(\s*[[{].*|\.[^.]*)?$/s) || [null, '', relPath, ''];
    return el('h2', null,
        dir ? el('span', null, dir) : null,
        name,
        rest ? el('span', null, rest) : null);
}

function renderFrame(id, video, idx) {
    const chapter = video.chapters[idx];
    const title = chapterTitle(video, idx);
    return el('button', { className: 'frame', title, onClick: () => lightbox.openChapter(id, idx) },
        el('img', { src: thumbUrl(id, idx), alt: '', loading: 'lazy', 'data-id': id, 'data-idx': idx }),
        el('span', { className: 'caption' },
            el('b', null, title),
            el('i', { title: 'Length of the chapter' }, humanTs(chapter.end - chapter.start))));
}

function renderHead(id, video) {
    const actions = el('div', { className: 'actions' },
        el('button', { className: 'play', title: 'Play in browser', onClick: () => lightbox.play(id, 0) }, icon('play'), 'Play'));
    if (!APP.remote) {
        actions.append(
            iconButton('system', 'Open in system player', () => apiCall('open_file', id)),
            iconButton('folder', 'Open folder', () => apiCall('open_dir', id)));
    }
    if (!APP.readOnly) actions.append(iconButton('rename', 'Rename', () => startRename(id)));

    return el('div', { className: 'head' },
        el('div', { className: 'title' },
            renameDrafts.has(id) ? renderRename(id) : renderName(video.rel_path),
            el('p', null, facts(video))),
        renameDrafts.has(id) ? null : actions);
}

function renderCard(id, video) {
    const card = el('section', { className: 'video', id: `video-${id}` },
        renderHead(id, video),
        el('div', { className: 'frames' }, ...video.chapters.map((_, idx) => renderFrame(id, video, idx))));
    if (video.aspect > 0) card.style.setProperty('--aspect', video.aspect);
    return card;
}

function refreshCard(id) {
    const head = document.querySelector(`#video-${id} .head`);
    if (head) head.replaceWith(renderHead(id, APP.videos[id]));
}

// --- List ---

const SORTERS = {
    name: () => 0,
    newest: (a, b) => b.modified - a.modified,
    longest: (a, b) => b.duration - a.duration,
    largest: (a, b) => b.size - a.size,
};

function setPage(page) {
    APP.page = page;
    sessionStorage.setItem('viddeck_tab', page);
}

function showCount() {
    const total = Object.keys(APP.videos).length;
    const videos = `${total} ${total === 1 ? 'video' : 'videos'}`;
    const count = $('count');
    count.title = APP.root;
    if (APP.scanning) count.textContent = `Scanning… ${videos}`;
    else if (APP.searchTerm.trim()) count.textContent = `${APP.visibleIds.length} of ${videos}`;
    else count.textContent = videos;
}

function showMessage(heading, text, busy) {
    const box = $('message');
    box.hidden = !heading;
    box.replaceChildren(...(heading ? [
        busy ? el('div', { className: 'loader' }) : '',
        el('h2', null, heading),
        text ? el('p', null, text) : '',
    ] : []));
}

function showVideos() {
    if (!APP.loaded) return;
    const term = APP.searchTerm.toLowerCase().trim();
    const byChoice = SORTERS[APP.settings.sort];
    APP.visibleIds = Object.entries(APP.videos)
        .filter(([, v]) => v.rel_path.toLowerCase().includes(term))
        .sort(([, a], [, b]) => byChoice(a, b) || a.rel_path.localeCompare(b.rel_path))
        .map(([id]) => id);
    for (const id of renameDrafts.keys()) {
        if (!APP.videos[id]) renameDrafts.delete(id);
    }
    // During the scan the list is still short; keep the remembered page
    const pageCount = Math.max(1, Math.ceil(APP.visibleIds.length / PAGE_SIZE));
    if (APP.page >= pageCount && !APP.scanning) setPage(0);

    showCount();
    showPage(Math.min(APP.page, pageCount - 1));

    if (APP.visibleIds.length > 0) showMessage(null);
    else if (Object.keys(APP.videos).length > 0) showMessage('No results', 'No video matches the search.');
    else if (APP.scanning) showMessage('Scanning the library…', '', true);
    else showMessage('No videos found', `There are no videos in ${APP.root}.`);
}

function showPage(page) {
    const ids = APP.visibleIds;
    const buttons = [];
    for (let p = 0; ids.length > PAGE_SIZE && p * PAGE_SIZE < ids.length; p++) {
        buttons.push(el('button', {
            'aria-current': p === page ? 'page' : null,
            onClick: () => { setPage(p); showPage(p); },
        }, `${p * PAGE_SIZE + 1}–${Math.min((p + 1) * PAGE_SIZE, ids.length)}`));
    }
    $('pages').replaceChildren(...buttons);

    const focused = document.activeElement;
    const selection = focused && focused.id.startsWith('rename-')
        ? [focused.id, focused.selectionStart, focused.selectionEnd] : null;
    $('videos').replaceChildren(
        ...ids.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(id => renderCard(id, APP.videos[id])));
    if (selection && $(selection[0])) {
        $(selection[0]).focus();
        $(selection[0]).setSelectionRange(selection[1], selection[2]);
    }
}

// --- Enlarged chapter and player ---

const lightbox = {
    chapter: null, // [video id, chapter index] while a chapter image is shown
    returnFocus: null,

    init() {
        $('lightbox').addEventListener('click', e => {
            if (!e.target.closest('button, video')) this.close();
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                this.close();
                $('settings').open = false;
            }
            if (this.chapter && e.key === 'ArrowLeft') this.step(-1);
            if (this.chapter && e.key === 'ArrowRight') this.step(1);
        });
    },

    show(title, detail, stage, foot) {
        const box = $('lightbox');
        if (!box.classList.contains('active')) this.returnFocus = document.activeElement;
        const close = iconButton('close', 'Close', () => this.close());
        box.replaceChildren(
            el('div', { className: 'lb-head' },
                el('div', null, el('b', null, title), detail ? el('span', null, detail) : null), close),
            el('div', { className: 'lb-stage' }, ...stage),
            el('div', { className: 'lb-foot' }, foot));
        box.classList.add('active');
        close.focus();
    },

    openChapter(id, idx) {
        const video = APP.videos[id];
        const last = video.chapters.length - 1;
        this.chapter = [id, idx];
        this.show(
            chapterTitle(video, idx),
            last > 0 ? `${video.rel_path} · ${idx + 1} of ${last + 1}` : video.rel_path,
            [
                iconButton('prev', 'Previous chapter', () => this.step(-1), { disabled: idx === 0 }),
                el('img', { src: thumbUrl(id, idx), alt: '' }),
                iconButton('next', 'Next chapter', () => this.step(1), { disabled: idx === last }),
            ],
            el('button', { className: 'play', onClick: () => this.play(id, video.chapters[idx].start) },
                icon('play'), last > 0 ? 'Play from here' : 'Play'));
    },

    step(by) {
        const [id, idx] = this.chapter;
        const video = APP.videos[id];
        if (video && video.chapters[idx + by]) this.openChapter(id, idx + by);
    },

    play(id, startSec) {
        const entry = APP.videos[id];
        const start = Math.floor(startSec);
        const player = el('video', { controls: '', autoplay: '' });
        if (needsTranscode(entry)) {
            // The server starts the converted stream at the chapter
            const query = start > 0 ? `?t=${start}` : '';
            player.append(el('source', { src: `/video/${id}/transcode${query}`, type: 'video/mp4' }));
        } else {
            // No type: MKV and AVI are not declared playable by browsers that
            // do play them, so the browser has to look at the file itself.
            player.append(el('source', { src: `/video/${id}` }));
            if (start > 0) player.addEventListener('loadedmetadata', () => { player.currentTime = start; });
        }
        this.chapter = null;
        this.show(entry.rel_path, '', [player], null);
    },

    close() {
        const box = $('lightbox');
        if (!box.classList.contains('active')) return;
        this.chapter = null;
        box.classList.remove('active');
        box.replaceChildren();
        if (this.returnFocus) this.returnFocus.focus({ preventScroll: true });
    },
};

// --- Init ---

loadSettings();
initControls();
lightbox.init();
showMessage('Scanning the library…', '', true);
fetchVideos();

new EventSource('/api/events').addEventListener('message', e => {
    if (e.data === 'refresh') fetchVideos();
});
