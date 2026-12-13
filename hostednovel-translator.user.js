// ==UserScript==
// @name         HostedNovel — Local Russian Translator
// @namespace    hostednovel-local-translator
// @version      1.2.2
// @author       ImoutoChan
// @description  Translate HostedNovel chapters into Russian with local LM Studio and cache the results.
// @updateURL    https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/hostednovel-translator.user.js
// @downloadURL  https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/hostednovel-translator.user.js
// @match        https://hostednovel.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==

(async function () {
    'use strict';

    const CONFIG = {
        endpoint: 'http://127.0.0.1:1234/api/v1/chat',

        model:
            'gemma4-31b-qat-uncensored-hauhaucs-balanced-mtp',

        systemPrompt:
            'Translate into Russian one sentence at a time. Divide the translation into paragraphs',

        temperature: 0.4,

        reasoning: 'off',

        maxChunkChars: 12000,

        cacheVersion: 1,
    };


    // =========================================================
    // State
    // =========================================================

    let translating = false;
    let cancelled = false;

    let currentRequest = null;
    let currentReader = null;

    let chapterBlocks = [];
    let originalDisplays = new Map();

    let translatedContainer = null;

    let currentView = 'original';

    let cacheKey = null;
    let cachedTranslation = null;


    // =========================================================
    // Helpers
    // =========================================================

    function getText(el) {
        return (
            el?.innerText ||
            el?.textContent ||
            ''
        )
            .replace(/\u00a0/g, ' ')
            .trim();
    }

    function isAfter(node, anchor) {
        return !!(
            anchor.compareDocumentPosition(node) &
            Node.DOCUMENT_POSITION_FOLLOWING
        );
    }

    function isBefore(node, anchor) {
        return !!(
            node.compareDocumentPosition(anchor) &
            Node.DOCUMENT_POSITION_FOLLOWING
        );
    }

    function isExcluded(el) {
        return !!el.closest([
            'nav',
            'header',
            'footer',
            'aside',
            'script',
            'style',
            'noscript',
            '[role="navigation"]',
            '#hn-local-translator',
        ].join(','));
    }


    // =========================================================
    // Find the chapter text
    // =========================================================

    function findChapterHeading() {
        const headings = [
            ...document.querySelectorAll(
                'h1, h2'
            ),
        ];

        return (
            headings.find(el =>
                /\bchapter\b/i.test(
                    getText(el)
                )
            ) ||
            document.querySelector('h1')
        );
    }

    function findContentRoot(title) {
        let el = title;

        while (
            el &&
            el !== document.body
        ) {
            const content =
                getText(el);

            if (
                content.length > 1000 &&
                /Previous Chapter/i.test(content) &&
                /Next Chapter/i.test(content)
            ) {
                return el;
            }

            el = el.parentElement;
        }

        return (
            document.querySelector('main') ||
            document.querySelector('article') ||
            document.body
        );
    }

    function findStopNode(
        root,
        title
    ) {
        const candidates = [
            ...root.querySelectorAll(
                'h1,h2,h3,h4,h5,h6,strong,b'
            ),
        ];

        return (
            candidates.find(el => {
                if (
                    !isAfter(el, title)
                ) {
                    return false;
                }

                const t =
                    getText(el);

                return (
                    /^Novel Notes?\s*:?\s*$/i.test(t) ||
                    /^Translator Notes?\s*:?\s*$/i.test(t) ||
                    /^Translation Notes?\s*:?\s*$/i.test(t) ||
                    /^TL Notes?\s*:?\s*$/i.test(t)
                );
            }) ||
            null
        );
    }

    function getChapterBlocks() {
        const title =
            findChapterHeading();

        if (!title) {
            throw new Error(
                'Could not find the chapter title.'
            );
        }

        const root =
            findContentRoot(title);

        const stop =
            findStopNode(
                root,
                title
            );

        let blocks = [
            ...root.querySelectorAll(
                'p, blockquote'
            ),
        ].filter(el => {
            const t =
                getText(el);

            if (
                !t ||
                t.length < 2
            ) {
                return false;
            }

            if (isExcluded(el)) {
                return false;
            }

            if (
                !isAfter(
                    el,
                    title
                )
            ) {
                return false;
            }

            if (
                stop &&
                !isBefore(
                    el,
                    stop
                )
            ) {
                return false;
            }

            if (
                /^(Previous Chapter|Next Chapter|Table of Contents)$/i.test(
                    t
                )
            ) {
                return false;
            }

            return true;
        });


        // Fall back to DIV elements if the site uses them instead of P.

        if (!blocks.length) {
            blocks = [
                ...root.querySelectorAll(
                    'div'
                ),
            ].filter(el => {
                const t =
                    getText(el);

                if (
                    t.length < 50
                ) {
                    return false;
                }

                if (
                    isExcluded(el)
                ) {
                    return false;
                }

                if (
                    !isAfter(
                        el,
                        title
                    )
                ) {
                    return false;
                }

                if (
                    stop &&
                    !isBefore(
                        el,
                        stop
                    )
                ) {
                    return false;
                }

                const hasLargeChild =
                    [...el.children]
                        .some(child => {
                            return (
                                /^(DIV|P|SECTION|ARTICLE)$/i.test(
                                    child.tagName
                                ) &&
                                getText(child)
                                    .length >
                                    40
                            );
                        });

                return !hasLargeChild;
            });
        }

        if (!blocks.length) {
            throw new Error(
                'Could not identify the chapter text.'
            );
        }

        return blocks;
    }


    // =========================================================
    // Hash / Cache
    // =========================================================

    async function sha256(text) {
        try {
            const bytes =
                new TextEncoder()
                    .encode(text);

            const hash =
                await crypto.subtle.digest(
                    'SHA-256',
                    bytes
                );

            return [
                ...new Uint8Array(hash),
            ]
                .map(b =>
                    b
                        .toString(16)
                        .padStart(2, '0')
                )
                .join('');
        } catch {
            /*
             * Fallback FNV-1a
             */
            let hash =
                0x811c9dc5;

            for (
                let i = 0;
                i < text.length;
                i++
            ) {
                hash ^=
                    text.charCodeAt(i);

                hash =
                    Math.imul(
                        hash,
                        0x01000193
                    );
            }

            return (
                hash >>> 0
            ).toString(16);
        }
    }

    async function buildCacheKey(
        blocks
    ) {
        const source =
            blocks
                .map(getText)
                .join('\n\n');

        /*
         * The fingerprint includes the model settings.
         *
         * Changing the prompt, temperature or model
         * invalidates previously cached translations.
         */
        const fingerprint = [
            CONFIG.cacheVersion,
            location.origin,
            location.pathname,
            source,
            CONFIG.model,
            CONFIG.systemPrompt,
            CONFIG.temperature,
            CONFIG.reasoning,
        ].join('\u0000');

        const hash =
            await sha256(
                fingerprint
            );

        return (
            'hostednovel_ru_' +
            hash
        );
    }

    function loadCache() {
        if (!cacheKey) {
            return null;
        }

        const value =
            GM_getValue(
                cacheKey,
                null
            );

        if (
            !value ||
            typeof value !==
                'object'
        ) {
            return null;
        }

        if (
            value.version !==
            CONFIG.cacheVersion
        ) {
            return null;
        }

        if (
            !value.translation ||
            typeof value.translation !==
                'string'
        ) {
            return null;
        }

        return value;
    }

    function saveCache(
        translation
    ) {
        if (
            !cacheKey ||
            !translation?.trim()
        ) {
            return;
        }

        const value = {
            version:
                CONFIG.cacheVersion,

            url:
                location.href,

            translation:
                translation.trim(),

            model:
                CONFIG.model,

            prompt:
                CONFIG.systemPrompt,

            temperature:
                CONFIG.temperature,

            reasoning:
                CONFIG.reasoning,

            createdAt:
                Date.now(),
        };

        GM_setValue(
            cacheKey,
            value
        );

        cachedTranslation =
            value;

        console.log(
            '[HostedNovel Translator] Translation cached.'
        );
    }

    function clearCurrentCache() {
        if (cacheKey) {
            GM_deleteValue(
                cacheKey
            );
        }

        cachedTranslation = null;

        console.log(
            '[HostedNovel Translator] Cleared the translation cache for this chapter.'
        );
    }


    // =========================================================
    // Chunking
    // =========================================================

    function splitLongParagraph(
        str,
        max
    ) {
        const result = [];

        let remaining =
            str.trim();

        while (
            remaining.length >
            max
        ) {
            let cut =
                remaining.lastIndexOf(
                    '. ',
                    max
                );

            if (
                cut <
                max * 0.5
            ) {
                cut =
                    remaining.lastIndexOf(
                        '! ',
                        max
                    );
            }

            if (
                cut <
                max * 0.5
            ) {
                cut =
                    remaining.lastIndexOf(
                        '? ',
                        max
                    );
            }

            if (
                cut <
                max * 0.5
            ) {
                cut =
                    remaining.lastIndexOf(
                        ' ',
                        max
                    );
            }

            if (
                cut <
                max * 0.5
            ) {
                cut = max;
            }

            if (
                ['.', '!', '?']
                    .includes(
                        remaining[
                            cut
                        ]
                    )
            ) {
                cut++;
            }

            result.push(
                remaining
                    .slice(
                        0,
                        cut
                    )
                    .trim()
            );

            remaining =
                remaining
                    .slice(cut)
                    .trim();
        }

        if (remaining) {
            result.push(
                remaining
            );
        }

        return result;
    }

    function createChunks(
        blocks
    ) {
        const paragraphs =
            blocks
                .map(getText)
                .filter(Boolean);

        const chunks = [];

        let current = '';

        for (
            const paragraph
            of paragraphs
        ) {
            const parts =
                paragraph.length >
                CONFIG.maxChunkChars
                    ? splitLongParagraph(
                        paragraph,
                        CONFIG.maxChunkChars
                    )
                    : [paragraph];

            for (
                const part
                of parts
            ) {
                const proposed =
                    current
                        ? current +
                          '\n\n' +
                          part
                        : part;

                if (
                    proposed.length >
                        CONFIG.maxChunkChars &&
                    current
                ) {
                    chunks.push(
                        current
                    );

                    current =
                        part;
                } else {
                    current =
                        proposed;
                }
            }
        }

        if (current) {
            chunks.push(
                current
            );
        }

        return chunks;
    }


    // =========================================================
    // Translation DOM
    // =========================================================

    function cleanTranslation(str) {
        return str
            .replace(
                /^```(?:markdown|text)?\s*/i,
                ''
            )
            .replace(
                /\s*```$/,
                ''
            )
            .trim();
    }

    function createTranslationContainer() {
        translatedContainer
            ?.remove();

        translatedContainer =
            document.createElement(
                'div'
            );

        translatedContainer.id =
            'hn-russian-translation';

        const style =
            getComputedStyle(
                chapterBlocks[0]
            );

        Object.assign(
            translatedContainer.style,
            {
                fontFamily:
                    style.fontFamily,

                fontSize:
                    style.fontSize,

                lineHeight:
                    style.lineHeight,

                color:
                    style.color,

                display: 'none',
            }
        );

        chapterBlocks[0]
            .parentNode
            .insertBefore(
                translatedContainer,
                chapterBlocks[0]
            );
    }

    function renderFullTranslation(
        translation
    ) {
        if (
            !translatedContainer
        ) {
            createTranslationContainer();
        }

        translatedContainer
            .replaceChildren();

        const clean =
            cleanTranslation(
                translation
            );

        let paragraphs =
            clean.split(
                /\n\s*\n+/
            );

        if (
            paragraphs.length ===
                1 &&
            clean.includes('\n')
        ) {
            paragraphs =
                clean.split(
                    /\n+/
                );
        }

        for (
            const paragraph
            of paragraphs
        ) {
            const value =
                paragraph.trim();

            if (!value) {
                continue;
            }

            const p =
                document.createElement(
                    'p'
                );

            p.textContent =
                value;

            p.style.margin =
                '0 0 1em 0';

            translatedContainer
                .appendChild(p);
        }
    }

    function setView(view) {
        if (
            view ===
                'translation' &&
            !translatedContainer
        ) {
            return;
        }

        currentView = view;

        if (
            view ===
            'translation'
        ) {
            for (
                const block
                of chapterBlocks
            ) {
                block.style.display =
                    'none';
            }

            translatedContainer.style.display =
                '';

        } else {
            for (
                const block
                of chapterBlocks
            ) {
                block.style.display =
                    originalDisplays.get(
                        block
                    ) ?? '';
            }

            if (
                translatedContainer
            ) {
                translatedContainer.style.display =
                    'none';
            }
        }

        updateButtons();
    }

    function toggleView() {
        if (
            !translatedContainer
        ) {
            return;
        }

        setView(
            currentView ===
                'original'
                ? 'translation'
                : 'original'
        );
    }


    // =========================================================
    // Streaming renderer
    // =========================================================

    function createChunkRenderer(
        index
    ) {
        const el =
            document.createElement(
                'div'
            );

        el.dataset.chunk =
            String(index);

        Object.assign(
            el.style,
            {
                whiteSpace:
                    'pre-wrap',

                margin:
                    index === 0
                        ? '0'
                        : '1em 0 0',
            }
        );

        const textNode =
            document.createTextNode(
                ''
            );

        el.appendChild(
            textNode
        );

        translatedContainer
            .appendChild(el);

        let completeText = '';

        let pending = '';
        let frame = null;

        function flush() {
            frame = null;

            if (!pending) {
                return;
            }

            textNode.appendData(
                pending
            );

            pending = '';
        }

        return {
            push(delta) {
                completeText +=
                    delta;

                pending += delta;

                if (
                    frame === null
                ) {
                    frame =
                        requestAnimationFrame(
                            flush
                        );
                }
            },

            finish() {
                if (
                    frame !== null
                ) {
                    cancelAnimationFrame(
                        frame
                    );

                    frame = null;
                }

                flush();

                completeText =
                    cleanTranslation(
                        completeText
                    );

                textNode.data =
                    completeText;

                return completeText;
            },
        };
    }


    // =========================================================
    // SSE
    // =========================================================

    function parseSSEBlock(
        block
    ) {
        let eventName = '';

        const dataLines = [];

        for (
            const rawLine
            of block.split('\n')
        ) {
            const line =
                rawLine.trimEnd();

            if (
                !line ||
                line.startsWith(':')
            ) {
                continue;
            }

            if (
                line.startsWith(
                    'event:'
                )
            ) {
                eventName =
                    line
                        .slice(6)
                        .trim();

                continue;
            }

            if (
                line.startsWith(
                    'data:'
                )
            ) {
                dataLines.push(
                    line
                        .slice(5)
                        .trimStart()
                );
            }
        }

        if (
            !dataLines.length
        ) {
            return null;
        }

        const dataText =
            dataLines.join('\n');

        if (
            dataText ===
            '[DONE]'
        ) {
            return null;
        }

        let data;

        try {
            data =
                JSON.parse(
                    dataText
                );
        } catch {
            return null;
        }

        if (
            !data.type &&
            eventName
        ) {
            data.type =
                eventName;
        }

        return data;
    }

    function consumeSSEBuffer(
        buffer,
        callback,
        flush = false
    ) {
        buffer =
            buffer.replace(
                /\r\n/g,
                '\n'
            );

        const blocks =
            buffer.split('\n\n');

        let remainder = '';

        if (flush) {
            const last =
                blocks.pop();

            if (
                last?.trim()
            ) {
                blocks.push(
                    last
                );
            }
        } else {
            remainder =
                blocks.pop() ||
                '';
        }

        for (
            const block
            of blocks
        ) {
            const event =
                parseSSEBlock(
                    block
                );

            if (event) {
                callback(event);
            }
        }

        return remainder;
    }


    // =========================================================
    // LM Studio
    // =========================================================

    function makeAbortError() {
        const error =
            new Error(
                'Translation stopped.'
            );

        error.name =
            'AbortError';

        return error;
    }

    function requestLMStudioStream(
        chunk,
        {
            onDelta,
            onEvent,
        } = {}
    ) {
        return new Promise(
            (
                resolve,
                reject
            ) => {
                let settled =
                    false;

                let finalResult =
                    null;

                let streamError =
                    null;

                let receivedMessage =
                    false;

                const finishResolve =
                    value => {
                        if (
                            settled
                        ) {
                            return;
                        }

                        settled = true;

                        currentReader =
                            null;

                        currentRequest =
                            null;

                        resolve(value);
                    };

                const finishReject =
                    error => {
                        if (
                            settled
                        ) {
                            return;
                        }

                        settled = true;

                        currentReader =
                            null;

                        currentRequest =
                            null;

                        reject(error);
                    };

                const handleEvent =
                    event => {
                        onEvent?.(
                            event
                        );

                        if (
                            event.type ===
                            'message.delta'
                        ) {
                            if (
                                typeof event.content ===
                                'string'
                            ) {
                                receivedMessage =
                                    true;

                                onDelta?.(
                                    event.content
                                );
                            }
                        }

                        if (
                            event.type ===
                            'error'
                        ) {
                            streamError =
                                new Error(
                                    event.error
                                        ?.message ||
                                    'LM Studio error.'
                                );
                        }

                        if (
                            event.type ===
                            'chat.end'
                        ) {
                            finalResult =
                                event.result ||
                                null;
                        }
                    };


                const payload = {
                    model:
                        CONFIG.model,

                    input:
                        chunk,

                    system_prompt:
                        CONFIG.systemPrompt,

                    temperature:
                        CONFIG.temperature,

                    reasoning:
                        CONFIG.reasoning,

                    store:
                        false,

                    stream:
                        true,
                };


                currentRequest =
                    GM_xmlhttpRequest({
                        method:
                            'POST',

                        url:
                            CONFIG.endpoint,

                        headers: {
                            'Content-Type':
                                'application/json',

                            Accept:
                                'text/event-stream',
                        },

                        data:
                            JSON.stringify(
                                payload
                            ),

                        responseType:
                            'stream',

                        onloadstart(
                            response
                        ) {
                            const stream =
                                response.response;

                            if (
                                !stream ||
                                typeof stream
                                    .getReader !==
                                    'function'
                            ) {
                                finishReject(
                                    new Error(
                                        'Tampermonkey did not provide a ReadableStream.'
                                    )
                                );

                                return;
                            }

                            const reader =
                                stream.getReader();

                            currentReader =
                                reader;

                            const decoder =
                                new TextDecoder(
                                    'utf-8'
                                );

                            let buffer =
                                '';

                            (async () => {
                                try {
                                    while (
                                        true
                                    ) {
                                        if (
                                            cancelled
                                        ) {
                                            throw makeAbortError();
                                        }

                                        const {
                                            done,
                                            value,
                                        } =
                                            await reader.read();

                                        if (
                                            done
                                        ) {
                                            break;
                                        }

                                        buffer +=
                                            decoder.decode(
                                                value,
                                                {
                                                    stream:
                                                        true,
                                                }
                                            );

                                        buffer =
                                            consumeSSEBuffer(
                                                buffer,
                                                handleEvent
                                            );
                                    }

                                    buffer +=
                                        decoder.decode();

                                    consumeSSEBuffer(
                                        buffer,
                                        handleEvent,
                                        true
                                    );

                                    if (
                                        cancelled
                                    ) {
                                        throw makeAbortError();
                                    }


                                    /*
                                     * Fall back to the full text from chat.end.
                                     */
                                    if (
                                        !receivedMessage &&
                                        finalResult
                                            ?.output
                                    ) {
                                        const fallback =
                                            finalResult.output
                                                .filter(
                                                    item =>
                                                        item.type ===
                                                        'message'
                                                )
                                                .map(
                                                    item =>
                                                        item.content
                                                )
                                                .filter(
                                                    Boolean
                                                )
                                                .join(
                                                    '\n\n'
                                                );

                                        if (
                                            fallback
                                        ) {
                                            receivedMessage =
                                                true;

                                            onDelta?.(
                                                fallback
                                            );
                                        }
                                    }

                                    if (
                                        streamError
                                    ) {
                                        throw streamError;
                                    }

                                    if (
                                        !receivedMessage
                                    ) {
                                        throw new Error(
                                            'LM Studio returned no text.'
                                        );
                                    }

                                    finishResolve(
                                        finalResult
                                    );

                                } catch (
                                    error
                                ) {
                                    finishReject(
                                        error
                                    );
                                }
                            })();
                        },

                        onabort() {
                            finishReject(
                                makeAbortError()
                            );
                        },

                        onerror() {
                            finishReject(
                                new Error(
                                    'Could not connect to LM Studio.'
                                )
                            );
                        },
                    });
            }
        );
    }


    // =========================================================
    // UI
    // =========================================================

    document
        .getElementById(
            'hn-local-translator'
        )
        ?.remove();

    const panel =
        document.createElement(
            'div'
        );

    panel.id =
        'hn-local-translator';

    Object.assign(
        panel.style,
        {
            position: 'fixed',
            top: '12px',
            right: '12px',

            zIndex:
                '2147483647',

            display: 'flex',
            alignItems:
                'center',

            gap: '7px',
            padding: '8px',

            background:
                'rgba(20,20,20,.94)',

            border:
                '1px solid rgba(255,255,255,.15)',

            borderRadius:
                '10px',

            boxShadow:
                '0 5px 25px rgba(0,0,0,.35)',

            color: '#fff',

            font:
                '13px system-ui,sans-serif',
        }
    );

    function buttonStyle() {
        return {
            border: '0',

            borderRadius:
                '7px',

            padding:
                '8px 10px',

            cursor:
                'pointer',

            font:
                '600 13px system-ui,sans-serif',
        };
    }


    const translateButton =
        document.createElement(
            'button'
        );

    Object.assign(
        translateButton.style,
        buttonStyle()
    );


    const toggleButton =
        document.createElement(
            'button'
        );

    Object.assign(
        toggleButton.style,
        buttonStyle()
    );


    const stopButton =
        document.createElement(
            'button'
        );

    stopButton.textContent =
        '⏹ Stop';

    Object.assign(
        stopButton.style,
        buttonStyle()
    );


    const status =
        document.createElement(
            'span'
        );

    Object.assign(
        status.style,
        {
            opacity: '.8',
            whiteSpace:
                'nowrap',
        }
    );


    panel.append(
        translateButton,
        toggleButton,
        stopButton,
        status
    );

    document.body.appendChild(
        panel
    );


    function updateButtons() {
        translateButton.disabled =
            translating;

        translateButton.style.opacity =
            translating
                ? '.5'
                : '1';

        translateButton.textContent =
            cachedTranslation
                ? '♻ Translate again'
                : '🌐 Translate';


        stopButton.style.display =
            translating
                ? ''
                : 'none';


        toggleButton.style.display =
            translatedContainer
                ? ''
                : 'none';


        if (
            currentView ===
            'translation'
        ) {
            toggleButton.textContent =
                '🇬🇧 Original';
        } else {
            toggleButton.textContent =
                '🇷🇺 Translation';
        }
    }


    // =========================================================
    // Status
    // =========================================================

    function updateStreamStatus(
        event,
        index,
        total
    ) {
        const prefix =
            `${index + 1}/${total}`;

        if (
            event.type ===
            'model_load.start'
        ) {
            status.textContent =
                `${prefix} · Loading model…`;
        }

        if (
            event.type ===
            'prompt_processing.start'
        ) {
            status.textContent =
                `${prefix} · Processing…`;
        }

        if (
            event.type ===
            'message.start'
        ) {
            status.textContent =
                `${prefix} · Translating…`;
        }

        if (
            event.type ===
            'chat.end'
        ) {
            const speed =
                event.result
                    ?.stats
                    ?.tokens_per_second;

            if (speed) {
                status.textContent =
                    `${prefix} · ${speed.toFixed(1)} tok/s`;
            }
        }
    }


    // =========================================================
    // Translation
    // =========================================================

    async function translateChapter(
        force = false
    ) {
        if (translating) {
            return;
        }


        /*
         * Display the cached translation if available.
         */
        if (
            cachedTranslation &&
            !force
        ) {
            renderFullTranslation(
                cachedTranslation.translation
            );

            setView(
                'translation'
            );

            status.textContent =
                '⚡ Cached';

            return;
        }


        translating = true;
        cancelled = false;

        updateButtons();

        try {
            if (force) {
                clearCurrentCache();
            }

            createTranslationContainer();

            translatedContainer
                .replaceChildren();

            setView(
                'translation'
            );

            const chunks =
                createChunks(
                    chapterBlocks
                );

            const results = [];

            for (
                let i = 0;
                i < chunks.length;
                i++
            ) {
                if (
                    cancelled
                ) {
                    throw makeAbortError();
                }

                status.textContent =
                    `${i + 1}/${chunks.length} · Sending…`;

                const renderer =
                    createChunkRenderer(
                        i
                    );

                await requestLMStudioStream(
                    chunks[i],
                    {
                        onDelta(
                            delta
                        ) {
                            renderer.push(
                                delta
                            );
                        },

                        onEvent(
                            event
                        ) {
                            updateStreamStatus(
                                event,
                                i,
                                chunks.length
                            );
                        },
                    }
                );

                const chunkTranslation =
                    renderer.finish();

                results.push(
                    chunkTranslation
                );
            }


            const fullTranslation =
                results
                    .join('\n\n')
                    .trim();


            /*
             * Cache only complete translations.
             */
            saveCache(
                fullTranslation
            );


            /*
             * Render the final paragraphs after streaming ends.
             */
            renderFullTranslation(
                fullTranslation
            );

            setView(
                'translation'
            );

            status.textContent =
                '✓ Done · cached';

        } catch (error) {
            console.error(
                '[HostedNovel Translator]',
                error
            );

            if (
                error?.name ===
                'AbortError'
            ) {
                status.textContent =
                    '⏹ Stopped · not cached';

                return;
            }

            status.textContent =
                '❌ Error';

            alert(
                'HostedNovel Translator\n\n' +
                (
                    error?.message ||
                    String(error)
                )
            );

        } finally {
            translating = false;

            currentRequest =
                null;

            currentReader =
                null;

            updateButtons();
        }
    }


    // =========================================================
    // Stop
    // =========================================================

    function stopTranslation() {
        if (
            !translating
        ) {
            return;
        }

        cancelled = true;

        try {
            currentRequest
                ?.abort();
        } catch {}

        try {
            currentReader
                ?.cancel()
                ?.catch?.(
                    () => {}
                );
        } catch {}

        status.textContent =
            '⏹ Stopping…';
    }


    // =========================================================
    // Initialization
    // =========================================================

    async function init() {
        status.textContent =
            'Finding chapter…';

        chapterBlocks =
            getChapterBlocks();


        /*
         * Save the original display styles so readers can
         * switch between versions as often as they like.
         */
        originalDisplays =
            new Map();

        for (
            const block
            of chapterBlocks
        ) {
            originalDisplays.set(
                block,
                block.style.display
            );
        }


        status.textContent =
            'Checking cache…';

        cacheKey =
            await buildCacheKey(
                chapterBlocks
            );

        cachedTranslation =
            loadCache();


        if (
            cachedTranslation
        ) {
            /*
             * Prepare the translation without displaying it.
             *
             * Keep the original text visible on page load.
             */
            createTranslationContainer();

            renderFullTranslation(
                cachedTranslation.translation
            );

            setView(
                'original'
            );

            status.textContent =
                '⚡ Translation cached';

        } else {
            status.textContent =
                '';

            setView(
                'original'
            );
        }

        updateButtons();

        console.log(
            '[HostedNovel Translator]',
            cachedTranslation
                ? 'Cached translation found'
                : 'No cached translation'
        );
    }


    // =========================================================
    // Events
    // =========================================================

    translateButton
        .addEventListener(
            'click',
            () => {
                /*
                 * When a cached translation exists, this button
                 * explicitly requests a new translation.
                 */
                translateChapter(
                    !!cachedTranslation
                );
            }
        );


    toggleButton
        .addEventListener(
            'click',
            toggleView
        );


    stopButton
        .addEventListener(
            'click',
            stopTranslation
        );


    try {
        await init();
    } catch (error) {
        console.error(
            '[HostedNovel Translator]',
            error
        );

        panel.remove();
    }

})();