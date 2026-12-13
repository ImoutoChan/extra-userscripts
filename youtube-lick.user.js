// ==UserScript==
// @name         youtube-lick
// @namespace    local.youtube-max
// @version      0.6.2
// @updateURL    https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/youtube-lick.user.js
// @downloadURL  https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/youtube-lick.user.js
// @description  Скачивание видео и Shorts. Лучшие доступные потоки, объединение без перекодирования в браузере.
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @run-at       document-start
// @noframes
// @inject-into  content
// @sandbox      JavaScript
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_info
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_download
// @connect      youtube.com
// @connect      www.youtube.com
// @connect      youtubei.googleapis.com
// @connect      googlevideo.com
// @connect      *.googlevideo.com
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @license      MIT
// ==/UserScript==

/* global unsafeWindow, GM_xmlhttpRequest, GM_registerMenuCommand, GM_info, GM_getValue, GM_setValue, GM_setClipboard, GM_download */
(function () {
  'use strict';

  const VERSION = '0.6.1';
  const INSTANCE = crypto.randomUUID();
  const CLIENT_PROFILES = {
    TV: { name: 'TVHTML5', version: '5.20260707', id: '7', userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1', deviceMake: 'Samsung', deviceModel: 'UKS9800', osName: 'Tizen', osVersion: '2.4.0' },
    VISIONOS: { name: 'VISIONOS', version: '1.02', id: '101', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471' },
    WEB_EMBEDDED: { name: 'WEB_EMBEDDED_PLAYER', version: '2.20260708.00.00', id: '56' },
  };
  // A literal function belongs to the userscript realm in Firefox. The global
  // window.Function constructor can create functions in the page's realm.
  const SandboxFunction = (function () {}).constructor;
  const DEPENDENCIES = {
    media: { version: '1.65.2', path: 'mediabunny@1.65.2/dist/bundles/mediabunny.cjs' },
    youtube: { version: '18.3.0', path: 'youtubei.js@18.3.0/bundle/browser.js' },
  };
  const dependencyUrls = new Set(Object.values(DEPENDENCIES).flatMap(item => [
    `https://cdn.jsdelivr.net/npm/${item.path}`, `https://unpkg.com/${item.path}`,
  ]));
  const debug = { phase: 'created', mount: 'not-started', lastError: null, lastFailure: null, lastPrepared: null, events: [], dependencies: {} };
  const MiB = 1024 * 1024;
  const MEMORY_LIMIT = 512 * MiB;
  const RANGE_CHUNK = 4 * MiB;
  const PAGE = typeof unsafeWindow === 'object' ? unsafeWindow : window;
  const liveJobs = new Map();
  const artifacts = new Set();
  const workerUrls = new Set();
  const workerPolicies = new WeakMap();
  const executableBodies = new Set();
  const executablePolicies = new WeakMap();
  let activeJob = null;
  let libraries = null;
  let libraryLoad = null;
  let booted = false, bootstrapObserver = null;
  let buttonHost, downloadButton, buttonLabel, buttonVideoId, panel, panelHost;
  let panelPlayer, panelPlayerObserver;
  let styleReference = null, styleReferenceObserver = null;
  let nativeStyle = null;
  let styleAnchor = null, referenceResizeObserver = null, releaseReferenceEvents = null;
  let appearanceScheduled = false;

  function log(level, message, detail) {
    debug.events.push({ time: new Date().toISOString(), level, message });
    if (debug.events.length > 20) debug.events.shift();
    console[level](`[youtube-lick] ${message}`, detail ?? '');
  }

  function redact(value) {
    return String(value || '').replace(/https?:\/\/[^\s'"<>]+/g, url => '[URL]' + (url.match(/:\d+:\d+$/)?.[0] || ''))
      .replace(/\b(?:SAPISIDHASH|SAPISID[13]PHASH)\s+[^\s,'";]+/g, '[AUTH]')
      .replace(/\b(Cookie|Authorization)["']?\s*:\s*(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi, '$1: [REDACTED]')
      .replace(/\b((?:__Secure-[\w-]+|SAPISID|APISID|SID|HSID|SSID|LOGIN_INFO)=)[^;\s'"}]+/g, '$1[REDACTED]').slice(0, 5000);
  }

  function setStage(job, stage) {
    job.stage = stage;
    if (job.ui) job.ui.card.dataset.stage = stage;
  }

  function failureDetails(error, job) {
    const causes = [];
    for (let cause = error.cause; cause && causes.length < 3; cause = cause.cause) {
      causes.push({ name: String(cause.name || 'Error'), message: redact(cause.message), stack: redact(cause.stack) });
    }
    return {
      name: String(error.name || 'Error'), message: redact(error.message || error),
      stack: redact(error.stack), stage: job.stage || 'unknown',
      receivedBytes: job.received || 0, quality: job.quality || null,
      container: job.container || null,
      session: job.session || null,
      solver: job.solver || error.solver || null,
      causes,
      sources: job.sources || [], attempts: job.attempts || [], probeBytes: job.probeBytes || 0,
      candidates: job.candidates || null,
      expectedVideo: job.expectedVideo || null, selectedTracks: job.selectedTracks || null,
      storage: job.storageStats ? { ...job.storageStats } : null,
    };
  }

  function recordAttempt(job, detail, error) {
    const attempts = job.attempts ||= [];
    const record = { ...detail, ...(error ? { error: redact(error.message || error), status: error.status || null } : {}) };
    if (attempts.length < 60) attempts.push(record);
    if (error && attempts.length <= 10) log('warn', 'Источник отклонён', record);
    if (error) job.lastSourceError = error;
    return record;
  }

  function sourceUrl(format) {
    if (typeof format.url === 'string') return format.url;
    const cipher = format.signature_cipher || format.signatureCipher || format.cipher;
    return cipher ? new URLSearchParams(cipher).get('url') || '' : '';
  }

  function mediaHeaders(source) {
    const profile = CLIENT_PROFILES[source];
    return { 'User-Agent': profile?.userAgent || navigator.userAgent, Origin: 'https://www.youtube.com', Referer: 'https://www.youtube.com/' };
  }

  async function resolveFormatUrl(format, player, source) {
    const original = assertAllowedUrl(sourceUrl(format));
    const cipher = format.signature_cipher || format.signatureCipher || format.cipher;
    let resolved = original;
    if (cipher || original.searchParams.has('n')) {
      try {
        const value = typeof format.decipher === 'function'
          ? await format.decipher(player)
          : await player.decipher(format.url, format.signatureCipher || format.signature_cipher, format.cipher);
        resolved = assertAllowedUrl(value);
      } catch (error) {
        // A complete URL may already have a valid server signature. Failure to
        // transform its n parameter must not prevent the real HTTP/packet probe.
        // Encrypted s signatures still require successful deciphering.
        if (cipher || error.name === 'AbortError') throw error;
        log('warn', 'Не удалось обработать n; проверяется исходная подписанная ссылка', { source, reason: redact(error.message) });
      }
    }
    // YouTube.js rewrites cver using its generic client constants. Preserve the
    // version that actually issued this signed URL, including the Samsung TV.
    const version = original.searchParams.get('cver') || CLIENT_PROFILES[source]?.version;
    if (version) resolved.searchParams.set('cver', version);
    return resolved.href;
  }

  function shortsVideoId(pathname) {
    return /^\/shorts\/([\w-]{11})\/?$/.exec(pathname)?.[1] || null;
  }

  function videoId(href = location.href) {
    const url = new URL(href);
    if (!['youtube.com', 'www.youtube.com'].includes(url.hostname)) return null;
    if (url.pathname !== '/watch') return shortsVideoId(url.pathname);
    const id = url.searchParams.get('v');
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  }

  function filename(title, id, extension = 'mkv') {
    const clean = String(title || 'YouTube').normalize('NFC')
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
      .replace(/[.\s]+$/g, '').slice(0, 140).replace(/[.\s]+$/g, '');
    return `${clean || 'YouTube'} [${id}].${extension}`;
  }

  function updateSourceMetadata(job, response = {}) {
    const data = response.videoDetails || response.basic_info || {};
    if ((data.videoId || data.id) && (data.videoId || data.id) !== job.id) return;
    const channel = data.channel || {};
    const micro = response.microformat?.playerMicroformatRenderer || {};
    const info = job.sourceMetadata ||= { videoUrl: `https://www.youtube.com/watch?v=${job.id}` };
    const name = data.author || channel.name || micro.ownerChannelName;
    if (typeof name === 'string' && name.trim()) info.channelName = name.replace(/\0/g, '').trim();
    const id = data.channelId || data.channel_id || channel.id || micro.externalChannelId;
    if (/^UC[\w-]{22}$/.test(id || '')) {
      info.channelUrl = `https://www.youtube.com/channel/${id}`;
      return;
    }
    if (info.channelUrl) return;
    try {
      const url = new URL(channel.url || micro.ownerProfileUrl, 'https://www.youtube.com');
      if (url.protocol === 'https:' && ['www.youtube.com', 'youtube.com'].includes(url.hostname) && !url.username && !url.password
        && (!url.port || url.port === '443') && /^\/(?:@[^/]+|(?:channel|user|c)\/[^/]+)\/?$/.test(url.pathname)) {
        info.channelUrl = `https://www.youtube.com${url.pathname.replace(/\/$/, '')}`;
      }
    } catch (_) { /* A missing channel URL does not invent a different author. */ }
  }

  function metadataBytes(parts) {
    const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of parts) { result.set(part, at); at += part.length; }
    return result;
  }

  function metadataUint32(value) {
    const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value); return bytes;
  }

  function metadataBox(type, ...parts) {
    return metadataBytes([metadataUint32(8 + parts.reduce((total, part) => total + part.length, 0)), Uint8Array.from(type, c => c.charCodeAt(0)), ...parts]);
  }

  function mp4ItemMetadata(fields) {
    // iTunes-compatible UTF-8 tags, nested in moov/udta/meta/ilst.
    const handler = metadataBox('hdlr', new Uint8Array(8), Uint8Array.from('mdirappl', c => c.charCodeAt(0)), new Uint8Array(9));
    const items = Object.entries(fields).filter(([, value]) => value).map(([key, value]) =>
      metadataBox(key, metadataBox('data', metadataUint32(1), metadataUint32(0), new TextEncoder().encode(value))));
    return metadataBytes([metadataUint32(0), handler, metadataBox('ilst', ...items)]);
  }

  function windowsMetadata(fields) {
    // Xtra string entries: big-endian framing and null-terminated UTF-16LE values.
    const parts = [];
    for (const [name, value] of Object.entries(fields)) {
      if (!value) continue;
      const key = new TextEncoder().encode(name), text = value + '\0';
      const bytes = new Uint8Array(18 + key.length + text.length * 2), view = new DataView(bytes.buffer);
      view.setUint32(0, bytes.length); view.setUint32(4, key.length); bytes.set(key, 8);
      const at = 8 + key.length;
      view.setUint32(at, 1); view.setUint32(at + 4, 6 + text.length * 2); view.setUint16(at + 8, 8);
      for (let i = 0; i < text.length; i++) view.setUint16(at + 10 + i * 2, text.charCodeAt(i), true);
      parts.push(bytes);
    }
    return metadataBytes(parts);
  }

  function fileMetadata(job) {
    const source = job.sourceMetadata || {};
    const videoUrl = `https://www.youtube.com/watch?v=${job.id}`;
    const title = String(job.title || 'YouTube').replace(/\0/g, '');
    const artist = source.channelName || '';
    const comment = [`Video: ${videoUrl}`, artist ? `Channel name: ${artist}` : '', source.channelUrl ? `Channel: ${source.channelUrl}` : ''].filter(Boolean).join('\n');
    const tags = { title, ...(artist ? { artist } : {}), comment };
    if (job.container === 'mp4') {
      // udta permits both standard ilst tags and Microsoft's separate Xtra atom.
      tags.raw = {
        meta: mp4ItemMetadata({ '\u00a9nam': title, '\u00a9ART': artist, '\u00a9cmt': comment }),
        Xtra: windowsMetadata({
          'WM/AuthorURL': source.channelUrl,
          // PKEY_Media_UserWebUrl is recognized by Windows under its property key.
          '{64440492-4C8B-11D1-8B70-080036B11A03} 34': videoUrl,
        }),
      };
    } else {
      tags.raw = { SOURCE: videoUrl, ...(source.channelUrl ? { ARTIST_URL: source.channelUrl } : {}) };
    }
    return tags;
  }

  function number(value) {
    const result = Number(value);
    return Number.isFinite(result) ? result : 0;
  }

  function normalize(format, resolve, source) {
    const mime = format.mime_type || format.mimeType || '';
    const track = format.audio_track || format.audioTrack;
    const hasVideo = format.has_video ?? Boolean(format.width || format.height);
    const hasAudio = format.has_audio ?? Boolean(format.audioQuality || format.audio_quality || mime.startsWith('audio/'));
    const color = format.color_info || format.colorInfo || {};
    return {
      itag: format.itag, source, resolve, mime, hasVideo, hasAudio,
      width: number(format.width), height: number(format.height), fps: number(format.fps),
      bitrate: number(format.average_bitrate || format.averageBitrate || format.bitrate),
      length: number(format.content_length || format.contentLength || (() => { try { return new URL(sourceUrl(format)).searchParams.get('clen'); } catch (_) { return 0; } })()),
      headers: mediaHeaders(source),
      channels: number(format.audio_channels || format.audioChannels),
      sampleRate: number(format.audio_sample_rate || format.audioSampleRate),
      language: format.language || track?.id?.split('.')[0] || '',
      original: Boolean(format.is_original || /original|оригинал/i.test(track?.display_name || track?.displayName || '')),
      defaultAudio: Boolean(track?.audio_is_default || track?.audioIsDefault),
      descriptive: Boolean(format.is_descriptive), drc: Boolean(format.is_drc || format.isDrc),
      hdr: /HDR|HLG|PQ|2084|b67/i.test(`${format.quality_label || format.qualityLabel || ''} ${color.transfer_characteristics || color.transferCharacteristics || ''}`),
      blocked: Boolean(format.drm_families?.length || format.drmFamilies?.length || format.drm_track_type || format.drmTrackType || format.is_type_otf || format.type === 'FORMAT_STREAM_TYPE_OTF'),
    };
  }

  function descending(keys) {
    return (a, b) => {
      for (const key of keys) {
        const difference = number(b[key]) - number(a[key]);
        if (difference) return difference;
      }
      return 0;
    };
  }

  const compareVideo = descending(['height', 'width', 'fps', 'hdr', 'bitrate']);
  const compareAudio = descending(['channels', 'bitrate', 'sampleRate']);

  function audioCandidates(formats, preferredLanguage) {
    let audio = formats.filter(f => f.hasAudio && !f.hasVideo && !f.blocked && !f.descriptive);
    const preferred = preferredLanguage && audio.filter(f => f.language === preferredLanguage);
    const original = audio.filter(f => f.original);
    const defaults = audio.filter(f => f.defaultAudio);
    if (preferred?.length) audio = preferred;
    else if (original.length) audio = original;
    else if (defaults.length) audio = defaults;
    // Keep all encodings of the selected language, not just the one marked default.
    const language = audio[0]?.language;
    if (language) audio = formats.filter(f => f.hasAudio && !f.hasVideo && !f.blocked && !f.descriptive && f.language === language);
    const uncompressedDynamics = audio.filter(f => !f.drc);
    return (uncompressedDynamics.length ? uncompressedDynamics : audio).sort(compareAudio);
  }

  function assertAllowedUrl(value) {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
        !(host === 'youtube.com' || host === 'www.youtube.com' || host === 'youtubei.googleapis.com' || host === 'googlevideo.com' || host.endsWith('.googlevideo.com'))) {
      throw new Error('Ссылка ведёт за пределы YouTube. Запрос остановлен.');
    }
    return url;
  }

  function assertDependencyUrl(value) {
    const url = new URL(value);
    if (!dependencyUrls.has(url.href.replace(/%40/gi, '@'))) throw new Error('Неизвестный адрес библиотеки.');
    return url;
  }

  function parseHeaders(raw = '') {
    const headers = new Headers();
    for (const line of raw.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon > 0) {
        try { headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim()); } catch (_) { /* Non-HTTP diagnostic line. */ }
      }
    }
    return headers;
  }

  function abortError() { return new DOMException('Загрузка отменена', 'AbortError'); }
  function checkAbort(signal) { if (signal?.aborted) throw abortError(); }

  function gmRequest(url, { method = 'GET', headers = {}, data, signal, timeout = 60000, dependency = false, anonymous, cookie, maxBytes = Infinity } = {}) {
    const validate = dependency ? assertDependencyUrl : assertAllowedUrl;
    const target = validate(url);
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      let request, settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        error ? reject(error) : resolve(result);
      };
      const cancel = () => { finish(abortError()); request?.abort(); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        request = GM_xmlhttpRequest({
          url: target.href, method, headers, data, timeout, responseType: 'arraybuffer',
          anonymous: anonymous ?? !['youtube.com', 'www.youtube.com'].includes(target.hostname), cookie,
          onprogress: event => {
            if (event.loaded > maxBytes) { finish(new Error('Сервер не поддержал ограниченный запрос диапазона.')); request?.abort(); }
          },
          onload: result => {
            try {
              validate(result.finalUrl || target.href);
              finish(null, { status: result.status, headers: parseHeaders(result.responseHeaders), bytes: new Uint8Array(result.response || new ArrayBuffer(0)), finalUrl: result.finalUrl || target.href });
            } catch (error) { finish(error); }
          },
          onerror: () => finish(new Error('Сетевая ошибка. Проверьте доступ к YouTube и разрешение запросов в менеджере скриптов.')),
          ontimeout: () => finish(new Error('YouTube слишком долго не отвечает. Повторите загрузку.')),
          onabort: () => finish(abortError()),
        });
        if (signal?.aborted) cancel();
      } catch (error) { finish(error); }
    });
  }

  function makeFetch(signal, defaults = {}) {
    return async (input, init = {}) => {
      const request = input instanceof Request ? input : null;
      const url = String(request?.url || input);
      const method = init.method || request?.method || 'GET';
      const headers = new Headers(defaults.headers);
      new Headers(request?.headers).forEach((value, key) => headers.set(key, value));
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      let data = init.body;
      let anonymous = defaults.anonymous;
      let cookie, playerRequest, usePageFetch = false;
      if (data === undefined && request && !['GET', 'HEAD'].includes(method.toUpperCase())) data = await request.clone().arrayBuffer();
      if (url.includes('/youtubei/v1/player') && typeof data !== 'string' && data != null) {
        if (typeof data.text === 'function') data = await data.text();
        else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) data = new TextDecoder().decode(data);
        else if (data instanceof ReadableStream) data = await new Response(data).text();
      }
      // Use a desktop TV client that exposes complete adaptive streams, where available.
      if (url.includes('/youtubei/v1/player') && typeof data === 'string') {
        const body = JSON.parse(data);
        const clientName = body.context?.client?.clientName;
        // All player clients must use the tab's cookie jar first. A GM request
        // cannot recreate HttpOnly cookies or Firefox container membership from
        // document.cookie, even when its SAPISID signature is valid.
        usePageFetch = typeof defaults.webFetch === 'function';
        if (clientName === 'WEB' && defaults.webContext?.client) {
          body.context = JSON.parse(JSON.stringify(defaults.webContext));
          headers.set('X-Youtube-Client-Version', body.context.client.clientVersion);
          headers.set('X-Youtube-Client-Name', '1');
          if (body.context.client.visitorData) headers.set('X-Goog-Visitor-Id', body.context.client.visitorData);
        }
        const profile = Object.values(CLIENT_PROFILES).find(item => item.name === body.context?.client?.clientName);
        if (profile) {
          const { name, version, id, ...context } = profile;
          Object.assign(body.context.client, context, { clientName: name, clientVersion: version });
          headers.set('User-Agent', profile.userAgent || navigator.userAgent);
          headers.set('X-Youtube-Client-Version', version);
          headers.set('X-Youtube-Client-Name', id);
          headers.set('Origin', 'https://www.youtube.com'); headers.set('Referer', 'https://www.youtube.com/');
          anonymous = !defaults.cookie;
          data = JSON.stringify(body);
        }
        // YouTube.js signs authenticated player requests using the cookie passed
        // to Innertube.create. Keep that signature and the actual cookies paired,
        // including for TV/VISIONOS. Never add these to media or CDN requests.
        if (defaults.cookie) {
          cookie = defaults.cookie;
          headers.set('Authorization', await sessionAuthorization(defaults.cookie, undefined, defaults.userSessionId));
          headers.set('X-Goog-AuthUser', defaults.authUser || '0');
          if (defaults.pageId) headers.set('X-Goog-PageId', defaults.pageId);
          headers.set('X-Origin', 'https://www.youtube.com');
          if (defaults.loggedIn) headers.set('X-Youtube-Bootstrap-Logged-In', 'true');
          headers.set('Origin', 'https://www.youtube.com'); headers.set('Referer', 'https://www.youtube.com/');
          anonymous = false;
        }
        data = JSON.stringify(body);
        playerRequest = { client: body.context?.client?.clientName || 'unknown', session: Boolean(defaults.cookie) || usePageFetch, signed: headers.has('Authorization'), transport: usePageFetch ? 'page' : 'manager' };
        defaults.onPlayerRequest?.(playerRequest);
      }
      if (!['youtube.com', 'www.youtube.com', 'youtubei.googleapis.com'].includes(new URL(url).hostname)) {
        cookie = undefined;
        headers.delete('Cookie'); headers.delete('Authorization');
        headers.delete('X-Goog-AuthUser'); headers.delete('X-Goog-PageId');
        headers.delete('X-Origin'); headers.delete('X-Youtube-Bootstrap-Logged-In');
      }
      const combined = signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal || init.signal || request?.signal;
      // Cookie is a dedicated GM request option, not a forbidden native XHR header.
      headers.delete('Cookie');
      let result;
      if (usePageFetch) {
        try {
          const pageHeaders = new Headers(headers);
          for (const name of ['origin', 'referer', 'user-agent', 'host', 'content-length']) pageHeaders.delete(name);
          const native = await defaults.webFetch(url, { method, headers: Object.fromEntries(pageHeaders), body: data, signal: combined, credentials: 'include' });
          const responseHeaders = new Headers();
          native.headers.forEach((value, name) => responseHeaders.set(name, value));
          result = { status: native.status, bytes: new Uint8Array(await native.arrayBuffer()), headers: responseHeaders, finalUrl: native.url || url };
        } catch (error) {
          checkAbort(combined);
          if (error.name === 'AbortError') throw error;
          playerRequest.transport = 'manager-fallback'; playerRequest.pageError = redact(error.message);
        }
      }
      if (!result) result = await gmRequest(url, { method, headers: Object.fromEntries(headers), data, signal: combined, anonymous, cookie });
      if (playerRequest) {
        playerRequest.httpStatus = result.status;
        try {
          const info = JSON.parse(new TextDecoder().decode(result.bytes));
          playerRequest.playability = info.playabilityStatus?.status || null;
          playerRequest.serverLoggedOut = info.responseContext?.mainAppWebResponseContext?.loggedOut ?? null;
        } catch (_) { /* Preserve HTTP status if the server did not return JSON. */ }
      }
      const response = new Response(method.toUpperCase() === 'HEAD' || [204, 205, 304].includes(result.status) ? null : result.bytes, {
        status: result.status, headers: result.headers,
      });
      try { Object.defineProperty(response, 'url', { value: result.finalUrl }); } catch (_) { /* Older wrapped Response implementations. */ }
      if (response.ok) defaults.onBytes?.(result.bytes.byteLength);
      return response;
    };
  }

  // The upstream browser build is a self-contained ES module. Convert its export
  // list to an object after fetching the version-pinned library on demand.
  // Only the version-pinned library is loaded here; never page-supplied text.
  function userscriptFunction(body) {
    const factory = globalThis.trustedTypes;
    if (!factory?.createPolicy) return new SandboxFunction(body);
    let policy = executablePolicies.get(factory);
    if (!policy) {
      policy = factory.createPolicy(`youtube-lick-libraries-${INSTANCE}`, {
        createScript(value) {
          if (!executableBodies.has(value)) throw new TypeError('Неизвестный код библиотеки.');
          return value;
        },
      });
      executablePolicies.set(factory, policy);
    }
    executableBodies.add(body);
    try {
      try { return new SandboxFunction(policy.createScript(body)); }
      catch (error) {
        if (!/trusted type|assignment requirements/i.test(error.message)) throw error;
        const expression = `(function(){\n${body}\n})`;
        executableBodies.add(expression);
        try { return (0, eval)(policy.createScript(expression)); }
        finally { executableBodies.delete(expression); }
      }
    }
    finally { executableBodies.delete(body); }
  }

  function loadModule(source) {
    const offset = source.lastIndexOf('\nexport {');
    const prefix = offset >= 0 ? offset + 1 : source.startsWith('export {') ? 0 : -1;
    if (prefix < 0) throw new Error('Изменился формат библиотеки YouTube.js. Требуется обновление скрипта.');
    const match = /^export\s*\{([^}]+)\}\s*;?/.exec(source.slice(prefix));
    if (!match) throw new Error('Не удалось прочитать библиотеку YouTube.js.');
    const fields = match[1].split(',').map(part => part.trim()).filter(Boolean).map(part => {
      const names = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part);
      if (!names) throw new Error('Неизвестный экспорт YouTube.js.');
      return `${JSON.stringify(names[2] || names[1])}:${names[1]}`;
    });
    const executable = source.slice(0, prefix) + source.slice(prefix + match[0].length);
    return userscriptFunction(`${executable}\nreturn {${fields.join(',')}};\n//# sourceURL=youtube-lick-youtubejs.js`)();
  }

  function solverBody(data, environment = {}) {
    if (typeof data?.output !== 'string') throw new Error('Обработчик подписи получил неверный исходный код.');
    const names = Object.keys(environment);
    if (names.some(name => !/^[A-Za-z_$][\w$]*$/.test(name))) throw new Error('Неверное имя аргумента обработчика подписи.');
    const values = names.map(name => environment[name]);
    if (values.some(value => value !== null && !['undefined', 'string', 'number', 'boolean'].includes(typeof value))) throw new Error('Неверное значение аргумента обработчика подписи.');
    return `try{const value=(function(${names.join(',')}){\n${data.output}\n})(...${JSON.stringify(values)});return JSON.stringify({ok:true,value})}catch(e){return JSON.stringify({ok:false,error:String(e.message||e),errorName:String(e.name||'Error'),errorStack:String(e.stack||'')})}`;
  }

  function solverReply(serialized) {
    const reply = parseWorkerReply(serialized);
    if (reply.ok) return reply.value;
    const error = new Error(redact(reply.error));
    error.name = reply.errorName || 'Error';
    if (reply.errorStack) error.stack = redact(reply.errorStack);
    throw error;
  }

  function decipherInWorker(data, signal, environment = {}) {
    checkAbort(signal);
    const body = solverBody(data, environment);
    return new Promise((resolve, reject) => {
      // Cross the worker boundary with primitives. Parse the reply in this
      // userscript realm instead of reading properties on a foreign object.
      // Execute the generated solver as the worker's script, not via Function:
      // blob workers inherit the page's CSP and may disallow dynamic evaluation.
      const code = `self.postMessage((function(){${body}})());\n//# sourceURL=youtube-lick-signature-worker.js`;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      workerUrls.add(url);
      let worker, timer, settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        worker?.terminate();
        workerUrls.delete(url);
        URL.revokeObjectURL(url);
        error ? reject(error) : resolve(value);
      };
      const cancel = () => finish(abortError());
      try {
        const factory = globalThis.trustedTypes;
        let workerUrl = url;
        if (factory?.createPolicy) {
          let policy = workerPolicies.get(factory);
          if (!policy) {
            policy = factory.createPolicy(`youtube-lick-worker-${INSTANCE}`, {
              createScriptURL(value) {
                if (!workerUrls.has(value)) throw new TypeError('Разрешены только собственные URL обработчика подписи.');
                return value;
              },
            });
            workerPolicies.set(factory, policy);
          }
          workerUrl = policy.createScriptURL(url);
        }
        worker = new Worker(workerUrl);
        worker.onmessage = event => {
          try {
            finish(null, solverReply(event.data));
          } catch (error) { finish(error); }
        };
        worker.onerror = event => {
          event.preventDefault();
          const error = new Error(`Не удалось запустить Worker подписи: ${redact(event.message) || 'браузер заблокировал загрузку или разбор скрипта'}`);
          error.code = 'SIGNATURE_WORKER_START';
          error.solver = { mode: 'worker', phase: 'load-or-parse', line: event.lineno || null, column: event.colno || null };
          finish(error);
        };
        timer = setTimeout(() => finish(new Error('Обработка подписи YouTube превысила 15 секунд.')), 15000);
        signal?.addEventListener('abort', cancel, { once: true });
      } catch (error) {
        const failure = new Error(redact(error.message || error), { cause: error });
        failure.code = 'SIGNATURE_WORKER_START';
        finish(failure);
      }
    });
  }

  async function decipherInFrame(data, signal, environment = {}) {
    const body = solverBody(data, environment);
    // Let the page paint and accept cancellation before this small synchronous
    // solver runs. No media processing takes place in this fallback.
    await new Promise(resolve => setTimeout(resolve, 0));
    checkAbort(signal);
    const frame = document.createElement('iframe');
    frame.hidden = true; frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1;
    (document.body || document.documentElement).append(frame);
    try {
      const scope = frame.contentWindow;
      let executable = body;
      const expression = `(function(){\n${body}\n})()`;
      let policy;
      if (scope.trustedTypes?.createPolicy) {
        policy = scope.trustedTypes.createPolicy(`youtube-lick-solver-${INSTANCE}`, {
          createScript(value) { if (value !== body && value !== expression) throw new TypeError('Неизвестный код обработчика подписи.'); return value; },
        });
        executable = policy.createScript(body);
      }
      // This fresh page realm has no userscript manager grants. Only primitive
      // arguments and a primitive JSON result cross the Firefox boundary.
      let result;
      try { result = new scope.Function(executable)(); }
      catch (error) {
        if (!policy || !/trusted type|assignment requirements/i.test(error.message)) throw error;
        result = scope.eval(policy.createScript(expression));
      }
      checkAbort(signal);
      return solverReply(result);
    } finally { frame.remove(); }
  }

  async function decipher(data, signal, environment = {}, job) {
    const stats = { mode: 'worker', sourceBytes: data?.output?.length || 0, arguments: Object.keys(environment), status: 'running' };
    if (job) job.solver = stats;
    const started = performance.now();
    try { const result = await decipherInWorker(data, signal, environment); stats.status = 'ok'; return result; }
    catch (error) {
      checkAbort(signal);
      if (error.code !== 'SIGNATURE_WORKER_START') { stats.status = 'failed'; stats.error = redact(error.message); throw error; }
      stats.mode = 'iframe'; stats.workerError = redact(error.message); stats.workerFailure = error.solver || null;
      if (job && !job.notes.includes('Worker запрещён страницей; подпись вычисляется в служебном iframe.')) job.notes.push('Worker запрещён страницей; подпись вычисляется в служебном iframe.');
      try { const result = await decipherInFrame(data, signal, environment); stats.status = 'ok'; return result; }
      catch (failure) {
        stats.status = 'failed'; stats.error = redact(failure.message);
        failure.solver = stats;
        throw failure;
      }
    } finally { stats.elapsedMs = Math.round(performance.now() - started); }
  }

  function parseWorkerReply(serialized) {
    if (typeof serialized !== 'string') throw new Error('Worker вернул неподдерживаемый ответ.');
    const reply = JSON.parse(serialized);
    if (!reply || typeof reply.ok !== 'boolean') throw new Error('Worker вернул неверный формат ответа.');
    return reply;
  }

  function loadMediaModule(source) {
    return userscriptFunction(`const module={exports:{}};const exports=module.exports;\n${source}\nreturn module.exports !== exports || Object.keys(module.exports).length ? module.exports : typeof Mediabunny !== 'undefined' ? Mediabunny : module.exports;\n//# sourceURL=youtube-lick-mediabunny.js`)();
  }

  async function loadDependency(name, signal) {
    const descriptor = DEPENDENCIES[name];
    const cacheKey = `youtube-lick:library:${name}:${descriptor.version}`;
    const evaluate = source => {
      const result = name === 'media' ? loadMediaModule(source) : loadModule(source);
      if (name === 'media' ? !result?.Input || !result?.Mp4OutputFormat || !result?.MkvOutputFormat : !result?.Innertube || !result?.Platform) {
        throw new Error('Сборка библиотеки не содержит нужных функций.');
      }
      return result;
    };
    try {
      const cached = typeof GM_getValue === 'function' && await GM_getValue(cacheKey, '');
      if (cached) {
        const result = evaluate(cached);
        debug.dependencies[name] = 'cached';
        return result;
      }
    } catch (error) { log('warn', `Не удалось прочитать кэш ${name}`, { message: error.message }); }
    let failure;
    for (const base of ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/']) {
      checkAbort(signal);
      debug.dependencies[name] = 'loading';
      try {
        const response = await gmRequest(base + descriptor.path, { signal, dependency: true, timeout: 30000 });
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        const source = new TextDecoder().decode(response.bytes);
        const result = evaluate(source);
        if (typeof GM_setValue === 'function') {
          try { await GM_setValue(cacheKey, source); } catch (_) { /* The library remains usable without persistent cache. */ }
        }
        debug.dependencies[name] = 'loaded';
        return result;
      } catch (error) { checkAbort(signal); failure = error; }
    }
    debug.dependencies[name] = 'failed';
    throw new Error(`Не удалось загрузить ${name === 'media' ? 'Mediabunny' : 'YouTube.js'}: ${failure?.message}. Проверьте разрешение запросов к CDN в Tampermonkey.`, { cause: failure });
  }

  async function getLibraries(signal) {
    if (libraries) return libraries;
    if (!libraryLoad) {
      libraryLoad = Promise.all([loadDependency('media', signal), loadDependency('youtube', signal)])
        .then(([media, youtube]) => (libraries = { media, youtube }))
        .finally(() => { libraryLoad = null; });
    }
    return libraryLoad;
  }

  function pageResponse(id) {
    const shorts = Boolean(shortsVideoId(location.pathname));
    let response = null;
    try {
      const player = shorts
        ? PAGE.document.querySelector(ACTIVE_SHORTS_SCOPE)?.querySelector('#shorts-player, #movie_player')
        : PAGE.document.getElementById('movie_player');
      const current = player?.getPlayerResponse?.();
      if (current?.videoDetails?.videoId === id) response = JSON.parse(JSON.stringify(current));
    } catch (_) { /* The active player may still be initializing. */ }
    if (response && (!shorts || response.streamingData)) return response;
    try {
      const initial = PAGE.ytInitialPlayerResponse;
      if (initial?.videoDetails?.videoId === id) return JSON.parse(JSON.stringify(initial));
    } catch (_) { /* The initial response is only available on a direct load. */ }
    return response;
  }

  function pageSession() {
    try {
      const context = JSON.parse(JSON.stringify(PAGE.ytcfg?.get?.('INNERTUBE_CONTEXT') || {}));
      return { visitorData: String(PAGE.ytcfg?.get?.('VISITOR_DATA') || context.client?.visitorData || ''), language: context.client?.hl, region: context.client?.gl };
    } catch (_) { return {}; }
  }

  function browserSession() {
    try {
      const cookie = String(document.cookie || '');
      const hasSession = /(?:^|;)\s*(?:SAPISID|__Secure-[13]PAPISID)=/.test(cookie);
      const webContext = JSON.parse(JSON.stringify(PAGE.ytcfg?.get?.('INNERTUBE_CONTEXT') || null));
      const sync = String(PAGE.ytcfg?.get?.('DATASYNC_ID') || '').split('||');
      const userSessionId = String(PAGE.ytcfg?.get?.('USER_SESSION_ID') || sync[1] || sync[0] || '');
      const pageId = String(PAGE.ytcfg?.get?.('DELEGATED_SESSION_ID') || (sync[1] ? sync[0] : '') || '');
      const samePage = ['youtube.com', 'www.youtube.com'].includes(PAGE.location.hostname);
      return {
        cookie: hasSession ? cookie : '', authUser: String(PAGE.ytcfg?.get?.('SESSION_INDEX') || '0'), pageId, userSessionId, webContext,
        loggedIn: Boolean(PAGE.ytcfg?.get?.('LOGGED_IN')),
        webFetch: samePage ? fetchInPage : null,
      };
    } catch (_) { return { cookie: '', authUser: '0', pageId: '' }; }
  }

  function fetchInPage(url, options = {}) {
    if (new URL(url).origin !== PAGE.location.origin) throw new Error('Запрос плеера должен оставаться в контексте текущей вкладки.');
    // Keep RequestInit and its headers in the native page realm. Passing a
    // userscript dictionary to a page constructor can fail at Firefox's Xrays.
    const init = new PAGE.Object();
    init.method = options.method || 'GET'; init.credentials = 'include';
    init.headers = new PAGE.Headers();
    for (const [name, value] of Object.entries(options.headers || {})) init.headers.set(name, value);
    if (options.body != null) init.body = options.body;
    if (options.signal) init.signal = options.signal;
    return PAGE.fetch(new PAGE.Request(url, init));
  }

  async function sessionAuthorization(cookie, timestamp = Math.floor(Date.now() / 1000), userSessionId = '') {
    const values = new Map(cookie.split(';').map(part => {
      const index = part.indexOf('='); return [part.slice(0, index).trim(), part.slice(index + 1)];
    }));
    const schemes = [
      ['SAPISIDHASH', values.get('SAPISID') || values.get('__Secure-3PAPISID')],
      ['SAPISID1PHASH', values.get('__Secure-1PAPISID')],
      ['SAPISID3PHASH', values.get('__Secure-3PAPISID')],
    ];
    const authorizations = [];
    for (const [scheme, sid] of schemes) {
      if (!sid) continue;
      const input = new TextEncoder().encode(`${userSessionId ? userSessionId + ' ' : ''}${timestamp} ${sid} https://www.youtube.com`);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', input));
      const hash = [...digest].map(value => value.toString(16).padStart(2, '0')).join('');
      authorizations.push(`${scheme} ${timestamp}_${hash}${userSessionId ? '_u' : ''}`);
    }
    if (!authorizations.length) throw new Error('Не найдены доступные cookies авторизации текущей вкладки.');
    return authorizations.join(' ');
  }

  async function collectFormats(job, response = pageResponse(job.id)) {
    const signal = job.controller.signal;
    setStage(job, 'libraries');
    if (!libraries) updateJob(job, 'Загрузка библиотек', 'Первый запуск может занять несколько секунд');
    const { youtube, media } = await getLibraries(signal);
    setStage(job, 'youtube-session');
    youtube.Platform.shim.eval = (data, environment) => decipher(data, signal, environment, job);
    const playerScript = [...document.scripts].map(script => script.src).find(src => /\/s\/player\/[^/]+\/.+base\.js/.test(src));
    const playerId = playerScript?.match(/\/s\/player\/([^/]+)\//)?.[1];
    const session = pageSession();
    const account = browserSession();
    job.session = { browserCookies: Boolean(account.cookie), nativeCookieJar: Boolean(account.webFetch), accountIndex: account.authUser, accountBound: Boolean(account.userSessionId), requests: [] };
    let api = null;
    try {
      api = await youtube.Innertube.create({
        fetch: makeFetch(signal, { ...account, onPlayerRequest: request => job.session.requests.push(request) }), cookie: account.cookie || undefined,
        account_index: Number(account.authUser) || 0,
        on_behalf_of_user: account.pageId || undefined,
        generate_session_locally: true, retrieve_innertube_config: false,
        visitor_data: session.visitorData || undefined, user_agent: navigator.userAgent,
        player_id: playerId, lang: session.language || 'ru', location: session.region || undefined, enable_session_cache: false,
      });
    } catch (error) { checkAbort(signal); recordAttempt(job, { step: 'youtube-session' }, error); }
    checkAbort(signal);
    const formats = [], catalog = [], manifests = new Map(), problems = [];
    job.sources = [];
    const addRaw = response => {
      if (!response || response.videoDetails?.videoId !== job.id) return;
      if (response.videoDetails?.isLive) throw new Error('Текущие прямые эфиры пока не поддерживаются. Дождитесь завершения трансляции.');
      job.title = response.videoDetails?.title || job.title;
      updateSourceMetadata(job, response);
      job.duration = number(response.videoDetails?.lengthSeconds) || job.duration;
      const data = response.streamingData;
      const rawFormats = [...(data?.adaptiveFormats || []), ...(data?.formats || [])];
      job.sources.push({ source: 'страница', status: response.playabilityStatus?.status || 'unknown', reason: redact(response.playabilityStatus?.reason), formats: rawFormats.length, linked: rawFormats.filter(sourceUrl).length, hls: Boolean(data?.hlsManifestUrl), sabr: Boolean(data?.serverAbrStreamingUrl) });
      if (data?.hlsManifestUrl) manifests.set(data.hlsManifestUrl, { url: data.hlsManifestUrl, source: 'страница', headers: mediaHeaders('страница') });
      for (const raw of rawFormats) {
        catalog.push(normalize(raw, null, 'страница'));
        if (!raw.url && !raw.signatureCipher && !raw.cipher) continue;
        formats.push(normalize(raw, () => resolveFormatUrl(raw, api?.session?.player, 'страница'), 'страница'));
      }
    };
    addRaw(response);
    setStage(job, 'youtube-player-data');
    const clients = ['WEB', 'TV', 'VISIONOS', 'WEB_EMBEDDED'];
    const results = api ? await Promise.allSettled(clients.map(client => api.getBasicInfo(job.id, { client }))) : [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'rejected') {
        const reason = redact(result.reason?.message || result.reason); problems.push(reason);
        job.sources.push({ source: clients[i], status: 'request-failed', reason });
        recordAttempt(job, { step: 'player-response', source: clients[i] }, result.reason); continue;
      }
      const info = result.value;
      if (info.basic_info?.id && info.basic_info.id !== job.id) continue;
      if (info.basic_info?.is_live) throw new Error('Текущие прямые эфиры пока не поддерживаются.');
      job.title = info.basic_info?.title || job.title;
      updateSourceMetadata(job, info);
      job.duration = number(info.basic_info?.duration) || job.duration;
      const data = info.streaming_data;
      const rawFormats = [...(data?.adaptive_formats || []), ...(data?.formats || [])];
      job.sources.push({ source: clients[i], session: account.cookie ? 'browser' : 'guest', status: info.playability_status?.status || 'unknown', reason: redact(info.playability_status?.reason), formats: rawFormats.length, linked: rawFormats.filter(sourceUrl).length, hls: Boolean(data?.hls_manifest_url), sabr: Boolean(data?.server_abr_streaming_url) });
      if (data?.hls_manifest_url) manifests.set(data.hls_manifest_url, { url: data.hls_manifest_url, source: clients[i], headers: mediaHeaders(clients[i]) });
      for (const format of rawFormats) {
        catalog.push(normalize(format, null, clients[i]));
        if (!format.url && !format.signature_cipher && !format.cipher) continue;
        formats.push(normalize(format, () => resolveFormatUrl(format, api.session.player, clients[i]), clients[i]));
      }
    }
    checkAbort(signal);
    const bestAdvertised = catalog.filter(format => format.hasVideo && !format.blocked).sort(compareVideo)[0];
    if (bestAdvertised) {
      job.expectedVideo = { height: bestAdvertised.height, width: bestAdvertised.width, fps: bestAdvertised.fps, hdr: bestAdvertised.hdr };
    }
    log('info', 'Ответы источников', job.sources);
    if (!formats.length && !manifests.size) {
      const summary = job.sources.map(item => `${item.source}: ${item.status}${item.sabr ? ', SABR' : ''}${item.reason ? ', ' + item.reason : ''}`).join('; ');
      throw new Error(`YouTube не выдал ссылок на потоки. ${summary || problems[0] || redact(job.lastSourceError?.message)}`);
    }
    return { formats, manifests: [...manifests.values()], media };
  }

  function httpError(status) { const error = new Error(`YouTube вернул HTTP ${status}.`); error.status = status; return error; }

  async function probeStream(url, format, job) {
    const signal = job.controller.signal;
    const target = assertAllowedUrl(url);
    const headers = { ...(format.headers || {}), Range: 'bytes=0-0' };
    // Googlevideo treats a query range as a separate representation. Applying
    // an HTTP Range to that slice can report its size (1), not the media size.
    target.searchParams.delete('range');
    const response = await gmRequest(target.href, { headers, signal, anonymous: true, maxBytes: 64 * 1024 });
    if (![200, 206].includes(response.status)) throw httpError(response.status);
    if (response.bytes.length !== 1) throw new Error('YouTube не вернул запрошенный начальный байт потока.');
    job.probeBytes = (job.probeBytes || 0) + response.bytes.length;
    const range = /^bytes\s+0-0\/(\d+)$/i.exec(response.headers.get('content-range') || '');
    let length = number(range?.[1]) || format.length || number(target.searchParams.get('clen'));
    if (!Number.isSafeInteger(length) || length <= 0) {
      const headUrl = new URL(url); headUrl.searchParams.delete('range');
      const head = await gmRequest(headUrl.href, { method: 'HEAD', headers: format.headers, signal, anonymous: true, maxBytes: 0 });
      if (head.status !== 200) throw httpError(head.status);
      length = number(head.headers.get('content-length'));
    }
    if (!Number.isSafeInteger(length) || length <= 0) throw new Error('Не удалось определить размер доступного потока.');
    recordAttempt(job, { step: 'stream-size', source: format.source, itag: format.itag, length, contentRange: response.headers.get('content-range'), contentType: response.headers.get('content-type'), firstByte: response.bytes[0] });
    return length;
  }

  async function rangeBytes(url, start, end, signal, onBytes = () => {}, headers = {}) {
    // end is exclusive. The HTTP range includes the final byte.
    const target = assertAllowedUrl(url);
    target.searchParams.delete('range');
    for (let attempt = 0; ; attempt++) {
      checkAbort(signal);
      try {
        const response = await gmRequest(target.href, { signal, headers: { ...headers, Range: `bytes=${start}-${end - 1}` }, anonymous: true });
        if (![200, 206].includes(response.status)) {
          throw httpError(response.status);
        }
        if (response.bytes.byteLength !== end - start) throw new Error('YouTube вернул неполный диапазон данных. Файл не будет сохранён повреждённым.');
        const range = response.headers.get('content-range');
        if (range && !range.startsWith(`bytes ${start}-${end - 1}/`)) throw new Error('YouTube вернул неверный диапазон данных.');
        onBytes(response.bytes.byteLength);
        return response.bytes;
      } catch (error) {
        if (signal.aborted || error.name === 'AbortError' || [401, 403, 404, 410, 416].includes(error.status) || attempt >= 2) throw error;
        await new Promise((resolve, reject) => {
          const cancel = () => { clearTimeout(timer); reject(abortError()); };
          const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, 500 * 2 ** attempt);
          signal.addEventListener('abort', cancel, { once: true });
        });
      }
    }
  }

  function rangeSource(media, format, url, job) {
    // Firefox's content-script ReadableStream constructor cannot read an
    // underlying-source dictionary from the userscript realm (Mozilla 1757836).
    // Extend the pinned CustomSource worker instead: feed its existing cache
    // binary chunks directly, keeping prefetch, bounded memory and cancellation.
    class BinaryRangeSource extends media.CustomSource {
      constructor() {
        super({
          getSize: () => format.length,
          read() { throw new Error('Изменился адаптер чтения Mediabunny. Требуется обновление скрипта.'); },
          maxCacheSize: 16 * MiB, prefetchProfile: 'network',
          handleUnhandledError: error => { if (!job.controller.signal.aborted && job.notes.length < 5) job.notes.push(error.message); },
        });
        if (typeof this._dispatchRead !== 'function' || typeof this._orchestrator?.supplyWorkerData !== 'function'
          || typeof this._orchestrator?.signalWorkerStoppedRunning !== 'function') {
          throw new Error('Изменился интерфейс Mediabunny. Требуется обновление скрипта.');
        }
      }
      async _runWorker(worker) {
        while (worker.currentPos < worker.targetPos && !worker.aborted) {
          checkAbort(job.controller.signal);
          const start = worker.currentPos;
          const end = Math.min(worker.targetPos, start + RANGE_CHUNK);
          const bytes = await rangeBytes(url, start, end, job.controller.signal, size => { job.received += size; }, format.headers);
          if (worker.aborted) break;
          checkAbort(job.controller.signal);
          this._dispatchRead(start, end);
          this._orchestrator.supplyWorkerData(worker, bytes);
        }
        this._orchestrator.signalWorkerStoppedRunning(worker);
      }
    }
    return new BinaryRangeSource();
  }

  async function openBest(candidates, kind, job, media) {
    setStage(job, `select-${kind}`);
    const signal = job.controller.signal;
    let failure;
    // A failed 8K link never becomes a successful 720p download silently: the
    // selected resolution is displayed as soon as a usable track is found.
    for (const format of candidates) {
      checkAbort(signal);
      updateJob(job, 'Проверка потоков', kind === 'video' ? `${format.height}p · ${format.source}` : `Звук · ${Math.round(format.bitrate / 1000)} кбит/с`);
      let input;
      try {
        const url = await format.resolve();
        checkAbort(signal);
        const target = assertAllowedUrl(url);
        if (!target.hostname.endsWith('.googlevideo.com')) throw new Error('Неизвестный сервер видеопотока.');
        format.length = await probeStream(target.href, format, job);
        input = new media.Input({ formats: media.ALL_FORMATS, source: rangeSource(media, format, target.href, job) });
        job.inputs.add(input);
        const track = await (kind === 'video' ? input.getPrimaryVideoTrack() : input.getPrimaryAudioTrack());
        if (!track || !(await track.getCodec())) throw new Error('Формат потока пока не поддерживается.');
        // Reading metadata alone may succeed for a stale URL. Verify a packet.
        if (!(await new media.EncodedPacketSink(track).getFirstPacket())) throw new Error('Поток не содержит данных.');
        recordAttempt(job, { step: 'stream-ready', source: format.source, itag: format.itag, kind });
        return { track, format, input };
      } catch (error) {
        if (input) { input.dispose(); job.inputs.delete(input); }
        checkAbort(signal);
        failure = error;
        recordAttempt(job, { step: 'stream-probe', source: format.source, itag: format.itag, kind }, error);
      }
    }
    if (failure) job.notes.push(failure.message);
    return null;
  }

  async function hlsChoices(manifests, job, media) {
    if (manifests.length) setStage(job, 'hls-playlists');
    const choices = [];
    for (const item of manifests) {
      const { url, source = 'HLS', headers } = typeof item === 'string' ? { url: item } : item;
      checkAbort(job.controller.signal);
      let input;
      try {
        input = new media.Input({
          formats: media.ALL_FORMATS,
          source: new media.UrlSource(assertAllowedUrl(url).href, {
            fetchFn: makeFetch(job.controller.signal, { headers, anonymous: true, onBytes: bytes => { job.received += bytes; } }), maxCacheSize: 16 * MiB, parallelism: 1,
          }),
        });
        job.inputs.add(input);
        const tracks = await input.getVideoTracks();
        for (const track of tracks) {
          if (await track.hasOnlyKeyPackets()) continue;
          const format = {
            height: await track.getDisplayHeight(), width: await track.getDisplayWidth(),
            fps: 0, bitrate: number(await track.getBitrate()), hdr: false, source: 'HLS',
          };
          // HLS metadata may hide a 60fps or HDR variant at the same resolution.
          // Read a short sample instead of treating all HLS variants as 30fps SDR.
          try { format.fps = (await track.computeFrameRateMetrics({ targetPacketCount: 48 })).bestGuessFrameRate; } catch (_) { /* Unknown frame rate. */ }
          try { format.hdr = ['pq', 'hlg'].includes((await track.getColorSpace()).transfer); } catch (_) { /* No color metadata. */ }
          choices.push({ track, format, input });
        }
      } catch (error) {
        if (input) { input.dispose(); job.inputs.delete(input); }
        checkAbort(job.controller.signal);
        job.notes.push(error.message);
        recordAttempt(job, { step: 'hls-playlist', source }, error);
      }
    }
    return choices.sort((a, b) => compareVideo(a.format, b.format));
  }

  async function selectTracks(collected, job) {
    const { formats, manifests, media } = collected;
    const videoFormats = formats.filter(f => f.hasVideo && !f.blocked).sort(compareVideo);
    job.candidates = { video: videoFormats.length, audio: audioCandidates(formats).length, hls: manifests.length, blocked: formats.filter(f => f.blocked).length, unknownSize: formats.filter(f => !f.length).length };
    const direct = await openBest(videoFormats, 'video', job, media);
    updateJob(job, 'Выбор качества', 'Сравнение доступных видео и аудиодорожек');
    const hls = await hlsChoices(manifests, job, media);
    let video = direct;
    for (const candidate of hls) {
      if (video && compareVideo(candidate.format, video.format) >= 0) break;
      try {
        if (!(await new media.EncodedPacketSink(candidate.track).getFirstPacket())) continue;
        video = candidate;
        break;
      } catch (error) { checkAbort(job.controller.signal); job.notes.push(error.message); }
    }
    if (!video) {
      setStage(job, 'select-video');
      const detail = job.lastSourceError ? redact(job.lastSourceError.message) : 'Источники не выдали подходящих ссылок.';
      const denied = (job.sources || []).filter(source => source.status === 'LOGIN_REQUIRED');
      const sessionDetail = denied.length ? ` YouTube требует подтверждение сессии: ${denied.map(source => `${source.source}: ${source.reason || source.status}`).join('; ')}.` : '';
      throw new Error(`Рабочий видеопоток не найден. ${detail}${sessionDetail}`, { cause: job.lastSourceError });
    }
    if (job.expectedVideo && descending(['height', 'width', 'fps', 'hdr'])(video.format, job.expectedVideo) > 0) {
      setStage(job, 'quality-unavailable');
      const denied = (job.sources || []).filter(source => source.status === 'LOGIN_REQUIRED').map(source => source.source);
      const reason = denied.length ? ` YouTube отклонил сессию для ${denied.join(', ')}.` : '';
      throw new Error(`YouTube указывает качество ${job.expectedVideo.height}p, но скачать удалось бы только ${video.format.height}p.${reason} Пониженное качество автоматически не сохраняется.`, { cause: job.lastSourceError });
    }
    const audio = await openBest(audioCandidates(formats), 'audio', job, media);
    let audioTrack = audio?.track;
    if (!audioTrack) audioTrack = await bestPairableAudio(video.track, job, media);
    if (!audioTrack && video.input) audioTrack = await video.input.getPrimaryAudioTrack();
    // A separate best-resolution video can still use audio from an HLS client.
    if (!audioTrack) {
      for (const candidate of hls) {
        try { audioTrack = await bestPairableAudio(candidate.track, job, media); } catch (error) { checkAbort(job.controller.signal); job.notes.push(error.message); }
        if (audioTrack) break;
      }
    }
    if (!audioTrack) throw new Error('Не найдена доступная аудиодорожка. Видео без звука сохраняться не будет.');
    const audioCodec = await audioTrack.getCodec();
    if (!audioCodec) throw new Error('Кодек звука пока не поддерживается.');
    job.quality = `${video.format.height}p${video.format.fps > 30 ? Math.round(video.format.fps) : ''}${video.format.hdr ? ' HDR' : ''} · ${audioCodec.toUpperCase()}`;
    job.selectedTracks = {
      video: { source: video.format.source, itag: video.format.itag, height: video.format.height, fps: video.format.fps },
      audio: { source: audio?.format.source || video.format.source, itag: audio?.format.itag || null, codec: audioCodec },
    };
    log('info', 'Выбраны дорожки', job.selectedTracks);
    job.estimate = video.format.length && audio?.format.length ? video.format.length + audio.format.length : 0;
    const needed = new Set([video.input, audio?.input, audioTrack.input]);
    for (const input of job.inputs) if (!needed.has(input)) { input.dispose(); job.inputs.delete(input); }
    return { video: video.track, audio: audioTrack };
  }

  async function chooseOutputFormat(media, tracks, job) {
    setStage(job, 'select-container');
    const [videoCodec, audioCodec] = await Promise.all([tracks.video.getCodec(), tracks.audio.getCodec()]);
    checkAbort(job.controller.signal);
    const supportsTracks = format => format.getSupportedVideoCodecs().includes(videoCodec)
      && format.getSupportedAudioCodecs().includes(audioCodec);
    // Choose only the container, after quality selection. Never substitute a
    // lower-quality track or ask the browser to decode/encode for MP4 support.
    // Explicit false also avoids BufferTarget's in-memory fast-start buffering.
    let format = new media.Mp4OutputFormat({ fastStart: false, metadataFormat: 'udta' });
    if (!supportsTracks(format)) format = new media.MkvOutputFormat();
    if (!supportsTracks(format)) throw new Error(`Не поддерживается сохранение выбранных дорожек: ${videoCodec} + ${audioCodec}.`);
    job.container = format.fileExtension.slice(1);
    job.mimeType = format.mimeType;
    job.name = filename(job.title, job.id, job.container);
    return format;
  }

  async function bestPairableAudio(video, job, media) {
    if (!video.getPairableAudioTracks) return video.getPrimaryPairableAudioTrack();
    const tracks = await video.getPairableAudioTracks();
    const ranked = [];
    for (const track of tracks) {
      checkAbort(job.controller.signal);
      try {
        const disposition = await track.getDisposition();
        if (disposition.commentary || disposition.descriptions) continue;
        const name = await track.getName();
        const language = await track.getLanguageCode();
        const channels = await track.getNumberOfChannels();
        const sink = new media.EncodedPacketSink(track);
        let packet = await sink.getFirstPacket(), bytes = 0, end = 0;
        const start = packet?.timestamp || 0;
        // BANDWIDTH in muxed HLS includes video. Estimate audio bitrate from
        // audio packets so a high-resolution video cannot bias this choice.
        for (let count = 0; packet && count < 48; count++) {
          bytes += packet.data.byteLength;
          end = Math.max(end, packet.timestamp + packet.duration);
          packet = await sink.getNextPacket(packet);
        }
        if (bytes) ranked.push({ track, channels, language, bitrate: bytes * 8 / Math.max(0.001, end - start), original: /original|оригинал/i.test(name || ''), primary: Boolean(disposition.primary) });
      } catch (error) { checkAbort(job.controller.signal); job.notes.push(error.message); }
    }
    const preferred = ranked.find(item => item.original) || ranked.find(item => item.primary) || ranked[0];
    return ranked.filter(item => item.language === preferred?.language).sort(compareAudio)[0]?.track || null;
  }

  function createFileTarget(media, nativeFile, job) {
    const stats = job.storageStats = { backend: 'opfs', adapter: 'binary-target', writes: 0, writtenBytes: 0, fileSize: 0, closed: false, aborted: false, operation: 'created', bufferedBytes: 0, pendingWrites: 0 };
    if (typeof media.Target !== 'function') throw new Error('Mediabunny не экспортирует базовый Target для записи файла.');
    let abortPromise = null;
    const abortNative = () => {
      if (stats.closed || stats.aborted) return Promise.resolve();
      return abortPromise ||= Promise.resolve().then(() => nativeFile.abort()).catch(() => {}).finally(() => { stats.aborted = true; });
    };
    const fileError = (operation, error) => {
      stats.operation = operation; stats.error = redact(error.message || error);
      const failure = new Error(`Не удалось ${operation === 'close' ? 'закрыть' : 'записать'} временный файл: ${stats.error}`, { cause: error });
      failure.name = error.name || 'Error';
      return failure;
    };
    // Extend the pinned library's own Target class. No native WritableStream
    // instance or userscript dictionary is passed through another realm.
    class BinaryFileTarget extends media.Target {
      constructor() {
        super();
        this.parts = []; this.partSize = 0; this.partStart = 0;
        this.writeChain = Promise.resolve(); this.writeError = null; this.stopped = false;
      }
      _start() { stats.operation = 'ready'; }
      _write(data, position) {
        if (this.stopped) throw abortError();
        if (this.writeError) throw this.writeError;
        checkAbort(job.controller.signal);
        if (!ArrayBuffer.isView(data) || !Number.isSafeInteger(position) || position < 0) throw new TypeError('Некорректные бинарные данные или позиция файла.');
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        let offset = 0;
        while (offset < bytes.byteLength) {
          const cursor = position + offset;
          if (this.partSize && this.partStart + this.partSize !== cursor) this.queueBlock();
          if (!this.partSize) this.partStart = cursor;
          const length = Math.min(4 * MiB - this.partSize, bytes.byteLength - offset);
          this.parts.push(bytes.slice(offset, offset + length));
          this.partSize += length; offset += length; stats.bufferedBytes = this.partSize;
          if (this.partSize === 4 * MiB) this.queueBlock();
        }
        this._dispatchWrite?.(position, position + bytes.byteLength);
      }
      queueBlock() {
        if (!this.partSize) return;
        const position = this.partStart;
        const blob = new Blob(this.parts, { type: 'application/octet-stream' });
        this.parts = []; this.partSize = 0; stats.bufferedBytes = 0; stats.pendingWrites++;
        this.writeChain = this.writeChain.then(async () => {
          if (this.stopped) return;
          try {
            checkAbort(job.controller.signal);
            stats.operation = 'seek'; await nativeFile.seek(position);
            stats.operation = 'write'; await nativeFile.write(blob);
            stats.writes++; stats.writtenBytes += blob.size;
            stats.fileSize = Math.max(stats.fileSize, position + blob.size);
          } catch (error) {
            const operation = stats.operation;
            await abortNative(); throw fileError(operation, error);
          }
        }).catch(error => { this.writeError ||= error; throw error; }).finally(() => { stats.pendingWrites--; });
        // _write is synchronous; _flush supplies backpressure and rethrows any
        // error. Handle the background promise until the muxer next awaits it.
        this.writeChain.catch(() => {});
      }
      async _flush() {
        await this.writeChain;
        if (this.writeError) throw this.writeError;
      }
      async _finalize() {
        this.queueBlock();
        await this._flush();
        if (job.controller.signal.aborted) { await this._close(); throw abortError(); }
        stats.operation = 'close';
        try { await nativeFile.close(); stats.closed = true; stats.operation = 'closed'; }
        catch (error) { await abortNative(); throw fileError('close', error); }
      }
      async _close() {
        if (stats.closed) return;
        this.stopped = true; this.parts = []; this.partSize = 0; stats.bufferedBytes = 0;
        await abortNative(); await this.writeChain.catch(() => {});
      }
    }
    const target = new BinaryFileTarget();
    return { target, abort: () => target._close(), stats };
  }

  async function outputStorage(media, job) {
    setStage(job, 'temporary-storage');
    const signal = job.controller.signal;
    let directory, handle, entry, writable;
    let setupStep = 'availability';
    try {
      if (!navigator.storage?.getDirectory) throw new Error('OPFS недоступно');
      setupStep = 'estimate';
      const estimate = await navigator.storage.estimate();
      if (job.estimate && estimate.quota && estimate.quota - estimate.usage < job.estimate * 1.1) {
        throw new DOMException('Недостаточно места во временном хранилище браузера.', 'QuotaExceededError');
      }
      setupStep = 'root-directory';
      const root = await navigator.storage.getDirectory();
      setupStep = 'download-directory';
      directory = await root.getDirectoryHandle('youtube-max', { create: true });
      entry = `ytmax-${Date.now()}-${crypto.randomUUID()}.${job.container || 'mkv'}`;
      setupStep = 'file-handle';
      handle = await directory.getFileHandle(entry, { create: true });
      setupStep = 'native-writer';
      writable = await handle.createWritable();
      if (signal.aborted) { await writable.abort(); throw abortError(); }
      checkAbort(signal);
      setupStep = 'target-adapter';
      const fileTarget = createFileTarget(media, writable, job);
      return {
        target: fileTarget.target,
        blob: async () => {
          if (!fileTarget.stats.closed) throw new Error('Временный файл ещё не закрыт для сохранения.');
          const file = await handle.getFile();
          return file.slice(0, file.size, job.mimeType || 'video/x-matroska');
        },
        cleanup: async () => { await fileTarget.abort(); await directory.removeEntry(entry).catch(() => {}); },
      };
    } catch (error) {
      const setupFailure = { step: setupStep, name: error.name || 'Error', message: redact(error.message || error), stack: redact(error.stack) };
      job.storageStats ||= { backend: 'opfs', writes: 0, writtenBytes: 0, fileSize: 0 };
      job.storageStats.setupFailure = setupFailure;
      log('warn', 'Не удалось подготовить файловую запись', setupFailure);
      if (writable) { try { await writable.abort(); } catch (_) { /* Already closed or aborted. */ } }
      if (directory && entry) await directory.removeEntry(entry).catch(() => {});
      checkAbort(signal);
      if (error.name === 'QuotaExceededError') throw error;
      if (job.estimate > MEMORY_LIMIT * 0.85) {
        throw new Error(`Не удалось подготовить запись файла (${setupStep}): ${setupFailure.name}: ${setupFailure.message}`, { cause: error });
      }
      job.notes.push(`Файл собирается в памяти (до 512 МиБ). Причина резервного режима: ${setupFailure.message}`);
      job.storageStats = { backend: 'memory', writtenBytes: 0, fileSize: 0, setupFailure };
      const target = new media.BufferTarget();
      const originalWrite = target._write.bind(target);
      target._write = (data, position) => {
        if (position + data.byteLength > MEMORY_LIMIT) throw new Error('Достигнут предел сборки в памяти: 512 МиБ.');
        return originalWrite(data, position);
      };
      target.onwrite = (start, end) => {
        if (end > MEMORY_LIMIT) throw new Error('Достигнут предел сборки в памяти: 512 МиБ.');
        job.storageStats.writtenBytes += end - start; job.storageStats.fileSize = Math.max(job.storageStats.fileSize, end);
      };
      return { target, blob: async () => new Blob([target.buffer], { type: job.mimeType || 'video/x-matroska' }), cleanup: async () => {} };
    }
  }

  async function copyPackets(media, output, tracks, job) {
    setStage(job, 'mux-tracks');
    const signal = job.controller.signal;
    const videoCodec = await tracks.video.getCodec();
    const audioCodec = await tracks.audio.getCodec();
    const videoSource = new media.EncodedVideoPacketSource(videoCodec);
    const audioSource = new media.EncodedAudioPacketSource(audioCodec);
    output.addVideoTrack(videoSource, { rotation: await tracks.video.getRotation() });
    const language = await tracks.audio.getLanguageCode();
    output.addAudioTrack(audioSource, language ? { languageCode: language } : {});
    const configs = await Promise.all([tracks.video.getDecoderConfig(), tracks.audio.getDecoderConfig()]);
    if (!configs[0] || !configs[1]) throw new Error('Не удалось прочитать параметры исходных потоков.');
    const streams = [tracks.video, tracks.audio].map(track => new media.EncodedPacketSink(track));
    const packets = await Promise.all(streams.map(sink => sink.getFirstPacket()));
    if (packets.some(packet => !packet)) throw new Error('Один из потоков пуст.');
    const sources = [videoSource, audioSource];
    const first = [true, true], timestamps = [0, 0], counts = [0, 0];
    await output.start();
    let lastPaint = 0;
    while (packets[0] || packets[1]) {
      checkAbort(signal);
      // Keep the tracks close in time; feeding all video first can make a muxer
      // buffer an entire movie while it waits for audio.
      const index = !packets[0] ? 1 : !packets[1] ? 0 : packets[0].timestamp <= packets[1].timestamp ? 0 : 1;
      const packet = packets[index];
      await sources[index].add(packet, first[index] ? { decoderConfig: configs[index] } : undefined);
      first[index] = false;
      counts[index]++;
      timestamps[index] = Math.max(timestamps[index], packet.timestamp + packet.duration);
      packets[index] = await streams[index].getNextPacket(packet);
      if (!packets[index]) sources[index].close();
      const now = performance.now();
      if (now - lastPaint > 150) {
        const duration = job.duration || Math.max(...timestamps, 1);
        job.progress = Math.min(99, Math.floor(Math.min(...timestamps) / duration * 100));
        updateJob(job, `Скачивание · ${job.progress}%`, `${job.quality} · ${humanBytes(job.received)}`);
        lastPaint = now;
        // Give Firefox a chance to paint and process the cancel button.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    if (counts.some(count => count === 0)) throw new Error('Не удалось получить видео и звук целиком.');
    const expected = job.duration;
    if (expected > 10 && timestamps.some(end => end < expected - Math.max(3, Math.min(10, expected * 0.001)))) {
      throw new Error('Один из потоков завершился раньше конца ролика. Неполный файл не будет предложен для сохранения.');
    }
    updateJob(job, 'Завершение файла', job.quality);
    setStage(job, 'finalize-file');
    await output.finalize();
  }

  function humanBytes(value) {
    if (value >= 1024 * MiB) return `${(value / (1024 * MiB)).toFixed(2)} ГиБ`;
    return `${(value / MiB).toFixed(1)} МиБ`;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function downloadIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24'); svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', 'M11 3h2v10.17l3.59-3.58L18 11l-6 6-6-6 1.41-1.41L11 13.17V3ZM5 19h14v2H5v-2Z');
    path.setAttribute('fill', 'currentColor');
    svg.append(path);
    return svg;
  }

  function rgba(value) {
    const color = String(value || '').trim();
    if (color === 'transparent') return [0, 0, 0, 0];
    if (/^#[\da-f]{3,8}$/i.test(color)) {
      let hex = color.slice(1);
      if (hex.length === 3 || hex.length === 4) hex = [...hex].map(c => c + c).join('');
      if (hex.length === 6 || hex.length === 8) return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1];
    }
    const match = /^rgba?\(([^)]+)\)$/i.exec(color);
    if (!match) return null;
    const parts = match[1].split(/[,\s/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const channel = text => parseFloat(text) * (text.endsWith('%') ? 2.55 : 1);
    const result = parts.slice(0, 3).map(channel);
    result.push(parts[3] === undefined ? 1 : parseFloat(parts[3]) / (parts[3].endsWith('%') ? 100 : 1));
    return result.every(Number.isFinite) ? result : null;
  }

  function composite(color, background) {
    const front = rgba(color) || [0, 0, 0, 1];
    const back = rgba(background) || [255, 255, 255, 1];
    return front.slice(0, 3).map((channel, i) => channel * front[3] + back[i] * (1 - front[3]));
  }

  function contrastRatio(foreground, background, canvas = '#fff') {
    const luminance = channels => channels.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
    const back = composite(background, canvas);
    const resolved = `rgb(${back.join(',')})`;
    const a = luminance(composite(foreground, resolved));
    const b = luminance(back);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  function contrastingText(background, canvas = '#fff') {
    return contrastRatio('#0f0f0f', background, canvas) >= contrastRatio('#fff', background, canvas) ? '#0f0f0f' : '#fff';
  }

  function palette() {
    const site = document.querySelector('ytd-app') || document.body || document.documentElement;
    const style = getComputedStyle(site);
    const variable = name => style.getPropertyValue(name).trim();
    const base = variable('--yt-spec-base-background');
    const baseRgb = rgba(base);
    const textRgb = rgba(variable('--yt-spec-text-primary'));
    const dark = document.documentElement.hasAttribute('dark') || (baseRgb ? baseRgb[0] + baseRgb[1] + baseRgb[2] < 384 : textRgb ? textRgb[0] + textRgb[1] + textRgb[2] > 384 : matchMedia('(prefers-color-scheme: dark)').matches);
    const background = variable('--yt-spec-menu-background') || (dark ? '#212121' : '#fff');
    let text = variable('--yt-spec-text-primary') || (dark ? '#f1f1f1' : '#0f0f0f');
    if (contrastRatio(text, background) < 4.5) text = contrastingText(background);
    let muted = variable('--yt-spec-text-secondary') || (dark ? '#aaa' : '#606060');
    if (contrastRatio(muted, background) < 4.5) muted = text;
    const actionBg = variable('--yt-spec-badge-chip-background') || (dark ? '#353535' : '#eee');
    const actionText = contrastRatio(text, actionBg, background) >= 4.5 ? text : contrastingText(actionBg, background);
    return {
      dark, background, text, muted, actionBg, actionText,
      primaryBg: text, primaryText: contrastingText(text, background),
      border: dark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.14)',
      error: dark ? '#ff7676' : '#b00020',
      hover: variable('--yt-spec-button-chip-background-hover') || (dark ? '#494949' : '#ddd'),
    };
  }

  function setVariables(node, values) {
    if (!node) return;
    for (const [name, value] of Object.entries(values)) if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value);
  }

  function syncPanelTheme() {
    const colors = palette();
    const values = {
      '--yl-color-scheme': colors.dark ? 'dark' : 'light', '--yl-panel-bg': colors.background,
      '--yl-text': colors.text, '--yl-muted': colors.muted, '--yl-action-bg': colors.actionBg,
      '--yl-action-text': colors.actionText, '--yl-primary-bg': colors.primaryBg,
      '--yl-primary-text': colors.primaryText, '--yl-border': colors.border, '--yl-error': colors.error,
    };
    setVariables(panelHost, values); setVariables(buttonHost, values);
    return colors;
  }

  function requestAppearanceSync() {
    if (appearanceScheduled) return;
    appearanceScheduled = true;
    requestAnimationFrame(() => { appearanceScheduled = false; syncNativeAppearance(); });
  }

  function findStyleReference(anchor) {
    if (!anchor) return null;
    const buttons = [...anchor.row.querySelectorAll('button, a[role="button"]')]
      .filter(node => visible(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true');
    // Prefer a neutral action to the right, so a selected like does not turn
    // the download button into a selected-state control.
    return buttons.find(node => !anchor.like.contains(node) && Boolean(anchor.like.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
      || anchor.like.querySelector('button') || buttons[0] || anchor.like;
  }

  function syncNativeAppearance(anchor = styleAnchor) {
    const colors = syncPanelTheme();
    if (!buttonHost?.isConnected) return;
    const sameAnchor = anchor?.row === styleAnchor?.row && anchor?.like === styleAnchor?.like;
    if (anchor) styleAnchor = anchor;
    const reference = sameAnchor && styleReference?.isConnected && anchor?.row.contains(styleReference) ? styleReference : findStyleReference(anchor);
    if (!reference) return;
    if (reference !== styleReference) {
      styleReferenceObserver?.disconnect(); referenceResizeObserver?.disconnect(); releaseReferenceEvents?.();
      styleReference = reference; nativeStyle = null;
      styleReferenceObserver = new MutationObserver(requestAppearanceSync);
      for (let node = reference; node; node = node.parentElement) {
        styleReferenceObserver.observe(node, { attributes: true, attributeFilter: ['class', 'style', 'dark', 'hidden'] });
      }
      if (typeof ResizeObserver === 'function') {
        referenceResizeObserver = new ResizeObserver(requestAppearanceSync); referenceResizeObserver.observe(reference);
      }
      for (const event of ['pointerenter', 'pointerleave', 'pointerdown', 'pointerup', 'focus', 'blur']) reference.addEventListener(event, requestAppearanceSync);
      releaseReferenceEvents = () => {
        for (const event of ['pointerenter', 'pointerleave', 'pointerdown', 'pointerup', 'focus', 'blur']) reference.removeEventListener(event, requestAppearanceSync);
      };
    }
    const style = getComputedStyle(reference);
    const shorts = anchor.strategy === 'shorts-actions';
    const rowStyle = getComputedStyle(anchor.row);
    const gap = parseFloat(shorts ? rowStyle.rowGap : rowStyle.columnGap) || 0;
    const margin = gap > 0 ? '0px' : '8px';
    const inlineMargin = shorts ? '0px' : margin;
    const blockMargin = shorts ? margin : '0px';
    if (buttonHost.style.marginInlineEnd !== inlineMargin) buttonHost.style.marginInlineEnd = inlineMargin;
    if (buttonHost.style.marginBlockEnd !== blockMargin) buttonHost.style.marginBlockEnd = blockMargin;
    let background = style.backgroundColor;
    for (let node = reference.parentElement; (rgba(background)?.[3] || 0) === 0 && node && node !== anchor?.row; node = node.parentElement) background = getComputedStyle(node).backgroundColor;
    if ((rgba(background)?.[3] || 0) === 0) background = colors.actionBg;
    if (reference.matches(':hover, :active') && nativeStyle) {
      setVariables(buttonHost, { [reference.matches(':active') ? '--yl-native-active' : '--yl-native-hover']: background });
      return;
    }
    const height = reference.getBoundingClientRect().height || parseFloat(style.height) || 36;
    // A fallback reference can be one half of the like/dislike control. Its
    // squared inner corners belong to the group, not to a standalone button.
    const cornerRadii = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius]
      .flatMap(corner => corner.split(/\s+/).map(value => value.includes('%') ? height * parseFloat(value) / 100 : parseFloat(value)))
      .filter(Number.isFinite);
    const radius = `${Math.min(height / 2, Math.max(...cornerRadii, 0) || height / 2)}px`;
    nativeStyle = {
      '--yl-native-bg': background, '--yl-native-color': style.color || colors.text,
      '--yl-native-height': `${height}px`, '--yl-native-radius': radius,
      '--yl-native-border': `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`,
      '--yl-native-font': style.fontFamily,
      '--yl-native-font-size': parseFloat(style.fontSize) >= 10 ? style.fontSize : '14px',
      '--yl-native-weight': style.fontWeight, '--yl-native-line-height': style.lineHeight,
      '--yl-native-spacing': style.letterSpacing, '--yl-native-shadow': style.boxShadow,
      '--yl-native-hover': colors.hover, '--yl-native-active': colors.hover,
    };
    setVariables(buttonHost, nativeStyle);
  }

  const theme = `
    :host { color:var(--yl-text,#0f0f0f); font-family:Roboto,Arial,sans-serif; color-scheme:var(--yl-color-scheme,light); }
    :host(#ytmax-downloads[data-yl-fullscreen]) { display:none !important; }
    :host(#ytmax-download)::before,:host(#ytmax-download)::after { content:none !important; display:none !important; }
    button,a { font:inherit; } button { cursor:pointer; } button:focus-visible,a:focus-visible { outline:2px solid #3ea6ff; outline-offset:3px; }
    .pill { appearance:none; display:inline-flex; align-items:center; justify-content:center; gap:6px; height:var(--yl-native-height,36px); min-width:36px; box-sizing:border-box; padding:0 16px 0 12px; border:var(--yl-native-border,0); border-radius:var(--yl-native-radius,18px); white-space:nowrap; text-decoration:none; background:var(--yl-native-bg,rgba(0,0,0,.05)); color:var(--yl-native-color,#0f0f0f); font-family:var(--yl-native-font,Roboto,Arial,sans-serif); font-size:var(--yl-native-font-size,14px); font-weight:var(--yl-native-weight,500); line-height:var(--yl-native-line-height,20px); letter-spacing:var(--yl-native-spacing,normal); box-shadow:var(--yl-native-shadow,none); }
    :host([data-yl-shorts]) .pill { width:var(--yl-native-height,48px); padding:0; }
    :host([data-yl-shorts]) .pill span, .shorts-label { display:none; }
    :host([data-yl-shorts]) .shorts-label { display:block; margin-block-start:4px; color:var(--yl-native-color,var(--yl-text,#0f0f0f)); font:400 12px/18px var(--yl-native-font,Roboto,Arial,sans-serif); text-align:center; white-space:nowrap; cursor:pointer; }
    .pill:hover { background:var(--yl-native-hover,rgba(0,0,0,.1)); }
    .pill:active { background:var(--yl-native-active,var(--yl-native-hover,rgba(0,0,0,.15))); }
    .panel { display:flex; flex-direction:column; gap:12px; width:min(380px,calc(100vw - 32px)); max-height:70vh; overflow:auto; }
    .card { background:var(--yl-panel-bg,#fff); color:var(--yl-text,#0f0f0f); border:1px solid var(--yl-border,rgba(0,0,0,.12)); border-radius:16px; padding:18px; box-shadow:0 6px 28px #0003; font-size:14px; line-height:1.5; }
    .heading { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; font-size:15px; font-weight:600; }
    .title { margin:8px 0; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .detail { color:var(--yl-muted,#606060); font-size:13px; overflow-wrap:anywhere; }
    progress { width:100%; height:4px; margin:12px 0; accent-color:#f03; }
    .actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:12px; }
    .action { display:inline-flex; justify-content:center; align-items:center; min-height:32px; padding:0 14px; border:0; border-radius:16px; text-decoration:none; font-size:13px; font-weight:500; color:var(--yl-action-text,#0f0f0f); background:var(--yl-action-bg,#eee); }
    .primary { background:var(--yl-primary-bg,#0f0f0f); color:var(--yl-primary-text,#fff); }
    .close { border:0; background:transparent; color:inherit; font-size:22px; line-height:20px; padding:0 2px; }
    .error { color:var(--yl-error,#c00); }
    textarea { background:var(--yl-panel-bg,#fff); color:var(--yl-text,#0f0f0f); border:1px solid var(--yl-border,#ccc); border-radius:6px; }
  `;

  function syncPanelVisibility() {
    if (!panelHost) return;
    const player = document.getElementById('movie_player');
    if (player !== panelPlayer) {
      panelPlayerObserver?.disconnect(); panelPlayer = player;
      if (player) {
        panelPlayerObserver ||= new MutationObserver(syncPanelVisibility);
        panelPlayerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
      }
    }
    const fullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement
      || player?.classList.contains('ytp-fullscreen') || document.querySelector('ytd-watch-flexy[fullscreen]'));
    if (panelHost.hasAttribute('data-yl-fullscreen') !== fullscreen) panelHost.toggleAttribute('data-yl-fullscreen', fullscreen);
  }

  function ensurePanel() {
    if (panel) { syncPanelVisibility(); return panel; }
    const host = panelHost = element('div');
    host.id = 'ytmax-downloads';
    Object.assign(host.style, { position: 'fixed', right: '20px', bottom: '20px', zIndex: '2147483647' });
    const root = host.attachShadow({ mode: 'open' });
    const style = element('style'); style.textContent = theme;
    panel = element('div', '', 'panel');
    panel.setAttribute('aria-label', 'Загрузки youtube-lick');
    root.append(style, panel);
    document.documentElement.append(host);
    for (const event of ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'yt-navigate-finish']) {
      document.addEventListener(event, syncPanelVisibility);
    }
    new MutationObserver(syncPanelVisibility).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['fullscreen'] });
    window.addEventListener('resize', syncPanelVisibility, { passive: true });
    syncPanelVisibility();
    syncPanelTheme();
    return panel;
  }

  function createCard(job) {
    const card = element('section', '', 'card');
    const header = element('div', '', 'heading');
    const status = element('span', 'Подготовка');
    status.setAttribute('role', 'status');
    const close = element('button', '×', 'close');
    close.type = 'button'; close.title = 'Закрыть и очистить временный файл';
    close.setAttribute('aria-label', close.title);
    close.onclick = () => {
      if (job.saveState === 'saving' || job.saveState === 'handed-off') {
        // Closing the card must not invalidate a download still owned by Firefox.
        dismissCard(job); return;
      }
      if (activeJob === job) { job.controller.abort(); return; }
      clearTimeout(job.dismissTimer);
      void disposeArtifact(job);
      if (liveJobs.get(job.id) === job) liveJobs.delete(job.id);
      card.remove(); renderButton();
    };
    header.append(status, close);
    const title = element('div', job.title, 'title');
    const detail = element('div', '', 'detail');
    const progress = element('progress'); progress.max = 100;
    const actions = element('div', '', 'actions');
    const cancel = element('button', 'Отмена', 'action');
    cancel.type = 'button'; cancel.onclick = () => job.controller.abort();
    actions.append(cancel);
    card.append(header, title, detail, progress, actions);
    ensurePanel().prepend(card);
    job.ui = { card, status, title, detail, progress, actions, cancel, close };
  }

  function updateJob(job, status, detail) {
    job.status = status;
    if (!job.ui) return;
    job.ui.status.textContent = status;
    job.ui.title.textContent = job.title;
    job.ui.detail.textContent = detail || '';
    job.ui.detail.title = job.notes.join('\n');
    if (job.progress != null) job.ui.progress.value = job.progress;
    renderButton();
  }

  function disposeArtifact(job) {
    if (job.disposal) return job.disposal;
    job.disposal = (async () => {
      if (job.objectUrl) { URL.revokeObjectURL(job.objectUrl); job.objectUrl = null; }
      try { if (job.storage) await job.storage.cleanup(); }
      finally {
        job.storage = null; job.output = null;
        job.releaseStorageLease?.(); job.releaseStorageLease = null;
        artifacts.delete(job);
      }
    })();
    return job.disposal;
  }

  function storageLease(signal) {
    if (!navigator.locks) return Promise.resolve(() => {});
    return new Promise((resolve, reject) => {
      navigator.locks.request('youtube-max-files', { mode: 'shared', signal },
        () => new Promise(release => resolve(release))).catch(reject);
    });
  }

  function dismissCard(job) {
    clearTimeout(job.dismissTimer);
    if (job.saveState === 'saved') job.ui.card.remove();
    else job.ui.card.hidden = true;
    renderButton();
  }

  function scheduleCardDismissal(job) {
    clearTimeout(job.dismissTimer);
    job.dismissTimer = setTimeout(() => dismissCard(job), 1800);
  }

  function handOffFile(job) {
    const link = element('a');
    link.href = job.objectUrl; link.download = job.name; link.hidden = true;
    job.ui.actions.append(link);
    try { link.click(); } finally { link.remove(); }
    job.saveState = 'handed-off';
    job.ui.close.title = 'Скрыть'; job.ui.close.setAttribute('aria-label', 'Скрыть');
    job.saveLink.textContent = 'Скачать ещё раз';
    job.ui.actions.replaceChildren(job.saveLink);
    setStage(job, 'browser-handoff');
    updateJob(job, 'Передано браузеру', 'Состояние сохранения — в загрузках браузера');
    // An anchor cannot report completion. Retain its URL, OPFS file and lease
    // until pagehide; hiding a card is not permission to delete its backing file.
    scheduleCardDismissal(job);
  }

  function saveReadyFile(job) {
    if (!job.objectUrl || job.saveState === 'saving') return;
    clearTimeout(job.dismissTimer);
    job.ui.card.hidden = false;
    job.ui.status.classList.remove('error');
    job.progress = 100;
    const browserApi = typeof GM_download === 'function' && typeof GM_info === 'object' && GM_info.downloadMode === 'browser';
    if (!browserApi || job.useAnchorSave) { handOffFile(job); return; }
    const attempt = {};
    job.saveAttempt = attempt;
    job.saveCancelled = false;
    job.saveState = 'saving';
    setStage(job, 'save-file');
    updateJob(job, 'Сохранение файла', `${job.quality} · ${humanBytes(job.fileSize)}`);
    job.ui.close.title = 'Скрыть'; job.ui.close.setAttribute('aria-label', 'Скрыть');
    const cancel = element('button', 'Отмена', 'action'); cancel.type = 'button';
    cancel.onclick = () => { job.saveCancelled = true; job.saveHandle?.abort(); };
    job.ui.actions.replaceChildren(cancel);
    const current = () => job.saveAttempt === attempt;
    const failed = error => {
      if (!current()) return;
      job.saveAttempt = null; job.saveHandle = null;
      const code = String(error?.error || 'unknown');
      if (['not_enabled', 'not_whitelisted', 'not_permitted', 'not_supported'].includes(code)) {
        job.useAnchorSave = true; handOffFile(job); return;
      }
      // A failure may be a user cancellation. Never silently start a duplicate.
      job.saveState = 'failed'; job.useAnchorSave = true;
      job.ui.close.title = 'Закрыть и очистить временный файл'; job.ui.close.setAttribute('aria-label', job.ui.close.title);
      setStage(job, 'save-file-failed');
      updateJob(job, job.saveCancelled ? 'Сохранение отменено' : 'Не удалось сохранить', 'Готовый файл сохранён во временном хранилище. Можно повторить.');
      job.ui.actions.replaceChildren(job.saveLink);
      log('warn', 'Сохранение файла не подтверждено', { code });
    };
    try {
      const handle = GM_download({
        url: job.objectUrl, name: job.name, saveAs: false, conflictAction: 'uniquify',
        onload: () => {
          if (!current()) return;
          job.saveAttempt = null; job.saveHandle = null; job.saveState = 'saved';
          setStage(job, 'saved');
          updateJob(job, 'Сохранено', `${job.quality} · ${humanBytes(job.fileSize)}`);
          job.ui.actions.replaceChildren();
          if (liveJobs.get(job.id) === job) liveJobs.delete(job.id);
          void disposeArtifact(job).catch(error => log('warn', 'Не удалось очистить временный файл', { message: redact(error.message) }));
          scheduleCardDismissal(job); renderButton();
        },
        onerror: failed, ontimeout: () => failed({ error: 'timeout' }),
      });
      if (current()) job.saveHandle = handle;
    } catch (error) {
      if (current()) {
        job.saveAttempt = null; job.saveHandle = null;
        job.useAnchorSave = true; handOffFile(job);
      }
    }
  }

  function offerFile(job, blob) {
    setStage(job, 'ready-to-save');
    job.objectUrl = URL.createObjectURL(blob); job.fileSize = blob.size;
    artifacts.add(job);
    const link = element('a', `Сохранить .${job.container || 'mkv'}`, 'action primary');
    link.href = job.objectUrl; link.download = job.name;
    link.onclick = event => { event.preventDefault(); job.saveCancelled = false; saveReadyFile(job); };
    job.saveLink = link;
    job.progress = 100;
    saveReadyFile(job);
  }

  async function startDownload(id) {
    const previous = liveJobs.get(id);
    if (previous?.objectUrl) { previous.saveCancelled = false; saveReadyFile(previous); return; }
    if (activeJob) { activeJob.ui.card.scrollIntoView({ block: 'nearest' }); return; }
    if (previous) previous.ui.card.remove();
    const response = pageResponse(id);
    const titleSelector = shortsVideoId(location.pathname) ? 'ytd-shorts #reel-overlay-container yt-shorts-video-title-view-model' : 'ytd-watch-metadata h1';
    const job = {
      id, title: response?.videoDetails?.title || document.querySelector(titleSelector)?.textContent?.trim() || 'YouTube',
      duration: number(response?.videoDetails?.lengthSeconds), controller: new AbortController(),
      inputs: new Set(), received: 0, notes: [], progress: null,
    };
    liveJobs.set(id, job); activeJob = job; createCard(job); renderButton();
    try {
      job.releaseStorageLease = await storageLease(job.controller.signal);
      updateJob(job, 'Получение потоков', 'Подбираем лучшее доступное видео и звук');
      const collected = await collectFormats(job, response || undefined);
      const tracks = await selectTracks(collected, job);
      checkAbort(job.controller.signal);
      const format = await chooseOutputFormat(collected.media, tracks, job);
      updateJob(job, 'Подготовка файла', `${job.quality} · ${job.container.toUpperCase()}`);
      job.storage = await outputStorage(collected.media, job);
      job.output = new collected.media.Output({ format, target: job.storage.target });
      job.output.setMetadataTags(fileMetadata(job));
      await copyPackets(collected.media, job.output, tracks, job);
      checkAbort(job.controller.signal);
      const file = await job.storage.blob();
      debug.lastPrepared = {
        videoId: job.id, quality: job.quality, container: job.container, fileSize: file.size,
        expectedVideo: job.expectedVideo || null, selectedTracks: job.selectedTracks,
        session: job.session, sources: job.sources,
      };
      offerFile(job, file);
    } catch (caught) {
      const error = job.sourceError || caught;
      const cancelled = error.name === 'AbortError';
      if (!cancelled) {
        debug.lastFailure = failureDetails(error, job);
        debug.lastError = debug.lastFailure.message;
        log('warn', 'Загрузка завершилась с ошибкой', debug.lastFailure);
      }
      // Abort pending GM requests and dispose readers before closing the output.
      job.controller.abort();
      for (const input of job.inputs) input.dispose();
      job.inputs.clear();
      try { await job.output?.cancel(); } catch (_) { /* Output may be finalized. */ }
      await disposeArtifact(job);
      job.ui.progress.hidden = true;
      job.ui.status.classList.toggle('error', !cancelled);
      updateJob(job, cancelled ? 'Отменено' : 'Не удалось скачать', cancelled ? 'Временные данные очищены' : String(error.message || error).slice(0, 700));
      const retry = element('button', 'Повторить', 'action');
      retry.type = 'button'; retry.onclick = () => { void startDownload(job.id); };
      job.ui.actions.replaceChildren(retry);
    } finally {
      for (const input of job.inputs) input.dispose();
      job.inputs.clear();
      if (activeJob === job) activeJob = null;
      renderButton();
    }
  }

  function renderButton() {
    if (!downloadButton) return;
    const id = videoId();
    const job = id && liveJobs.get(id);
    const busy = Boolean(activeJob?.id === id || job?.saveState === 'saving');
    const label = job?.saveState === 'saving' ? 'Сохранение…' : job?.objectUrl && job.saveState !== 'handed-off' ? 'Сохранить' : busy ? job.progress == null ? 'Подготовка…' : `${job.progress}%` : 'Скачать';
    if (buttonLabel.textContent !== label) buttonLabel.textContent = label;
    if (downloadButton.dataset.busy !== String(busy)) downloadButton.dataset.busy = String(busy);
    const description = job?.quality || 'Лучшее доступное видео и звук · без перекодирования';
    downloadButton.title = buttonHost.hasAttribute('data-yl-shorts') ? `${label} · ${description}` : description;
    downloadButton.setAttribute('aria-label', `${label}: ${description}`);
  }

  const SEGMENTED_LIKE = 'segmented-like-dislike-button-view-model, yt-segmented-like-dislike-button-view-model, ytd-segmented-like-dislike-button-renderer';
  const LIKE_MODELS = `${SEGMENTED_LIKE}, like-button-view-model, yt-like-button-view-model, #segmented-like-button`;
  const ROOT_SELECTORS = ['ytd-watch-metadata', 'ytd-video-primary-info-renderer', 'yt-watch-metadata', 'ytd-watch-flexy #above-the-fold'];
  const ACTIVE_SHORTS_SCOPE = 'ytd-shorts :is(#reel-overlay-container, ytd-reel-video-renderer[is-active])';
  const SHORTS_ACTIONS = 'reel-action-bar-view-model, #actions';

  function displayed(node) {
    return node?.isConnected && !node.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(node).display !== 'none';
  }

  function visible(node) {
    return displayed(node) && getComputedStyle(node).visibility !== 'hidden';
  }

  function likeByLabel(scope) {
    return [...scope.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find(node => {
      const label = node.getAttribute('aria-label') || '';
      return visible(node) && !/dislike|не\s+нрав|не\s+понрав/i.test(label) && /\blike\b|\bunlike\b|нравится|понравивш/i.test(label);
    });
  }

  function findShortsButtonAnchor(scope) {
    // The active overlay can stay in the DOM with visibility:hidden between reels.
    const containers = [...scope.querySelectorAll(ACTIVE_SHORTS_SCOPE)].filter(displayed);
    for (const container of containers) {
      for (const row of [...container.querySelectorAll(SHORTS_ACTIONS)].filter(displayed)) {
        let like = [...row.querySelectorAll(`#like-button, ${LIKE_MODELS}`)].find(displayed) || likeByLabel(row);
        if (!like) continue;
        while (like.parentElement !== row) like = like.parentElement;
        return { row, like, strategy: 'shorts-actions' };
      }
    }
    return null;
  }

  function findButtonAnchor(scope = document, shorts = Boolean(shortsVideoId(location.pathname))) {
    if (shorts) return findShortsButtonAnchor(scope);
    const roots = [...new Set(ROOT_SELECTORS.flatMap(selector => [...scope.querySelectorAll(selector)]))].filter(visible);
    for (const root of roots) {
      const rows = [...root.querySelectorAll('#top-level-buttons-computed, #top-level-buttons')].filter(visible);
      for (const row of rows) {
        let like = [...row.querySelectorAll(LIKE_MODELS)].find(visible) || likeByLabel(row) || [...row.querySelectorAll('ytd-toggle-button-renderer')].find(visible);
        if (!like) continue;
        while (like.parentElement && like.parentElement !== row) like = like.parentElement;
        return { row, like, strategy: 'action-row' };
      }
      // Some YouTube experiments omit #top-level-buttons-computed altogether.
      let like = [...root.querySelectorAll(LIKE_MODELS)].find(visible) || likeByLabel(root);
      if (!like) continue;
      like = like.closest(SEGMENTED_LIKE) || like.closest('ytd-toggle-button-renderer, yt-button-view-model') || like;
      if (like.parentElement && !like.parentElement.closest('button')) return { row: like.parentElement, like, strategy: 'like-anchor' };
    }
    return null;
  }

  function diagnosticSnapshot() {
    const info = typeof GM_info === 'object' ? GM_info : {};
    const anchor = findButtonAnchor();
    const describe = node => node ? `${node.tagName.toLowerCase()}${node.id ? '#' + node.id : ''}` : null;
    return {
      name: 'youtube-lick', version: VERSION,
      manager: { name: info.scriptHandler || 'unknown', version: info.version || 'unknown', injectInto: info.injectInto || null },
      page: { host: location.hostname, path: location.pathname, videoId: videoId(), readyState: document.readyState },
      phase: debug.phase, mount: debug.mount,
      marker: document.documentElement?.getAttribute('data-youtube-lick-version') || null,
      button: { found: Boolean(buttonHost?.isConnected), count: document.querySelectorAll('#ytmax-download').length, visible: Boolean(buttonHost?.isConnected && visible(buttonHost)), strategy: anchor?.strategy || null },
      anchor: { row: describe(anchor?.row), like: describe(anchor?.like) },
      counts: Object.fromEntries([...ROOT_SELECTORS, '#top-level-buttons-computed', ACTIVE_SHORTS_SCOPE, ...SHORTS_ACTIONS.split(', '), ...LIKE_MODELS.split(', ')].map(selector => [selector, document.querySelectorAll(selector).length])),
      apis: { request: typeof GM_xmlhttpRequest, menus: typeof GM_registerMenuCommand, worker: typeof Worker },
      libraries: { ...debug.dependencies }, lastError: debug.lastError, lastFailure: debug.lastFailure,
      lastPrepared: debug.lastPrepared,
      download: activeJob ? { stage: activeJob.stage || null, receivedBytes: activeJob.received, quality: activeJob.quality || null, container: activeJob.container || null } : null,
      nativeStyle: { reference: describe(styleReference), properties: nativeStyle }, events: [...debug.events],
    };
  }

  function showDiagnostics() {
    const card = element('section', '', 'card');
    const heading = element('div', '', 'heading');
    const title = element('span', `youtube-lick ${VERSION} · диагностика`);
    const close = element('button', '×', 'close');
    close.type = 'button'; close.setAttribute('aria-label', 'Закрыть диагностику'); close.onclick = () => card.remove();
    heading.append(title, close);
    const text = element('textarea');
    text.readOnly = true; text.rows = 15;
    text.setAttribute('aria-label', 'Отчёт диагностики');
    Object.assign(text.style, { width: '100%', boxSizing: 'border-box', marginTop: '12px', font: '12px monospace' });
    const refresh = () => { text.value = JSON.stringify(diagnosticSnapshot(), null, 2); };
    const actions = element('div', '', 'actions');
    const copy = element('button', 'Копировать отчёт', 'action primary');
    copy.type = 'button';
    copy.onclick = () => {
      if (typeof GM_setClipboard === 'function') { GM_setClipboard(text.value, 'text'); copy.textContent = 'Скопировано'; }
      else { text.focus(); text.select(); document.execCommand('copy'); }
    };
    const retry = element('button', 'Повторить поиск', 'action'); retry.type = 'button';
    retry.onclick = () => { mountButton(); refresh(); };
    actions.append(copy, retry); card.append(heading, text, actions);
    ensurePanel().prepend(card); refresh();
    log('info', 'Диагностика', diagnosticSnapshot());
  }

  function mountButton(id = videoId(), shorts = Boolean(shortsVideoId(location.pathname))) {
    const anchor = id && findButtonAnchor(document, shorts);
    if (!anchor) {
      if (buttonHost?.isConnected) buttonHost.remove();
      buttonVideoId = null;
      debug.mount = id ? 'waiting-for-actions' : 'not-video';
      return false;
    }
    const { row, like } = anchor;
    if (!buttonHost) {
      // A generic span picks up page rules intended for YouTube's labels and
      // decorations. Use our own host and reset its box independently of the
      // copied native appearance inside the shadow root.
      buttonHost = element('youtube-lick-button'); buttonHost.id = 'ytmax-download';
      Object.assign(buttonHost.style, { all: 'initial', display: 'inline-flex', visibility: 'inherit', flex: '0 0 auto', flexDirection: 'column', alignItems: 'center', alignSelf: 'center', marginInlineEnd: '8px', verticalAlign: 'middle' });
      const root = buttonHost.attachShadow({ mode: 'open' });
      const style = element('style'); style.textContent = theme;
      downloadButton = element('button', '', 'pill'); downloadButton.type = 'button'; downloadButton.id = 'ytmax-download-action';
      const shortsLabel = element('label', 'Скачать', 'shorts-label');
      shortsLabel.htmlFor = downloadButton.id;
      shortsLabel.setAttribute('aria-hidden', 'true');
      buttonLabel = element('span', 'Скачать');
      downloadButton.append(downloadIcon(), buttonLabel);
      downloadButton.onclick = () => {
        const currentId = videoId();
        if (currentId && currentId === buttonVideoId && buttonHost.isConnected) void startDownload(currentId);
      };
      root.append(style, downloadButton, shortsLabel);
    }
    buttonVideoId = id;
    buttonHost.toggleAttribute('data-yl-shorts', shorts);
    const before = shorts ? null : like;
    if (buttonHost.parentElement !== row || buttonHost.nextElementSibling !== before) row.insertBefore(buttonHost, before);
    if (debug.mount !== 'mounted') log('info', 'Кнопка добавлена', { strategy: anchor.strategy });
    debug.mount = 'mounted';
    renderButton();
    syncNativeAppearance(anchor);
    return true;
  }

  function claimPage(root, owner = INSTANCE) {
    const current = root.getAttribute('data-youtube-lick-owner');
    if (current && current !== owner) return false;
    root.setAttribute('data-youtube-lick-owner', owner);
    return true;
  }

  function boot() {
    if (booted) return;
    if (!document.documentElement) {
      if (!bootstrapObserver) {
        bootstrapObserver = new MutationObserver(() => {
          if (document.documentElement) { bootstrapObserver.disconnect(); bootstrapObserver = null; boot(); }
        });
        bootstrapObserver.observe(document, { childList: true });
      }
      return;
    }
    booted = true;
    if (!claimPage(document.documentElement)) {
      debug.phase = 'duplicate';
      log('warn', 'Другой экземпляр youtube-lick уже запущен в этой вкладке.');
      return;
    }
    debug.phase = 'starting';
    const info = typeof GM_info === 'object' ? GM_info : {};
    log('info', `Старт ${VERSION}`, { manager: info.scriptHandler || 'unknown', managerVersion: info.version || 'unknown' });
    let scheduled = false;
    let mountedHref;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        mountedHref = location.href;
        try { mountButton(); } catch (error) { debug.lastError = error.message; log('error', 'Ошибка добавления кнопки', { message: error.message }); }
      });
    };
    const observe = () => {
      document.documentElement.setAttribute('data-youtube-lick-version', VERSION);
      new MutationObserver(records => {
        if (records.some(record => record.target.nodeName === 'HEAD' || record.target.nodeName === 'STYLE')) requestAppearanceSync();
        const before = styleAnchor?.strategy === 'shorts-actions' ? null : styleAnchor?.like;
        const stable = buttonHost?.isConnected && styleAnchor?.like?.isConnected && buttonHost.nextElementSibling === before && styleReference?.isConnected;
        // Video progress, comments and unrelated page mutations do not require
        // another selector search or a computed-style read.
        if (stable && mountedHref === location.href && !records.some(record => record.target === styleAnchor.row
          || (record.type === 'attributes' && (record.target.contains(buttonHost) || record.attributeName === 'is-active')))) return;
        schedule();
      }).observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'is-active'],
      });
      const themeObserver = new MutationObserver(requestAppearanceSync);
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dark', 'class', 'style'] });
      const site = document.querySelector('ytd-app');
      if (site) themeObserver.observe(site, { attributes: true, attributeFilter: ['dark', 'class', 'style'] });
      debug.phase = 'running';
      schedule();
    };
    if (document.documentElement) observe();
    else {
      const rootObserver = new MutationObserver(() => { if (document.documentElement) { rootObserver.disconnect(); observe(); } });
      rootObserver.observe(document, { childList: true });
    }
    document.addEventListener('yt-navigate-finish', schedule);
    window.addEventListener('popstate', schedule);
    window.addEventListener('resize', requestAppearanceSync, { passive: true });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', requestAppearanceSync);
    document.fonts?.addEventListener('loadingdone', requestAppearanceSync);
    window.addEventListener('beforeunload', event => {
      if (activeJob || [...liveJobs.values()].some(job => job.saveState === 'saving')) { event.preventDefault(); event.returnValue = ''; }
    });
    window.addEventListener('pagehide', () => {
      activeJob?.controller.abort();
      for (const job of artifacts) void disposeArtifact(job);
    });
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('youtube-lick: диагностика', showDiagnostics);
      GM_registerMenuCommand('youtube-lick: показать загрузки', () => {
        ensurePanel().hidden = false;
        for (const job of liveJobs.values()) job.ui.card.hidden = false;
      });
      GM_registerMenuCommand('youtube-lick: очистить временные файлы', async () => {
        if (activeJob || artifacts.size || !navigator.locks) return;
        try {
          await navigator.locks.request('youtube-max-files', { ifAvailable: true, mode: 'exclusive' }, async lock => {
            // Other tabs retain a shared lease until their file is released.
            if (!lock) return;
            const root = await navigator.storage.getDirectory();
            await root.removeEntry('youtube-max', { recursive: true });
          });
        } catch (_) { /* Directory absent or storage unavailable. */ }
      });
    }
    // Also retry when YouTube updates the visibility of an existing action row
    // without inserting DOM nodes, which a childList observer would miss.
    let attempts = 0;
    const retryTimer = setInterval(() => {
      schedule();
      if (++attempts >= 40 || (buttonHost?.isConnected && visible(buttonHost))) clearInterval(retryTimer);
    }, 750);
    setTimeout(() => {
      if (videoId() && !buttonHost?.isConnected) log('warn', 'Кнопка не найдена. Откройте меню «youtube-lick: диагностика».', diagnosticSnapshot());
    }, 10000);
  }

  // Offline browser tests supply this callback before evaluating the script.
  // There are no globals exposed to the YouTube page in normal installations.
  if (typeof globalThis.__YTMAX_TEST_HOOK__ === 'function') {
    globalThis.__YTMAX_TEST_HOOK__({
      videoId, filename, normalize, compareVideo, compareAudio, audioCandidates,
      assertAllowedUrl, parseHeaders, rangeBytes, rangeSource, loadModule, makeFetch,
      gmRequest, copyPackets, mountButton, startDownload, outputStorage, abortError,
      getLibraries, collectFormats, selectTracks, hlsChoices, openBest, offerFile, bestPairableAudio, decipherInWorker, decipherInFrame, decipher,
      findButtonAnchor, diagnosticSnapshot, showDiagnostics, boot, loadMediaModule, loadDependency, assertDependencyUrl,
      parseWorkerReply, failureDetails, contrastRatio, palette, syncPanelTheme, syncNativeAppearance,
      findStyleReference, createCard, updateJob, setStage,
      sourceUrl, resolveFormatUrl, probeStream, pageSession, browserSession, sessionAuthorization, fetchInPage, claimPage,
      createFileTarget, dismissCard, saveReadyFile, disposeArtifact, chooseOutputFormat,
      updateSourceMetadata, fileMetadata, syncPanelVisibility,
      useLibraries(value) { libraries = value; libraryLoad = null; },
    });
  } else {
    try { boot(); } catch (error) { debug.phase = 'failed'; debug.lastError = error.message; log('error', 'Ошибка запуска', { message: error.message, stack: error.stack }); }
  }
})();
