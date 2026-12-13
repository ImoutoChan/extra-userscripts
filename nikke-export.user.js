// ==UserScript==
// @name         Shifty’s Pad — экспорт NIKKE в CSV
// @namespace    nikke-local-export
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/nikke-export.user.js
// @downloadURL  https://raw.githubusercontent.com/ImoutoChan/extra-userscripts/master/nikke-export.user.js
// @description  Скачивает список персонажей текущего игрового профиля с уровнями и экипировкой.
// @match        https://www.blablalink.com/shiftyspad/nikke-list*
// @grant        none
// @sandbox      raw
// @noframes
// @run-at       document-idle
// ==/UserScript==

(() => {
    "use strict";

    const host = "https://www.blablalink.com";
    const pagePath = "/shiftyspad/nikke-list";
    const controlId = "nikke-csv-export";
    const batchSize = 25;
    const slots = ["head", "torso", "arm", "leg"];
    const burstNames = { Step1: "I", Step2: "II", Step3: "III", AllStep: "I/II/III" };
    const weaponNames = {
        AR: "Assault Rifle", MG: "Machine Gun", RL: "Rocket Launcher",
        SG: "Shotgun", SMG: "Submachine Gun", SR: "Sniper Rifle",
    };

    if (location.origin !== host || location.pathname.replace(/\/$/, "") !== pagePath ||
        document.getElementById(controlId)) {
        return;
    }

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const indexBy = (rows, key) => new Map(
        Array.isArray(rows) ? rows.filter((row) => Number(row?.[key]) > 0).map((row) => [Number(row[key]), row]) : [],
    );

    async function connectToShiftysPad() {
        let pinia;
        for (let i = 0; i < 40 && !pinia; i += 1) {
            pinia = document.getElementById("app")?.__vue_app__?.config?.globalProperties?.$pinia;
            if (!pinia) await delay(250);
        }
        if (!pinia) {
            throw new Error("Shifty’s Pad ещё не загрузился. Обновите страницу и повторите экспорт.");
        }

        // Vite assigns short export names that can change at each deploy.
        const entry = [...document.querySelectorAll('script[type="module"][src]')]
            .map((script) => new URL(script.src))
            .find((url) => url.origin === host && /\/assets\/index-[\w-]+\.js$/.test(url.pathname));
        if (!entry) throw new Error("Не найден основной модуль Shifty’s Pad.");

        const response = await fetch(entry, { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) throw new Error("Не удалось прочитать основной модуль Shifty’s Pad.");
        const source = await response.text();
        const exports = [...source.matchAll(/\bexport\s*\{([^{}]+)\}/g)].at(-1)?.[1] ?? "";
        const aliases = new Map();
        for (const declaration of exports.split(",")) {
            const match = declaration.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
            if (match) aliases.set(match[1], match[2] ?? match[1]);
        }

        // Import the entry point already used by this tab and reuse its authenticated client.
        const modules = await import(entry.href);
        const useUserStore = modules[aliases.get("useUserStore")];
        const client = modules[aliases.get("http$1")];
        const resourceUrl = modules[aliases.get("getIngameResourceUrl")];
        if (typeof useUserStore !== "function" || typeof client?.request !== "function" ||
            typeof resourceUrl !== "function") {
            throw new Error("Shifty’s Pad изменил клиентский модуль. Скрипт нужно обновить.");
        }
        return { store: useUserStore(pinia), client, resourceUrl };
    }

    async function readGame(client, endpoint, data) {
        try {
            return await client.request({
                method: data === undefined ? "get" : "post",
                url: `game/${endpoint}`,
                data,
                timeout: 15_000,
                ignore_toast: true,
            });
        } catch (error) {
            const code = error?.response?.status ?? error?.code;
            const status = Number.isInteger(Number(code)) ? ` (код ${code})` : "";
            throw new Error(`Не удалось получить данные Shifty’s Pad${status}. Проверьте вход и повторите экспорт.`);
        }
    }

    async function readProfile(store, client) {
        try {
            await store.initUser();
        } catch {
            throw new Error("Войдите в Blablalink и снова откройте список персонажей.");
        }
        const openId = store.intl_open_id;
        if (typeof openId !== "string" || !openId.trim()) {
            throw new Error("Shifty’s Pad не загрузил данные аккаунта. Проверьте вход в Blablalink.");
        }
        const roleState = store.self_shifty_user?.user_role_info;
        const savedRole = roleState?.value ?? roleState;
        const role = Number(savedRole?.area_id) > 0
            ? savedRole
            : (await readGame(client, "proxy/Game/GetSavedRoleInfo"))?.role_info;
        const areaId = Number(role?.area_id);
        if (!Number.isInteger(areaId) || areaId <= 0) {
            throw new Error("Выберите игровой сервер и привяжите профиль в Shifty’s Pad.");
        }
        return { intl_open_id: openId, nikke_area_id: areaId };
    }

    async function readRoster(client, profile, setStatus) {
        const roster = (await readGame(client, "proxy/Game/GetUserCharacters", profile))?.characters;
        if (!Array.isArray(roster) || roster.some((row) => !(Number(row?.name_code) > 0))) {
            throw new Error("Shifty’s Pad вернул список персонажей в неизвестном формате.");
        }
        if (roster.length === 0) throw new Error("В выбранном профиле нет персонажей для экспорта.");
        const characters = indexBy(roster, "name_code");
        if (characters.size !== roster.length) {
            throw new Error("Shifty’s Pad вернул повторяющиеся ID персонажей.");
        }

        const codes = [...characters.keys()];
        const details = new Map();
        for (let i = 0; i < codes.length; i += batchSize) {
            const batch = codes.slice(i, i + batchSize);
            setStatus(`Характеристики ${i + 1}–${i + batch.length} из ${codes.length}…`);
            const data = await readGame(client, "proxy/Game/GetUserCharacterDetails", {
                ...profile,
                name_codes: batch,
            });
            const byCode = indexBy(data?.character_details, "name_code");
            for (const code of batch) {
                if (!byCode.has(code)) throw new Error(`Shifty’s Pad пропустил характеристики NIKKE #${code}. Повторите экспорт.`);
                details.set(code, byCode.get(code));
            }
            if (i + batchSize < codes.length) await delay(300);
        }
        return { characters, details };
    }

    async function readDictionaries(resourceUrl, characters, details) {
        async function read(path) {
            try {
                const url = new URL(resourceUrl(path));
                if (url.origin !== "https://sg-tools-cdn.blablalink.com") return null;
                const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(10_000) });
                return response.ok ? await response.json() : null;
            } catch {
                return null;
            }
        }

        // Use the same English catalogue and item tables for every browser language.
        const [nikkeRows, equipTable, optionRows] = await Promise.all([
            read("/character/en/nikke_list_en_v2.json"),
            read("/equip/ItemEquipTable-en.json"),
            read("/equip/equip_option_table_v2-en.json"),
        ]);
        const nikke = indexBy(nikkeRows, "name_code");
        const gear = indexBy(equipTable?.records, "id");
        const options = new Map();
        for (const group of Array.isArray(optionRows) ? optionRows : []) {
            if (!Array.isArray(group?.state_effect_id_list) || !group.description_localkey) continue;
            const tier = group.id % 10;
            const offset = tier >= 1 && tier <= 3 ? (tier - 1) * 5 : 0;
            group.state_effect_id_list.forEach((id, i) => {
                options.set(Number(id), `${group.description_localkey} Lv.${offset + i + 1}`);
            });
        }

        const jobs = new Map();
        for (const row of details.values()) {
            for (const [kind, tid] of [
                ["cube", row.harmony_cube_tid],
                ["cube", row.arena_harmony_cube_tid],
                ["favorite", row.favorite_item_tid],
            ]) {
                if (Number(tid) > 0) jobs.set(`${kind}_${Number(tid)}`, `/equip/en/${kind}_${Number(tid)}.json`);
            }
        }
        const missingCodes = [...characters.keys()].filter((code) => !nikke.has(code));
        if (missingCodes.length) {
            const idMap = indexBy(await read("/character/character_id_map.json"), "name_code");
            for (const code of missingCodes) {
                const resourceId = idMap.get(code)?.resource_id;
                if (resourceId) jobs.set(code, `/roledata/${resourceId}-v2-en.json`);
            }
        }

        const items = new Map();
        const lookups = [...jobs];
        for (let i = 0; i < lookups.length; i += 6) {
            await Promise.all(lookups.slice(i, i + 6).map(async ([key, path]) => {
                const row = await read(path);
                if (row && typeof key === "number") nikke.set(key, row);
                else if (row) items.set(key, row);
            }));
        }
        return { nikke, gear, options, items };
    }

    function buildCsv(characters, details, dictionaries) {
        const { nikke, gear, options, items } = dictionaries;
        const missing = new Set();
        function nameOrId(id, name, kind) {
            if (!(Number(id) > 0)) return "";
            if (typeof name === "string" && name.trim()) return name;
            missing.add(`${kind}:${id}`);
            return `#${id}`;
        }

        const columns = [
            "name", "name_code", "rarity", "class", "weapon", "element", "corporation", "burst",
            "level", "power", "limit_break_stars", "core_enhancement", "bond_lv", "skill1_lv",
            "skill2_lv", "burst_skill_lv", "cube", "cube_lv", "arena_cube", "arena_cube_lv", "doll", "doll_lv",
            ...slots.flatMap((slot) => ["gear", "tier", "lv", "ol1", "ol2", "ol3"].map((key) => `${slot}_${key}`)),
        ];
        const rows = [...characters.entries()].map(([code, summary]) => {
            const character = nikke.get(code);
            const detail = details.get(code);
            const cube = items.get(`cube_${Number(detail.harmony_cube_tid)}`);
            const arenaCube = items.get(`cube_${Number(detail.arena_harmony_cube_tid)}`);
            const doll = items.get(`favorite_${Number(detail.favorite_item_tid)}`);
            const dollLevel = Number(detail.favorite_item_tid) > 0 ? detail.favorite_item_lv : "";
            const core = summary.core ?? detail.core;
            const weaponType = character?.shot_id?.element?.weapon_type;
            return [
                nameOrId(code, character?.name_localkey?.name ?? character?.name_localkey, "nikke"),
                code, character?.original_rare, character?.class,
                weaponNames[weaponType] ?? character?.shot_detail?.name_localkey ?? weaponType,
                character?.element_id?.element?.element ?? character?.element_details?.[0]?.element,
                character?.corporation, burstNames[character?.use_burst_skill] ?? character?.use_burst_skill,
                summary.lv, summary.combat ?? detail.combat, summary.grade ?? detail.grade,
                Number(core) === 7 ? "MAX" : core,
                detail.attractive_lv, detail.skill1_lv, detail.skill2_lv, detail.ulti_skill_lv,
                nameOrId(detail.harmony_cube_tid, cube?.name_localkey, "cube"),
                Number(detail.harmony_cube_tid) > 0 ? detail.harmony_cube_lv : "",
                nameOrId(detail.arena_harmony_cube_tid, arenaCube?.name_localkey, "cube"),
                Number(detail.arena_harmony_cube_tid) > 0 ? detail.arena_harmony_cube_lv : "",
                nameOrId(detail.favorite_item_tid, doll?.name_localkey, "favorite"),
                doll?.favorite_rare === "SSR" && Number.isInteger(dollLevel) ? `Phase ${dollLevel + 1}` : dollLevel,
                ...slots.flatMap((slot) => {
                    const id = Number(detail[`${slot}_equip_tid`]);
                    const item = gear.get(id);
                    return [
                        nameOrId(id, item?.name_localkey, "gear"),
                        id > 0 ? detail[`${slot}_equip_tier`] ?? item?.item_rare : "",
                        id > 0 ? detail[`${slot}_equip_lv`] : "",
                        ...[1, 2, 3].map((i) => {
                            const optionId = Number(detail[`${slot}_equip_option${i}_id`]);
                            return nameOrId(optionId, options.get(optionId), "overload");
                        }),
                    ];
                }),
            ];
        });

        function escapeCell(value) {
            let cell = String(value ?? "");
            if (typeof value === "string" && /^\s*[=+\-@]|^[\t\r\n]/.test(cell)) cell = `'${cell}`;
            return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
        }
        const csv = [columns, ...rows].map((row) => row.map(escapeCell).join(",")).join("\r\n") + "\r\n";
        return { csv, missing: missing.size };
    }

    function downloadCsv(csv) {
        const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = `nikke-${new Date().toLocaleDateString("sv-SE")}.csv`;
        document.body.append(link);
        try {
            link.click();
        } finally {
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);
        }
    }

    const controls = document.createElement("div");
    controls.id = controlId;
    controls.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:calc(100vw - 32px);padding:10px;border-radius:8px;background:#19212e;color:white;font:14px/1.4 system-ui;box-shadow:0 2px 12px #0006";
    const button = document.createElement("button");
    button.textContent = "Скачать NIKKE CSV";
    button.style.cssText = "display:block;padding:8px 12px;border:0;border-radius:5px;background:#2863cc;color:white;cursor:pointer";
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    const setStatus = (message) => { status.textContent = message; };
    controls.append(button, status);
    document.body.append(controls);

    button.addEventListener("click", async () => {
        if (button.disabled) return;
        button.disabled = true;
        setStatus("Подключаюсь к Shifty’s Pad…");
        try {
            const { store, client, resourceUrl } = await connectToShiftysPad();
            const profile = await readProfile(store, client);
            const { characters, details } = await readRoster(client, profile, setStatus);
            setStatus("Загружаю справочники экипировки и предметов…");
            const dictionaries = await readDictionaries(resourceUrl, characters, details);
            const { csv, missing } = buildCsv(characters, details, dictionaries);
            downloadCsv(csv);
            const note = missing ? ` Справочных названий не найдено: ${missing}.` : "";
            setStatus(`Файл подготовлен. Персонажей: ${characters.size}.${note}`);
        } catch (error) {
            setStatus(error.message || "Не удалось подготовить CSV.");
        } finally {
            button.disabled = false;
        }
    });
})();
