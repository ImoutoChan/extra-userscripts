// ==UserScript==
// @name         IG Reel Downloader (Clean Inline Button)
// @namespace    ig-reel-dl
// @version      2.1
// @updateURL    https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/instagram-reel-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/instagram-reel-downloader.user.js
// @description  Adds a real inline download button next to Comment/Share that downloads best DASH video+audio
// @match        https://www.instagram.com/reel/*
// @match        https://www.instagram.com/p/*
// @match        https://www.instagram.com/*
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const style = document.createElement("style");
    style.textContent = `
    .igdl-spinner {
        width: 18px;
        height: 18px;
        border-radius: 50%;
        border: 2px solid currentColor;
        border-top-color: transparent;
        animation: igdlSpin 0.8s linear infinite;
        margin: 3px;
    }
    @keyframes igdlSpin {
        to { transform: rotate(360deg); }
    }`;
    document.head.appendChild(style);

    function deepSearch(obj, key) {
        if (!obj || typeof obj !== "object") return null;
        if (obj[key]) return obj[key];
        for (const k in obj) {
            const res = deepSearch(obj[k], key);
            if (res) return res;
        }
        return null;
    }

    function extractJson() {
        for (const s of document.scripts) {
            const t = s.textContent;
            if (!t) continue;
            if (t.includes("video_dash_manifest") || t.includes("all_video_dash_prefetch_representations")) {
                const match = t.match(/\{.*\}/s);
                if (!match) continue;
                try { return JSON.parse(match[0]); } catch {}
                try {
                    return JSON.parse(
                        match[0]
                            .replace(/undefined/g, "null")
                            .replace(/,}/g, "}")
                    );
                } catch {}
            }
        }
        return null;
    }

    // --- FORCE DOWNLOAD (fetch → blob → save) ---
    async function forceDownload(url, filename) {
        const resp = await fetch(url);
        const blob = await resp.blob();
        const blobURL = URL.createObjectURL(blob);

        const a = document.createElement("a");
        a.href = blobURL;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();

        URL.revokeObjectURL(blobURL);
    }

    function insertButton(videoURL, audioURL) {
        if (!videoURL && !audioURL) return;

        // Find comment button (more stable selector)
        const commentSvg = document.querySelector('svg[aria-label="Comment"]');
        if (!commentSvg) return;

        const bar = commentSvg.closest("div[role='button']").parentElement;
        // const bar = commentSvg.closest("section").querySelector("div.x78zum5.xdt5ytf");
        // const likeBtn = document.querySelector('svg[aria-label="Like"], svg[aria-label="Unlike"]');
        // const bar = likeBtn.closest("section").querySelector('div[role="button"]').parentElement;

        if (!bar) return;

        if (bar.querySelector(".igdl-button")) return;

        // Clone styles from like/comment/share wrapper
        const prototypeBtn = bar.children[0];

        // New wrapper
        const btnWrap = document.createElement("div");
        btnWrap.className = prototypeBtn.className + " igdl-button";
        btnWrap.style.cursor = "pointer";

        btnWrap.innerHTML = `
            <div class="${prototypeBtn.firstElementChild.className}">
                <svg aria-label="Download" width="24" height="24" viewBox="0 0 24 24"
                     fill="currentColor" class="x1lliihq x1n2onr6">
                    <path d="M12 3v14m0 0l-5-5m5 5l5-5"
                          stroke="currentColor" stroke-width="2"
                          stroke-linecap="round" stroke-linejoin="round" fill="none" />
                    <rect x="3" y="19" width="18" height="2" rx="1" fill="currentColor"/>
                </svg>
            </div>
        `;

        const originalInner = btnWrap.innerHTML;

        btnWrap.addEventListener("click", async () => {
            if (btnWrap.dataset.loading === "1") {
                return;
            }

            btnWrap.dataset.loading = "1";
            btnWrap.style.pointerEvents = "none";

            btnWrap.innerHTML = `
                <div class="${prototypeBtn.firstElementChild.className}">
                    <div class="igdl-spinner"></div>
                </div>
            `;

            try {
                const usernameEl = Array.from(document.querySelectorAll('a._a6hd[href^="/"][href$="/"]'))
                .find(a => {
                    const href = a.getAttribute("href") || "";

                    return /^\/[^\/]+\/$/.test(href) &&
                        !href.startsWith("/reels/") &&
                        !href.startsWith("/explore/") &&
                        !href.startsWith("/legal/") &&
                        !href.startsWith("/about/") &&
                        !href.startsWith("/privacy/") &&
                        !href.startsWith("/help/") &&
                        !href.startsWith("/web/") &&
                        !href.startsWith("/accounts/");
                });

                const username = usernameEl ? usernameEl.textContent.trim() : "unknown";

                const datetime = document.querySelector("time")?.getAttribute("datetime");
                const dateObj = datetime ? new Date(datetime) : new Date();
                const stamp = dateObj.toISOString().replace("T", " ").replace(/:/g, ".").slice(0, 19);

                const baseName = `${username} at ${stamp}`;

                await forceDownload(videoURL, `tomerge_video_${baseName}.mp4`);
                await forceDownload(audioURL, `tomerge_audio_${baseName}.m4a`);
            } finally {
                btnWrap.dataset.loading = "0";
                btnWrap.style.pointerEvents = "";
                btnWrap.innerHTML = originalInner;
            }
        });

        bar.insertBefore(btnWrap, bar.children[2]);
    }

    function process() {
        const json = extractJson();
        if (!json) return;

        const repsRoot = deepSearch(json, "all_video_dash_prefetch_representations");
        if (!repsRoot || !repsRoot[0] || !repsRoot[0].representations) return;
        const reps = repsRoot[0].representations;

        const bestVideo = reps.filter(r => r.mime_type === "video/mp4")
                              .sort((a,b) => b.bandwidth - a.bandwidth)[0]?.base_url;

        const bestAudio = reps.filter(r => r.mime_type === "audio/mp4")
                              .sort((a,b) => b.bandwidth - a.bandwidth)[0]?.base_url;

        insertButton(bestVideo, bestAudio);
    }

    const obs = new MutationObserver(() => {
        if (location.pathname.includes("/reel/") || location.pathname.includes("/p/"))
            process();
    });

    obs.observe(document.body, { childList: true, subtree: true });

    setTimeout(process, 1500);
})();
