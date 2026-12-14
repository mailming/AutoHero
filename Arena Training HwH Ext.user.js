// ==UserScript==
// @name         Arena Training HwH Ext
// @namespace    HeroWarsHelper.ArenaTraining
// @version      1.35.7
// @description  Arena training + Counter Suggest + Titan Arena demo training (HWDaily defenses)
// @author       AutoHero
// @match        https://www.hero-wars.com/*
// @match        https://apps-1701433570146040.apps.fbsbx.com/*
// @grant        none
// @run-at       document-end
// @downloadURL https://github.com/mailming/AutoHero/raw/refs/heads/develop/Arena%20Training%20HwH%20Ext.user.js
// @updateURL    https://github.com/mailming/AutoHero/raw/refs/heads/develop/Arena%20Training%20HwH%20Ext.user.js
// ==/UserScript==

(function() {
    'use strict';

    const EXTENSION_NAME = 'Arena Training Extension';
    const EXTENSION_VERSION = '1.35.7';
    const BRIDGE_URL = 'http://127.0.0.1:9876';
    const EXTENSION_AUTHOR = 'AutoHero';
    const AUTO_START_CHECKBOX = 'autoArenaTraining';
    /** Minimum settle time after load before auto-start may begin waiting on Auto Daily. */
    const AUTO_START_DELAY_MS = 5 * 60_000;
    /** How often to re-check while Auto Daily / dungeon / AutoBattle block training (auto-start + loop yield). */
    const HIGHER_PRIORITY_POLL_MS = 5 * 60_000;
    /** Retry binding Auto Arena Training checkbox until HWH settings UI exists. */
    const AUTO_START_BIND_RETRY_MS = 500;
    const AUTO_START_BIND_RETRY_MAX_MS = 60_000;
    /** Default ms to yield between BattleCalc samples (override with window.HWH_ARENA_TRAINING_YIELD_MS). */
    const DEFAULT_TRAINING_YIELD_MS = 16;
    /** How often pause-wait polls for resume/stop. */
    const PAUSE_POLL_MS = 250;
    /** How many top-arena foes the Counters menu picker loads. */
    const COUNTERS_PICKER_LIMIT = 12;
    /** ASCII-safe transport icons (userscript managers can mangle UTF-8). */
    const TRAIN_ICON = {
        play: '\u25B6',   // ▶
        pause: '\u23F8',  // ⏸
        stop: '\u25A0',   // ■
    };
    const TRANSPORT_SYNC_MS = 1000;
    let autoStartTimer = null;
    let autoStartWaitToken = 0;

    /** Game GUI fields may throw if a widget was destroyed (e.g. null.wid). */
    function forEachObjectValue(obj, fn) {
        if (!obj || typeof obj !== 'object') return;
        let keys;
        try {
            keys = Object.keys(obj);
        } catch {
            return;
        }
        for (const key of keys) {
            let value;
            try {
                value = obj[key];
            } catch {
                continue;
            }
            try {
                fn(value, key);
            } catch {
                // skip
            }
        }
    }

    function safeObjectValues(obj) {
        const out = [];
        forEachObjectValue(obj, (value) => {
            if (value != null) out.push(value);
        });
        return out;
    }

    function registerI18n() {
        if (!window.HWHData?.i18nLangData) {
            return false;
        }
        Object.assign(window.HWHData.i18nLangData.en, {
            AUTO_ARENA_TRAINING: 'Auto Arena Training',
            AUTO_ARENA_TRAINING_TITLE: 'Auto-start arena training after Auto Daily finishes (including dungeon); lowest priority',
        });
        Object.assign(window.HWHData.i18nLangData.ru, {
            AUTO_ARENA_TRAINING: 'Авто-тренировка арены',
            AUTO_ARENA_TRAINING_TITLE: 'Автозапуск тренировки арены после Auto Daily (включая данж); самый низкий приоритет',
        });
        return true;
    }

    function createAutoStartCheckboxDefinition() {
        return {
            get label() {
                return window.HWHFuncs?.I18N?.('AUTO_ARENA_TRAINING') || 'Auto Arena Training';
            },
            cbox: null,
            get title() {
                return window.HWHFuncs?.I18N?.('AUTO_ARENA_TRAINING_TITLE')
                    || 'Auto-start arena training after Auto Daily finishes (including dungeon); lowest priority';
            },
            default: false,
        };
    }

    /**
     * Auto Daily / AutoBattle invoked SimLab, Counter Suggest, or ToE train — must not yield to the
     * same Auto Daily flags (avoids deadlock while Arena/ToE tasks run inline training).
     */
    function isInlineAutoDailyArenaTraining() {
        return Number(window.HWH_ARENA_TRAINING_INLINE_DEPTH) > 0;
    }

    /** True while Auto Daily / AutoBattle / dungeon should outrank background arena training. */
    function isHigherPriorityBusy() {
        return !!(
            window.HWH_AUTO_DAILY_RUNNING
            || window.HWH_AUTO_DAILY_DO_ALL_RUNNING
            || window.HWH_AUTOBATTLE_RUNNING
            || window.HWH_DUNGEON_RUNNING
            || window.HWH_DUNGEON_BATTLE_OPEN
        );
    }

    /** Yield loop / auto-start wait — skip while Auto Daily is running nested Counter Suggest / SimLab. */
    function shouldDeferToHigherPriorityWork() {
        return isHigherPriorityBusy() && !isInlineAutoDailyArenaTraining();
    }

    function describeHigherPriorityBusy() {
        const parts = [];
        if (window.HWH_AUTO_DAILY_RUNNING || window.HWH_AUTO_DAILY_DO_ALL_RUNNING) parts.push('Auto Daily');
        if (window.HWH_AUTOBATTLE_RUNNING) parts.push('AutoBattle');
        if (window.HWH_DUNGEON_RUNNING || window.HWH_DUNGEON_BATTLE_OPEN) parts.push('Dungeon');
        return parts.join(' + ') || 'higher-priority work';
    }

    /**
     * Poll until higher-priority flags clear or shouldCancel() is true.
     * onBeginWait(busyLabel) runs once per wait session (log / progress).
     */
    async function delayWhileHigherPriorityBusy({
        shouldCancel = () => false,
        onBeginWait = null,
        scheduleSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    } = {}) {
        let announced = false;
        while (shouldDeferToHigherPriorityWork()) {
            if (shouldCancel()) {
                return false;
            }
            if (!announced) {
                announced = true;
                onBeginWait?.(describeHigherPriorityBusy());
            }
            await scheduleSleep(HIGHER_PRIORITY_POLL_MS);
            if (shouldCancel()) {
                return false;
            }
        }
        return true;
    }

    function registerSettingsCheckbox() {
        if (!window.HWHData?.checkboxes) {
            return false;
        }
        registerI18n();
        const { checkboxes } = window.HWHData;
        if (checkboxes[AUTO_START_CHECKBOX]) {
            return true;
        }

        const entry = createAutoStartCheckboxDefinition();
        const reordered = {};
        for (const name in checkboxes) {
            reordered[name] = checkboxes[name];
            if (name === 'sendExpedition') {
                reordered[AUTO_START_CHECKBOX] = entry;
            }
        }
        if (!reordered[AUTO_START_CHECKBOX]) {
            reordered[AUTO_START_CHECKBOX] = entry;
        }
        for (const name of Object.keys(checkboxes)) {
            delete checkboxes[name];
        }
        Object.assign(checkboxes, reordered);
        return true;
    }

    let registerSettingsInterval = null;
    if (typeof window !== 'undefined') {
        registerSettingsInterval = setInterval(() => {
            if (registerSettingsCheckbox()) {
                clearInterval(registerSettingsInterval);
            }
        }, 50);
    }

    function readSavedAutoStart(HWHFuncs) {
        const checkboxDef = window.HWHData?.checkboxes?.[AUTO_START_CHECKBOX];
        const fallback = checkboxDef?.default === true;
        return !!HWHFuncs?.getSaveVal?.(AUTO_START_CHECKBOX, fallback);
    }

    function syncAutoStartCheckboxFromSave(HWHFuncs, checkbox) {
        if (!checkbox) return false;
        checkbox.dataset.name = AUTO_START_CHECKBOX;
        if (checkbox.dataset.arenaTrainingSynced === '1') {
            return !!checkbox.checked;
        }
        // HWH may create the cbox with default=false before our saved value is applied.
        checkbox.checked = readSavedAutoStart(HWHFuncs);
        checkbox.dataset.arenaTrainingSynced = '1';
        return !!checkbox.checked;
    }

    function ensureSettingsCheckboxUI(HWHFuncs) {
        registerSettingsCheckbox();
        const checkboxDef = window.HWHData?.checkboxes?.[AUTO_START_CHECKBOX];
        if (!checkboxDef) {
            return null;
        }

        if (!checkboxDef.cbox) {
            const scriptMenu = window.HWHClasses?.ScriptMenu?.getInst?.();
            const settingsDetails = document.querySelector('details.scriptMenu_Details[data-name="settings"]');
            if (!scriptMenu || !settingsDetails) {
                return null;
            }

            checkboxDef.cbox = scriptMenu.addCheckbox(checkboxDef.label, checkboxDef.title, settingsDetails);

            const expeditionCheckbox = window.HWHData.checkboxes.sendExpedition?.cbox;
            if (expeditionCheckbox && checkboxDef.cbox) {
                const expeditionRow = expeditionCheckbox.closest('.scriptMenu_divInput');
                const autoRow = checkboxDef.cbox.closest('.scriptMenu_divInput');
                if (expeditionRow && autoRow && expeditionRow.nextSibling !== autoRow) {
                    expeditionRow.parentNode.insertBefore(autoRow, expeditionRow.nextSibling);
                }
            }
        }

        if (!checkboxDef.cbox) {
            return null;
        }

        syncAutoStartCheckboxFromSave(HWHFuncs, checkboxDef.cbox);

        if (checkboxDef.cbox.dataset.arenaTrainingSaveBound !== '1') {
            checkboxDef.cbox.dataset.arenaTrainingSaveBound = '1';
            checkboxDef.cbox.addEventListener('change', function onAutoStartToggle() {
                HWHFuncs.setSaveVal?.(AUTO_START_CHECKBOX, this.checked);
            });
        }

        return checkboxDef.cbox;
    }

    function clearAutoStartTimer() {
        autoStartWaitToken += 1;
        if (autoStartTimer != null) {
            clearTimeout(autoStartTimer);
            autoStartTimer = null;
        }
    }

    function isAutoStartEnabled(HWHFuncs) {
        const checkboxDef = window.HWHData?.checkboxes?.[AUTO_START_CHECKBOX];
        if (checkboxDef?.cbox) {
            // Keep persisted value aligned with the live checkbox.
            return !!checkboxDef.cbox.checked;
        }
        return readSavedAutoStart(HWHFuncs);
    }

    async function waitForHigherPriorityIdle(HWHFuncs, waitToken) {
        const ok = await delayWhileHigherPriorityBusy({
            shouldCancel: () => waitToken !== autoStartWaitToken || !isAutoStartEnabled(HWHFuncs),
            onBeginWait: (busyLabel) => {
                console.log(`[Arena Training] Waiting for ${busyLabel} to finish before auto-start`);
                HWHFuncs.setProgress?.(`Arena Training: waiting for ${busyLabel}...`, true);
            },
            scheduleSleep: (ms) => new Promise((resolve) => {
                autoStartTimer = setTimeout(() => {
                    autoStartTimer = null;
                    resolve();
                }, ms);
            }),
        });
        return ok && waitToken === autoStartWaitToken && isAutoStartEnabled(HWHFuncs);
    }

    function scheduleAutoStart(training, HWHFuncs) {
        clearAutoStartTimer();
        // Make sure checkbox/save are reconciled before deciding.
        ensureSettingsCheckboxUI(HWHFuncs);
        if (!isAutoStartEnabled(HWHFuncs)) {
            console.log('[Arena Training] Auto-start not enabled (checkbox/save off)');
            return;
        }

        const waitToken = autoStartWaitToken;
        console.log(
            `[Arena Training] Auto-start scheduled in ${Math.round(AUTO_START_DELAY_MS / 1000)}s `
            + '(then waits for Auto Daily / dungeon to finish)'
        );
        autoStartTimer = setTimeout(async () => {
            autoStartTimer = null;
            if (waitToken !== autoStartWaitToken || !isAutoStartEnabled(HWHFuncs)) {
                console.log('[Arena Training] Auto-start cancelled before start (disabled or rescheduled)');
                return;
            }

            // Keep yielding to Auto Daily / dungeon / AutoBattle until they stay idle.
            while (true) {
                const canStart = await waitForHigherPriorityIdle(HWHFuncs, waitToken);
                if (!canStart) {
                    console.log('[Arena Training] Auto-start cancelled while waiting for higher-priority work');
                    return;
                }

                const status = training.getStatus?.() || {};
                if (status.running || status.loopRunning) {
                    console.log('[Arena Training] Auto-start skipped — training already running', {
                        running: !!status.running,
                        loopRunning: !!status.loopRunning,
                        paused: !!status.paused,
                    });
                    return;
                }
                if (isHigherPriorityBusy()) {
                    console.log('[Arena Training] Higher-priority work restarted; waiting again');
                    continue;
                }

                console.log('[Arena Training] Auto-starting training loop (Auto Daily idle)');
                HWHFuncs.setProgress('Arena Training: auto-starting loop...', true);
                try {
                    const started = training.startLoop({ label: 'auto-loop', opponentSource: 'topGet' });
                    if (started?.started === false) {
                        console.warn('[Arena Training] Auto-start startLoop declined:', started.message || started);
                    }
                } catch (error) {
                    console.error('[Arena Training] Auto-start startLoop failed:', error);
                    HWHFuncs.setProgress?.(
                        `Arena Training: auto-start failed — ${error?.message || error}`,
                        true
                    );
                }
                return;
            }
        }, AUTO_START_DELAY_MS);
    }

    function bindAutoStartCheckbox(training, HWHFuncs) {
        const tryBind = () => {
            const checkbox = ensureSettingsCheckboxUI(HWHFuncs);
            if (!checkbox) {
                return false;
            }
            if (checkbox.dataset.arenaTrainingBound !== '1') {
                checkbox.dataset.arenaTrainingBound = '1';
                checkbox.addEventListener('change', () => {
                    scheduleAutoStart(training, HWHFuncs);
                });
            }
            scheduleAutoStart(training, HWHFuncs);
            return true;
        };

        if (tryBind()) {
            return;
        }

        console.log('[Arena Training] Settings checkbox not ready — retrying auto-start bind');
        const startedAt = Date.now();
        const retry = setInterval(() => {
            if (tryBind() || Date.now() - startedAt > AUTO_START_BIND_RETRY_MAX_MS) {
                clearInterval(retry);
            }
        }, AUTO_START_BIND_RETRY_MS);
    }

    const CONSTANTS = {
        BATTLE_VERSION: 296,
        DEFAULT_PET_ID: 6005,
        PET_NAMES: {
            6000: 'Fenris', 6001: 'Oliver', 6002: 'Merlin', 6003: 'Mara', 6004: 'Cain',
            6005: 'Albus', 6006: 'Axel', 6007: 'Biscuit', 6008: 'Khorus', 6009: 'Vex',
            6011: 'Robin',
        },
        HERO_NAMES: {
            71: 'Fluffy', 72: 'Byrna', 73: 'Adam', 74: 'Somna', 75: 'Eva', 76: 'Wodryn',
        },
        DEFAULT_SIMULATIONS: 10,
        DEFAULT_MAX_COMBOS: 40,
        /** Cap C(heroPool,5)×pets when searchUntilTarget would otherwise be unbounded. */
        DEFAULT_MAX_GENERATED_COMBOS: 400,
        DEFAULT_POOL_SIZE: 12,
        DEFAULT_TARGET_WIN_RATE: 90,
        DEFAULT_USER_TEAM_TARGET_WIN_RATE: 70,
        DEFAULT_SKIP_CACHE_MIN_WIN_RATE: 90,
        DEFAULT_SKIP_CACHE_MAX_AGE_DAYS: 30,
        DEFAULT_META_TEAMS_LIMIT: 0,
        /** Keep only this many compact round summaries in loopSession (bridge already has full saves). */
        MAX_LOOP_ROUNDS_IN_MEMORY: 40,
    };

    function buildComboKey(heroIds, pet, banner = 0) {
        const heroes = (Array.isArray(heroIds) ? heroIds : [])
            .map(Number)
            .filter((id) => id > 0 && id < 6000)
            .slice(0, 5);
        return `${heroes.join(',')}|${Number(pet) || 0}|${Number(banner) || 0}`;
    }

    function buildTitanComboKey(titanIds) {
        const titans = (Array.isArray(titanIds) ? titanIds : [])
            .map(Number)
            .filter((id) => id >= TITAN_ID_MIN && id < TITAN_ID_MAX + 1000)
            .slice(0, 5);
        return `titan:${titans.join(',')}`;
    }

    function pickFavor(heroIds, arenaFavor = {}) {
        const favor = {};
        for (const heroId of heroIds) {
            const key = String(heroId);
            if (arenaFavor[key] != null) favor[key] = Number(arenaFavor[key]);
            else if (arenaFavor[heroId] != null) favor[key] = Number(arenaFavor[heroId]);
        }
        return favor;
    }

    function resolveHeroName(heroId, cheats, lib) {
        const id = Number(heroId);
        if (!Number.isFinite(id)) return String(heroId);
        try {
            const key = id >= 6000 && id < 7000
                ? `LIB_PET_NAME_${id}`
                : `LIB_HERO_NAME_${id}`;
            const translated = cheats?.translate?.(key);
            if (translated && translated !== key) return translated;
            const data = lib?.getData?.('hero');
            const hero = data?.[id] || data?.[String(id)];
            if (hero?.name || hero?.caption) return hero.name || hero.caption;
        } catch {
            // fall through
        }
        if (id >= 6000 && id < 7000) return CONSTANTS.PET_NAMES[id] || `Pet ${id}`;
        return CONSTANTS.HERO_NAMES[id] || `Hero ${id}`;
    }

    function formatLineupShort(heroIds, pet, nameFn) {
        const heroes = (Array.isArray(heroIds) ? heroIds : [])
            .map(Number)
            .filter((id) => id > 0 && id < 6000)
            .slice(0, 5)
            .map((id) => (typeof nameFn === 'function' ? nameFn(id) : String(id)));
        const petId = Number(pet) || 0;
        const petBit = petId >= 6000
            ? ` +${typeof nameFn === 'function' ? nameFn(petId) : petId}`
            : '';
        return `${heroes.join(', ') || '—'}${petBit}`;
    }

    function formatTeamLineup(team, nameFn) {
        const resolve = typeof nameFn === 'function'
            ? nameFn
            : (id) => resolveHeroName(id, window.cheats, window.lib);
        return formatLineupShort(team?.heroes || team?.units, team?.pet, resolve);
    }

    /** BattleCalc returns huge battleLogs + battleData; never retain those past a single sample. */
    function slimEndDemoPayload(calcResult) {
        if (!calcResult) return null;
        return {
            result: {
                win: !!calcResult.result?.win,
                stars: Number(calcResult.result?.stars) || 0,
            },
            progress: calcResult.progress || null,
        };
    }

    function slimSimulationSample(sample) {
        if (!sample) return { win: false, battleTime: 0 };
        return {
            win: !!sample.win,
            battleTime: Number(sample.battleTime) || 0,
            ...(sample.error ? { error: String(sample.error) } : {}),
        };
    }

    function slimRankingEntry(entry) {
        if (!entry || typeof entry !== 'object') return entry;
        const sims = Array.isArray(entry.simulations)
            ? entry.simulations.map(slimSimulationSample)
            : undefined;
        const bannerStones = entry.bannerStones && typeof entry.bannerStones === 'object'
            ? entry.bannerStones
            : undefined;
        return {
            rank: entry.rank,
            heroes: entry.heroes,
            heroNames: entry.heroNames,
            pet: entry.pet,
            banner: entry.banner,
            ...(bannerStones ? { bannerStones } : {}),
            favor: entry.favor,
            source: entry.source,
            wins: entry.wins,
            losses: entry.losses,
            winRate: entry.winRate,
            averageBattleTime: entry.averageBattleTime,
            ...(sims ? { simulations: sims } : {}),
        };
    }

    /** Drop heavy fields before JSON.stringify / long-lived retention. */
    function slimTrainingResult(result) {
        if (!result || typeof result !== 'object') return result;
        const slim = { ...result };
        if (Array.isArray(slim.rankings)) {
            slim.rankings = slim.rankings.map(slimRankingEntry);
        }
        if (slim.best && typeof slim.best === 'object') {
            const { simulations, ...bestRest } = slim.best;
            slim.best = {
                ...bestRest,
                ...(Array.isArray(simulations)
                    ? { simulations: simulations.map(slimSimulationSample) }
                    : {}),
            };
        }
        if (Array.isArray(slim.pairAttempts)) {
            slim.pairAttempts = slim.pairAttempts.map((attempt) => ({
                attempt: attempt.attempt,
                type: attempt.type,
                winRate: attempt.result?.best?.winRate
                    ?? attempt.result?.rankings?.[0]?.winRate
                    ?? attempt.result?.cachedWinRate
                    ?? null,
                skipped: !!attempt.result?.skipped,
                skipReason: attempt.result?.skipReason,
                counterKey: attempt.counterLineup
                    ? `${(attempt.counterLineup.heroes || []).join(',')}:${attempt.counterLineup.pet}`
                    : undefined,
            }));
        }
        return slim;
    }

    /** Tiny in-memory loop history after bridge save (avoids multi-GB round growth). */
    function summarizeRoundForMemory(result) {
        if (!result || typeof result !== 'object') return result;
        const top = result.rankings?.[0] || result.best || null;
        return {
            sessionId: result.sessionId || null,
            round: result.round ?? null,
            label: result.label || null,
            skipped: !!result.skipped,
            skipReason: result.skipReason || null,
            targetMet: !!result.targetMet,
            stoppedBecause: result.stoppedBecause || null,
            completedAt: result.completedAt || null,
            error: result.error || null,
            opponent: result.opponent
                ? {
                    userId: result.opponent.userId,
                    name: result.opponent.name,
                    place: result.opponent.place,
                    source: result.opponent.source,
                }
                : undefined,
            topWinRate: top?.winRate ?? result.cachedBestWinRate ?? result.cachedWinRate ?? null,
            testedCombos: Array.isArray(result.rankings) ? result.rankings.length : null,
        };
    }

    function pushLoopRound(loopSession, result, { keepFull = false } = {}) {
        if (!loopSession) return;
        const entry = keepFull ? slimTrainingResult(result) : summarizeRoundForMemory(result);
        loopSession.rounds.push(entry);
        const maxRounds = CONSTANTS.MAX_LOOP_ROUNDS_IN_MEMORY;
        if (loopSession.rounds.length > maxRounds) {
            loopSession.rounds.splice(0, loopSession.rounds.length - maxRounds);
        }
    }

    function getTestFightCount(readInput, fallback) {
        const raw = parseInt(typeof readInput === 'function' ? readInput('countTestBattle') : readInput, 10);
        if (Number.isFinite(raw) && raw >= 1) {
            return raw;
        }
        const fallbackCount = parseInt(fallback, 10);
        if (Number.isFinite(fallbackCount) && fallbackCount >= 1) {
            return fallbackCount;
        }
        return CONSTANTS.DEFAULT_SIMULATIONS;
    }

    function randomInt(min, max) {
        return Math.floor(Math.random() * (max - min + 1) + min);
    }

    /**
     * Yield so clicks/paint/network outrank training BattleCalc.
     * Prefers scheduler.yield / background postTask; falls back to idle / setTimeout(0).
     * Extra delay defaults to 16ms; raise with `window.HWH_ARENA_TRAINING_YIELD_MS = 50` (or set 0 to disable).
     */
    async function yieldForUi() {
        try {
            if (typeof scheduler?.yield === 'function') {
                await scheduler.yield();
            } else if (typeof scheduler?.postTask === 'function') {
                await scheduler.postTask(() => {}, { priority: 'background' });
            } else if (typeof requestIdleCallback === 'function') {
                await new Promise((resolve) => {
                    let done = false;
                    const finish = () => {
                        if (done) return;
                        done = true;
                        resolve();
                    };
                    requestIdleCallback(finish, { timeout: 32 });
                    setTimeout(finish, 48);
                });
            } else {
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        } catch (_) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const configured = typeof window !== 'undefined' ? window.HWH_ARENA_TRAINING_YIELD_MS : undefined;
        const extraMs = configured === undefined
            ? DEFAULT_TRAINING_YIELD_MS
            : Number(configured);
        if (Number.isFinite(extraMs) && extraMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, extraMs));
        }
    }

    /** Run a sync block as a low-priority task so queued UI work can run first. */
    function runAsBackgroundTask(fn) {
        return new Promise((resolve, reject) => {
            const run = () => {
                try {
                    fn(resolve, reject);
                } catch (error) {
                    reject(error);
                }
            };
            if (typeof scheduler?.postTask === 'function') {
                scheduler.postTask(run, { priority: 'background' }).catch(() => setTimeout(run, 0));
            } else {
                setTimeout(run, 0);
            }
        });
    }

    async function calcBattleCopy(battleData, seed, battleCalc, resolveBattleType, isValidBattleResult) {
        // Let the browser flush input/paint before the CPU-heavy BattleCalc.
        await yieldForUi();
        return runAsBackgroundTask((resolve, reject) => {
            const battle = structuredClone(battleData);
            if (seed != null) {
                battle.seed = seed;
            }
            const battleType = battle?.effects?.battleConfig ?? battle?.type ?? 'arena';
            try {
                battleCalc(battle, resolveBattleType(battleType), (calcResult) => {
                    if (!isValidBattleResult(calcResult)) {
                        resolve({ win: false, battleTime: 0, error: 'Invalid calculation result' });
                        return;
                    }
                    // Intentionally drop battleLogs / battleData — those alone can be tens of MB each.
                    resolve({
                        win: !!calcResult.result?.win,
                        battleTime: calcResult.battleTime || 0,
                        endDemo: slimEndDemoPayload(calcResult),
                    });
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // One demoBattles_startBattle, then `count` local BattleCalc samples on copies of that battle.
    async function runLocalSeededDemo(options) {
        const {
            send,
            battleCalc,
            getBattleType,
            isValidBattleResult,
            endDemo,
            myTeam,
            opponentTeam,
            battleOptions = {},
            count,
            log = () => {},
            setProgress = () => {},
            isStopped = () => false,
            waitWhilePaused = async () => {},
            nextRandom = randomInt,
            getActionTs = () => Date.now(),
            throwIfSendError = () => {},
            defaultPetId = CONSTANTS.DEFAULT_PET_ID,
        } = options;

        const total = Math.max(1, count);
        const maxUpgrade = battleOptions.maxUpgrade !== false;
        const args = {
            mechanic: 'arena',
            defenceMaxUpgrade: true,
            maxUpgrade,
            defenceBuffs: {},
            buffs: {},
            parentId: 0,
            entryId: 0,
            defenceTeam: {
                units: opponentTeam.heroes,
                pet: opponentTeam.pet || defaultPetId,
            },
            defenceBanner: opponentTeam.banner || 1,
            defenceBannerStones: opponentTeam.bannerStones
                || opponentTeam.defenceBannerStones
                || {},
            defenceFavor: opponentTeam.favor || {},
            team: {
                units: myTeam.heroes,
                pet: myTeam.pet || defaultPetId,
            },
            banner: myTeam.banners?.[0] || 1,
            bannerStones: myTeam.bannerStones || {},
            favor: myTeam.favor || {},
        };

        log('[Arena Training] demoBattles_startBattle API #1 (server builds this matchup once)');
        const startResponse = await send({
            calls: [{
                name: 'demoBattles_startBattle',
                args,
                context: { actionTs: getActionTs() },
                ident: 'body',
            }],
        });

        if (startResponse?.error) {
            throw new Error(`${startResponse.error.name}: ${startResponse.error.description}`);
        }
        throwIfSendError(startResponse, 'demoBattles_startBattle');

        const responseData = startResponse.results?.[0]?.result?.response;
        const battleData = responseData?.battle || responseData;
        if (!battleData) {
            throw new Error('No battle data in demoBattles_startBattle response');
        }

        const serverSeed = battleData.seed;
        const simulations = [];
        let endDemoPayload = null;
        let demoEnded = false;
        const atkLabel = formatTeamLineup(myTeam);
        const defLabel = formatTeamLineup(opponentTeam);
        const matchupLabel = `ATK ${atkLabel}  vs  DEF ${defLabel}`;
        log(`[Arena Training] BattleCalc local x${total} — ${matchupLabel}`);
        try {
            for (let i = 0; i < total; i++) {
                if (isStopped()) break;
                await waitWhilePaused();
                if (isStopped()) break;
                const seed = i === 0 ? null : Math.floor(Date.now() / 1000) + nextRandom(0, 1e3) + i;
                setProgress(`Arena Training: ${i + 1}/${total} — ${matchupLabel}`);
                try {
                    const sample = await calcBattleCopy(battleData, seed, battleCalc, getBattleType, isValidBattleResult);
                    if (!endDemoPayload && sample.endDemo) {
                        endDemoPayload = sample.endDemo;
                    }
                    simulations.push(slimSimulationSample(sample));
                } catch (error) {
                    console.error(
                        `[Arena Training] BattleCalc local ${i + 1}/${total} failed — ${matchupLabel}:`,
                        error
                    );
                    simulations.push({ win: false, battleTime: 0, error: error.message });
                }
                // Yield again after each calc so the tab stays interactive between sims.
                await yieldForUi();
                await waitWhilePaused();
            }

            if (endDemo && endDemoPayload) {
                await endDemo(endDemoPayload, battleData);
                demoEnded = true;
            }
        } finally {
            // Always close the server demo — an open demo blocks real arenaAttack (NotAvailable).
            if (endDemo && !demoEnded) {
                try {
                    await endDemo(
                        endDemoPayload || { result: { win: false, stars: 0 }, progress: null },
                        battleData
                    );
                    demoEnded = true;
                } catch (cleanupError) {
                    console.warn('[Arena Training] demoBattles_endBattle cleanup failed:', cleanupError);
                }
            }
            endDemoPayload = null;
        }

        const wins = simulations.filter((sample) => sample.win).length;
        const losses = simulations.length - wins;
        const battleTimes = simulations.map((sample) => sample.battleTime).filter((time) => time > 0);
        const averageBattleTime = battleTimes.length
            ? battleTimes.reduce((sum, time) => sum + time, 0) / battleTimes.length
            : 0;
        const winRate = simulations.length ? (wins / simulations.length) * 100 : 0;
        const summary =
            `[Arena Training] ${matchupLabel} — ${wins}W/${losses}L ` +
            `(${winRate.toFixed(0)}% of ${simulations.length})`;
        log(summary);
        setProgress(summary);

        return {
            total: simulations.length,
            wins,
            losses,
            winRate,
            averageBattleTime,
            simulations,
            serverSeed,
        };
    }

const HWDAILY_TITAN_COUNTER_LIST = [{"id":"hwd-0","label":"Meta \u00b7 E+L","titans":[4023,4043,4024,4022,4040],"note":"E+L is the best defense combo","totems":["Earth","Light"],"source":"titan-teams"},{"id":"hwd-1","label":"Meta \u00b7 F+L","titans":[4012,4042,4013,4043,4010],"note":"F+L is commonly seen as the best offense combo","totems":["Fire","Light"],"source":"titan-teams"},{"id":"hwd-2","label":"Meta \u00b7 W+L","titans":[4044,4003,4043,4004,4001],"note":"","totems":["Water","Light"],"source":"titan-teams"},{"id":"hwd-3","label":"Meta \u00b7 D+L","titans":[4033,4042,4043,4034,4030],"note":"the opponent will kill himself, full auto","totems":["Dark","Light"],"source":"titan-teams"},{"id":"hwd-4","label":"Meta","titans":[4033,4003,4004,4001,4000],"note":"or novatank with mairi","totems":[],"source":"titan-teams"},{"id":"hwd-5","label":"Meta","titans":[4023,4043,4024,4022,4020],"note":"","totems":[],"source":"titan-teams"},{"id":"hwd-6","label":"Meta","titans":[4012,4013,4014,4011,4010],"note":"","totems":[],"source":"titan-teams"},{"id":"hwd-7","label":"Water Teams \u00b7 5/5 \u00b7 W+L","titans":[4044,4003,4043,4004,4001],"note":"","totems":["Water","Light"],"source":"water/teams"},{"id":"hwd-8","label":"Water Teams \u00b7 4/5 \u00b7 W","titans":[4003,4002,4004,4001,4000],"note":"most popular defense for the cow gate of ice","totems":["Water"],"source":"water/teams"},{"id":"hwd-9","label":"Water Teams \u00b7 4/5 \u00b7 W+F","titans":[4003,4013,4004,4014,4001],"note":"can beat many earth+light on auto (not with Lumira)","totems":["Water","Fire"],"source":"water/teams"},{"id":"hwd-10","label":"Water Teams \u00b7 4/5 \u00b7 W+E","titans":[4003,4023,4024,4004,4001],"note":"another good defense, thanks to randomness","totems":["Water","Earth"],"source":"water/teams"},{"id":"hwd-11","label":"Water Teams \u00b7 4/5 \u00b7 D+W","titans":[4033,4003,4004,4032,4030],"note":"","totems":["Dark","Water"],"source":"water/teams"},{"id":"hwd-12","label":"Water Teams \u00b7 3/5","titans":[4003,4013,4004,4001,4000],"note":"","totems":[],"source":"water/teams"},{"id":"hwd-13","label":"Water Teams \u00b7 3/5","titans":[4033,4003,4002,4004,4001],"note":"","totems":[],"source":"water/teams"},{"id":"hwd-14","label":"Water Teams \u00b7 3/5 \u00b7 L+W","titans":[4003,4042,4043,4004,4040],"note":"","totems":["Light","Water"],"source":"water/teams"},{"id":"hwd-15","label":"Fire Teams \u00b7 5/5 \u00b7 F+L","titans":[4012,4042,4013,4043,4010],"note":"great offense team, especially when played manually","totems":["Fire","Light"],"source":"fire/teams"},{"id":"hwd-16","label":"Fire Teams \u00b7 5/5 \u00b7 F+L","titans":[4012,4042,4013,4043,4010],"note":"another popular variant","totems":["Fire","Light"],"source":"fire/teams"},{"id":"hwd-17","label":"Fire Teams \u00b7 4/5 \u00b7 D+F","titans":[4033,4013,4014,4032,4030],"note":"","totems":["Dark","Fire"],"source":"fire/teams"},{"id":"hwd-18","label":"Fire Teams \u00b7 3/5","titans":[4033,4013,4043,4014,4010],"note":"","totems":[],"source":"fire/teams"},{"id":"hwd-19","label":"Fire Teams \u00b7 4/5 \u00b7 W+F","titans":[4003,4013,4004,4014,4001],"note":"can beat many earth+light on auto (not with Lumira)","totems":["Water","Fire"],"source":"fire/teams"},{"id":"hwd-20","label":"Fire Teams \u00b7 4/5","titans":[4012,4013,4014,4011,4010],"note":"","totems":[],"source":"fire/teams"},{"id":"hwd-21","label":"Earth Teams \u00b7 5/5 \u00b7 E+L","titans":[4023,4043,4024,4022,4040],"note":"","totems":["Earth","Light"],"source":"earth/teams"},{"id":"hwd-22","label":"Earth Teams \u00b7 5/5 \u00b7 E+L","titans":[4023,4043,4024,4022,4040],"note":"variant seen in CoW, maybe ToE","totems":["Earth","Light"],"source":"earth/teams"},{"id":"hwd-23","label":"Earth Teams \u00b7 5/5 \u00b7 E+L","titans":[4044,4023,4043,4024,4020],"note":"","totems":["Earth","Light"],"source":"earth/teams"},{"id":"hwd-24","label":"Earth Teams \u00b7 5/5 \u00b7 E+L","titans":[4044,4023,4043,4024,4022],"note":"variant seen in CoW","totems":["Earth","Light"],"source":"earth/teams"},{"id":"hwd-25","label":"Earth Teams \u00b7 4/5","titans":[4021,4023,4024,4022,4020],"note":"","totems":[],"source":"earth/teams"},{"id":"hwd-26","label":"Earth Teams \u00b7 4/5","titans":[4023,4043,4024,4022,4020],"note":"","totems":[],"source":"earth/teams"},{"id":"hwd-27","label":"Earth Teams \u00b7 3/5 \u00b7 D+E","titans":[4033,4023,4024,4032,4030],"note":"","totems":["Dark","Earth"],"source":"earth/teams"},{"id":"hwd-28","label":"Earth Teams \u00b7 3/5 \u00b7 E+W","titans":[4003,4023,4024,4004,4020],"note":"","totems":["Earth","Water"],"source":"earth/teams"},{"id":"hwd-29","label":"Earth Teams \u00b7 3/5 \u00b7 E+F","titans":[4023,4013,4024,4014,4020],"note":"","totems":["Earth","Fire"],"source":"earth/teams"},{"id":"hwd-30","label":"Light Teams \u00b7 5/5 \u00b7 E+L","titans":[4023,4043,4024,4022,4040],"note":"","totems":["Earth","Light"],"source":"light/teams"},{"id":"hwd-31","label":"Light Teams \u00b7 5/5 \u00b7 E+L","titans":[4044,4023,4043,4024,4020],"note":"","totems":["Earth","Light"],"source":"light/teams"},{"id":"hwd-32","label":"Light Teams \u00b7 5/5 \u00b7 E+L","titans":[4044,4023,4043,4024,4022],"note":"variant for CoW defense","totems":["Earth","Light"],"source":"light/teams"},{"id":"hwd-33","label":"Light Teams \u00b7 5/5 \u00b7 D+L","titans":[4033,4042,4043,4034,4030],"note":"great fusion combo, full auto","totems":["Dark","Light"],"source":"light/teams"},{"id":"hwd-34","label":"Light Teams \u00b7 5/5 \u00b7 F+L","titans":[4012,4042,4013,4043,4010],"note":"great offense team, especially when played manually","totems":["Fire","Light"],"source":"light/teams"},{"id":"hwd-35","label":"Light Teams \u00b7 5/5 \u00b7 W+L","titans":[4044,4003,4043,4004,4001],"note":"","totems":["Water","Light"],"source":"light/teams"},{"id":"hwd-36","label":"Light Teams \u00b7 3/5 \u00b7 D+L","titans":[4033,4042,4043,4032,4030],"note":"good against fire+light","totems":["Dark","Light"],"source":"light/teams"},{"id":"hwd-37","label":"Light Teams \u00b7 3/5 \u00b7 L+D","titans":[4033,4042,4043,4032,4040],"note":"also good against fire+light","totems":["Light","Dark"],"source":"light/teams"},{"id":"hwd-38","label":"Dark Teams \u00b7 5/5 \u00b7 D+L","titans":[4033,4042,4043,4034,4030],"note":"great fusion combo, full auto","totems":["Dark","Light"],"source":"dark/teams"},{"id":"hwd-39","label":"Dark Teams \u00b7 4/5 \u00b7 D+F","titans":[4033,4013,4014,4032,4030],"note":"good offense, sometimes used on moon gate","totems":["Dark","Fire"],"source":"dark/teams"},{"id":"hwd-40","label":"Dark Teams \u00b7 4/5 \u00b7 D+W","titans":[4033,4003,4004,4032,4030],"note":"sometimes used on moon gate","totems":["Dark","Water"],"source":"dark/teams"},{"id":"hwd-41","label":"Dark Teams \u00b7 3/5 \u00b7 D+E","titans":[4033,4023,4024,4032,4030],"note":"sometimes used on moon gate","totems":["Dark","Earth"],"source":"dark/teams"},{"id":"hwd-42","label":"Dark Teams \u00b7 3/5 \u00b7 D+L","titans":[4033,4042,4043,4032,4030],"note":"good against fire+light","totems":["Dark","Light"],"source":"dark/teams"},{"id":"hwd-43","label":"Dark Teams \u00b7 3/5 \u00b7 L+D","titans":[4033,4042,4043,4032,4040],"note":"also good against fire+light","totems":["Light","Dark"],"source":"dark/teams"}];

    // --- Titan arena demo training (HWDaily defenses) ---
    const TITAN_DEMO_MECHANIC = 'clan_pvp_titan';
    const TITAN_ID_MIN = 4000;
    const TITAN_ID_MAX = 4999;
    const DEFAULT_TITAN_DEMO_SIMULATIONS = 10;
    const MAX_TITAN_FUSION_COMBOS = 36;
    const TITAN_FUSION_LAB_SIMS = 5;
    const TITAN_TEAM_LAB_SIMS = 8;
    /** Multi-sim titan counter train (Counter Suggest Train button). */
    const TITAN_COUNTER_TRAIN_SIMS = 12;
    /** My-power win% must be within this many points of max→max win% to keep the planned ToE lineup. */
    const TOE_POWER_MAX_TRAIN_GAP = 25;
    /** Reuse bridge DB titan sims for the same attack/defense within this window (days). */
    const TOE_TITAN_TRAIN_CACHE_DAYS = 7;
    const TOE_TITAN_MAX_TRAIN_CACHE_DAYS = 30;

    function resolveTitanTrainCacheMaxAgeDays(attackMaxUpgrade, options = {}) {
        if (attackMaxUpgrade) {
            const fromOpts = Number(options.trainMaxCacheMaxAgeDays);
            if (Number.isFinite(fromOpts) && fromOpts > 0) {
                return Math.min(365, Math.round(fromOpts));
            }
            return TOE_TITAN_MAX_TRAIN_CACHE_DAYS;
        }
        const fromOpts = Number(options.trainCacheMaxAgeDays);
        if (Number.isFinite(fromOpts) && fromOpts > 0) {
            return Math.min(365, Math.round(fromOpts));
        }
        return TOE_TITAN_TRAIN_CACHE_DAYS;
    }
    /** Rotate to next attack / meta lineup when win rate is below this (90% losses). */
    const TITAN_COUNTER_ROTATE_WIN_RATE = 10;
    /** Stop scanning when a candidate reaches this win rate. */
    const TITAN_COUNTER_STOP_WIN_RATE = 50;
    const TITAN_COUNTER_META_LIMIT = 18;
    const MY_TITAN_ATTACK_TEAM_SPECS = [
        { id: 'gw', label: 'Guild War · AoC', teamKey: 'clan_pvp_titan', mechanic: 'clan_pvp_titan' },
        { id: 'cow', label: 'CoW titans', teamKey: 'clan_global_pvp_titan', mechanic: 'clan_global_pvp_titan' },
        { id: 'toe', label: 'Titan Arena (ToE)', teamKey: 'titan_arena', mechanic: 'clan_pvp_titan' },
    ];

    function filterFiveTitans(raw) {
        return (raw || [])
            .map(Number)
            .filter((id) => id >= TITAN_ID_MIN)
            .slice(0, 5);
    }

    function titanSetKey(titanIds) {
        return filterFiveTitans(titanIds).sort((a, b) => a - b).join(',');
    }

    function listConfiguredTitanAttackTeams(teams) {
        const out = [];
        const seen = new Set();
        for (const spec of MY_TITAN_ATTACK_TEAM_SPECS) {
            const titans = filterFiveTitans(teams?.[spec.teamKey]);
            if (titans.length !== 5) continue;
            const sig = titans.join(',');
            if (seen.has(sig)) continue;
            seen.add(sig);
            out.push({ ...spec, titans: titans.slice() });
        }
        return out;
    }

    function titanDemoResultKey(attackTeamId, defenseId) {
        return `${attackTeamId || 'default'}:${defenseId || 'unknown'}`;
    }

    function buildTitanAttackCandidates(selectedTeamId, attackTeams, metaLimit = TITAN_COUNTER_META_LIMIT) {
        const out = [];
        const seen = new Set();
        const push = (cand) => {
            const sig = (cand.titans || []).join(',');
            if (!sig || sig.split(',').length !== 5 || seen.has(sig)) return;
            seen.add(sig);
            out.push(cand);
        };
        const teams = Array.isArray(attackTeams) ? attackTeams : [];
        const first = teams.find((t) => t.id === selectedTeamId) || teams[0];
        if (first) {
            push({
                ...first,
                kind: 'team',
                attackMaxUpgrade: false,
            });
        }
        for (const team of teams) {
            if (team.id === first?.id) continue;
            push({
                ...team,
                kind: 'team',
                attackMaxUpgrade: false,
            });
        }
        let metaCount = 0;
        for (const preset of HWDAILY_TITAN_COUNTER_LIST) {
            if (!Array.isArray(preset.titans) || preset.titans.length !== 5) continue;
            push({
                kind: 'meta',
                id: preset.id,
                label: `Meta · ${preset.label}`,
                titans: preset.titans.map(Number),
                mechanic: TITAN_DEMO_MECHANIC,
                fusion_skills: preset.fusion_skills,
                totems: preset.totems,
                attackMaxUpgrade: true,
            });
            metaCount += 1;
            if (metaCount >= metaLimit) break;
        }
        return out;
    }

    function isTitanUnitId(id) {
        const n = Number(id);
        return Number.isFinite(n) && n >= TITAN_ID_MIN && n < TITAN_ID_MAX + 1000;
    }

    function resolveTitanName(titanId, cheats, lib) {
        const id = Number(titanId);
        if (!Number.isFinite(id)) return String(titanId);
        try {
            const data = lib?.getData?.('titan') || lib?.data?.titan;
            const titan = data?.[id] || data?.[String(id)];
            if (titan?.name || titan?.caption) return titan.name || titan.caption;
        } catch {
            // fall through
        }
        return resolveHeroName(id, cheats, lib);
    }

    function formatTitanLineup(titanIds, nameFn) {
        const names = (Array.isArray(titanIds) ? titanIds : [])
            .map(Number)
            .filter((id) => id >= TITAN_ID_MIN && id < TITAN_ID_MAX + 1000)
            .slice(0, 5)
            .map((id) => (typeof nameFn === 'function' ? nameFn(id) : String(id)));
        return names.join(' · ') || '—';
    }

    function getTitanElementById(titanId, lib) {
        const id = Number(titanId);
        if (!Number.isFinite(id)) return null;
        try {
            const data = lib?.getData?.('titan') || lib?.data?.titan;
            const titan = data?.[id] || data?.[String(id)];
            if (titan?.element) return String(titan.element).toLowerCase();
        } catch {
            // fall through
        }
        if (id >= 4050 && id < 4060) return 'distortion';
        if (id >= 4040 && id < 4050) return 'light';
        if (id >= 4030 && id < 4040) return 'dark';
        if (id >= 4020 && id < 4030) return 'earth';
        if (id >= 4010 && id < 4020) return 'fire';
        if (id >= 4000 && id < 4010) return 'water';
        return null;
    }

    function titanSpiritSkillKind(skillId, lib) {
        try {
            const root = lib?.getData?.('titanSpirit') || lib?.data?.titanSpirit;
            const skills = root?.skills || root;
            const skill = skills?.[skillId] || skills?.[String(skillId)];
            if (!skill || typeof skill !== 'object') return null;
            const element = String(skill.element || '').trim().toLowerCase();
            if (element === 'primal') return 'primal';
            if (element) return 'elemental';
            const label = String(
                skill.type || skill.group || skill.category || skill.kind || skill.slot || ''
            ).toLowerCase();
            if (label.includes('primal')) return 'primal';
            if (label.includes('element')) return 'elemental';
        } catch {
            // fall through
        }
        return null;
    }

    let spiritArtifactCache = { at: 0, rows: [] };

    function findPlayerTitanData() {
        const root = window.$haxe;
        if (!root) return null;
        const Manager = Object.values(root).find(
            (value) => typeof value === 'function' && value.j === 'game.mediator.gui.popup.GamePopupManager'
        );
        if (!Manager) return null;
        let getInstance = null;
        const props = Manager.__properties__ || {};
        for (const key in props) {
            if (props[key] === 'get_instance') getInstance = key;
        }
        let manager = null;
        try {
            manager = getInstance ? Manager[getInstance]() : null;
        } catch {
            manager = null;
        }
        if (!manager) return null;
        const seen = new Set();
        let found = null;
        const walk = (value, depth) => {
            if (found || !value || typeof value !== 'object' || depth > 6 || seen.has(value)) return;
            seen.add(value);
            if (seen.size > 5000) return;
            if (value.__class__?.j === 'game.model.user.hero.PlayerTitanData') {
                found = value;
                return;
            }
            const children = Array.isArray(value) ? value : safeObjectValues(value);
            for (const child of children) {
                if (child && typeof child === 'object') walk(child, depth + 1);
            }
        };
        try {
            walk(manager, 0);
        } catch (error) {
            console.warn(`[${EXTENSION_NAME}] findPlayerTitanData walk failed:`, error);
        }
        return found;
    }

    /** Equipped elemental + primal skill on each spirit totem. */
    function collectPlayerSpiritArtifacts() {
        if (Date.now() - spiritArtifactCache.at < 5000) return spiritArtifactCache.rows;
        const data = findPlayerTitanData();
        const rows = [];
        if (data) {
            const seen = new Set();
            const artifacts = [];
            const walk = (value, depth) => {
                if (!value || typeof value !== 'object' || depth > 3 || seen.has(value)) return;
                seen.add(value);
                if (value.__class__?.j === 'game.model.user.hero.PlayerTitanSpiritArtifact') {
                    artifacts.push(value);
                    return;
                }
                for (const child of Object.values(value)) {
                    if (child && typeof child === 'object') walk(child, depth + 1);
                }
            };
            walk(data, 0);
            for (const artifact of artifacts) {
                const desc = Object.values(artifact).find(
                    (value) => value?.__class__?.j === 'game.data.storage.artifact.TitanArtifactDescription'
                );
                let element = null;
                try {
                    const props = desc?.__class__?.prototype?.__properties__ || {};
                    let key = null;
                    for (const name in props) {
                        if (props[name] === 'get_element') key = name;
                    }
                    const value = key && typeof desc[key] === 'function' ? desc[key]() : null;
                    if (typeof value === 'string' && value.trim()) element = value.trim().toLowerCase();
                } catch {
                    element = null;
                }
                let elemental = null;
                let primal = null;
                for (const skill of Object.values(artifact)) {
                    if (skill?.__class__?.j !== 'game.model.user.hero.PlayerTitanSpiritSkill') continue;
                    const id = Number(skill.id);
                    if (!Number.isFinite(id) || id <= 0) continue;
                    const kind = titanSpiritSkillKind(id, lib);
                    if (kind === 'elemental' && elemental == null) elemental = id;
                    if (kind === 'primal' && primal == null) primal = id;
                }
                if (elemental || primal) rows.push({ element, elemental, primal });
            }
        }
        spiritArtifactCache = { at: Date.now(), rows };
        return rows;
    }

    function titanSpiritSkillPair(unit, lib) {
        const list = Array.isArray(unit?.elementSpiritSkills) ? unit.elementSpiritSkills : [];
        const ids = list
            .map((entry) => Number(entry?.skillId ?? entry?.id))
            .filter((id) => Number.isFinite(id) && id > 0);
        if (ids.length < 2) return null;
        let elemental = null;
        let primal = null;
        for (const id of ids) {
            const kind = titanSpiritSkillKind(id, lib);
            if (kind === 'elemental' && elemental == null) elemental = id;
            if (kind === 'primal' && primal == null) primal = id;
        }
        if (elemental == null) elemental = ids[0];
        if (primal == null) primal = ids.find((id) => id !== elemental);
        if (!elemental || !primal) return null;
        return { elemental, primal };
    }

    function rankTitanElements(titanIds, lib) {
        const counts = {};
        const order = [];
        for (const id of titanIds || []) {
            const el = getTitanElementById(id, lib);
            if (!el) continue;
            if (!counts[el]) {
                counts[el] = 0;
                order.push(el);
            }
            counts[el] += 1;
        }
        return Object.keys(counts).sort((a, b) => {
            if (counts[b] !== counts[a]) return counts[b] - counts[a];
            return order.indexOf(a) - order.indexOf(b);
        });
    }

    function skillsForTitanElement(element, ids, ownedById, lib) {
        for (const id of ids || []) {
            if (getTitanElementById(id, lib) !== element) continue;
            const owned = ownedById?.[id] || ownedById?.[String(id)];
            const pair = titanSpiritSkillPair(owned, lib);
            if (pair) return pair;
        }
        return null;
    }

    function getTitanSpiritSkillsRoot(lib) {
        return lib?.getData?.('titanSpirit') || lib?.data?.titanSpirit;
    }

    function indexSpiritSkillsByElement(lib) {
        const skills = getTitanSpiritSkillsRoot(lib)?.skills
            || getTitanSpiritSkillsRoot(lib)
            || {};
        const byEl = {};
        const ensure = (el) => {
            if (!byEl[el]) byEl[el] = { elementals: [], primals: [] };
            return byEl[el];
        };
        for (const [rawId, skill] of Object.entries(skills)) {
            const id = Number(rawId);
            if (!Number.isFinite(id)) continue;
            const kind = titanSpiritSkillKind(id, lib);
            const el = String(skill?.element || skill?.totemElement || skill?.spiritElement || '')
                .trim()
                .toLowerCase();
            if (kind === 'primal') {
                ensure('primal').primals.push(id);
                continue;
            }
            if (kind === 'elemental' && el) ensure(el).elementals.push(id);
        }
        return byEl;
    }

    function collectOwnedSpiritSkillIdsForElement(element, ownedById, lib) {
        const elementals = new Set();
        const primals = new Set();
        for (const unit of Object.values(ownedById || {})) {
            if (getTitanElementById(unit?.id, lib) !== element) continue;
            for (const entry of unit?.elementSpiritSkills || []) {
                const id = Number(entry?.skillId ?? entry?.id);
                if (!Number.isFinite(id) || id <= 0) continue;
                const kind = titanSpiritSkillKind(id, lib);
                if (kind === 'elemental') elementals.add(id);
                else if (kind === 'primal') primals.add(id);
            }
        }
        return { elementals: [...elementals], primals: [...primals] };
    }

    function spiritSkillPairsForElement(element, ownedById, lib, ownedOnly) {
        let elementals = [];
        let primals = [];
        const pairs = [];
        const pushPair = (elemental, primal) => {
            if (!elemental || !primal) return;
            if (pairs.some((pair) => pair.elemental === elemental && pair.primal === primal)) return;
            pairs.push({ elemental, primal });
        };
        if (ownedOnly) {
            const artifacts = collectPlayerSpiritArtifacts();
            const equipped = artifacts.find((row) => row.element === element);
            pushPair(equipped?.elemental, equipped?.primal);
            elementals = [...new Set(artifacts.map((row) => row.elemental).filter(Boolean))];
            primals = [...new Set(artifacts.map((row) => row.primal).filter(Boolean))];
            if (!elementals.length || !primals.length) {
                const owned = collectOwnedSpiritSkillIdsForElement(element, ownedById, lib);
                if (!elementals.length) elementals = owned.elementals;
                if (!primals.length) primals = owned.primals;
            }
        }
        if (!elementals.length || !primals.length) {
            const indexed = indexSpiritSkillsByElement(lib);
            const bucket = indexed[element] || {};
            if (!elementals.length) elementals = bucket.elementals || [];
            if (!primals.length) primals = bucket.primals?.length ? bucket.primals : (indexed.primal?.primals || []);
        }
        for (const elemental of elementals) {
            for (const primal of primals) pushPair(elemental, primal);
        }
        return pairs;
    }

    function resolveSpiritSkillIdByName(name, lib, cheats) {
        const target = String(name || '').trim().toLowerCase();
        if (!target) return null;
        const skills = getTitanSpiritSkillsRoot(lib)?.skills
            || getTitanSpiritSkillsRoot(lib)
            || {};
        for (const [rawId, skill] of Object.entries(skills)) {
            const id = Number(rawId);
            if (!Number.isFinite(id)) continue;
            const labels = [
                skill?.name,
                skill?.title,
                skill?.id,
                typeof cheats?.translate === 'function' ? cheats.translate(skill?.name) : null,
            ];
            for (const label of labels) {
                const text = String(label || '').trim().toLowerCase();
                if (text && text === target) return id;
                if (text && (text.includes(target) || target.includes(text))) return id;
            }
        }
        return null;
    }

    function orderSpiritPair(idA, idB, lib) {
        const a = Number(idA);
        const b = Number(idB);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        const kindA = titanSpiritSkillKind(a, lib);
        const kindB = titanSpiritSkillKind(b, lib);
        let elemental = a;
        let primal = b;
        if (kindA === 'primal' && kindB === 'elemental') {
            elemental = b;
            primal = a;
        } else if (kindA === 'elemental' && kindB === 'primal') {
            elemental = a;
            primal = b;
        } else if (kindA !== 'elemental' && kindB === 'elemental') {
            elemental = b;
            primal = a;
        }
        return { elemental, primal };
    }

    function defenseSpiritPairsFromFusionList(defenseIds, defenseEntry, lib, cheats) {
        const ranked = rankTitanElements(defenseIds, lib).slice(0, 2);
        const names = Array.isArray(defenseEntry?.fusion_skills) ? defenseEntry.fusion_skills : [];
        const pairs = [];
        for (let i = 0; i < ranked.length; i += 1) {
            const el = ranked[i];
            let pair = null;
            const nameA = names[i * 2];
            const nameB = names[i * 2 + 1];
            if (nameA && nameB) {
                const idA = resolveSpiritSkillIdByName(nameA, lib, cheats);
                const idB = resolveSpiritSkillIdByName(nameB, lib, cheats);
                if (idA && idB) pair = orderSpiritPair(idA, idB, lib);
            }
            if (!pair) {
                const libPairs = spiritSkillPairsForElement(el, {}, lib, false);
                pair = libPairs[0] || null;
            }
            pairs.push({ element: el, pair });
        }
        return pairs;
    }

    function buildExplicitSpiritArgs(attackRanked, defenseRanked, attackSlots, defenseSlots) {
        const args = {};
        const putSlot = (prefix, ranked, slots) => {
            const keys = prefix === 'attack'
                ? [['firstSpiritElement', 'firstSpiritSkills'], ['secondSpiritElement', 'secondSpiritSkills']]
                : [['defenceFirstSpiritElement', 'defenceFirstSpiritSkills'], ['defenceSecondSpiritElement', 'defenceSecondSpiritSkills']];
            for (let i = 0; i < ranked.length; i += 1) {
                const element = ranked[i];
                const [elementKey, skillsKey] = keys[i] || [];
                if (!elementKey) break;
                args[elementKey] = element;
                const pair = slots?.[i]?.pair || slots?.[i];
                if (pair?.elemental && pair?.primal) {
                    args[skillsKey] = { elemental: pair.elemental, primal: pair.primal };
                } else {
                    args[skillsKey] = {};
                }
            }
        };
        putSlot('attack', attackRanked, attackSlots);
        putSlot('defense', defenseRanked, defenseSlots);
        return args;
    }

    function enumerateAttackFusionCombos(attackIds, ownedById, lib, options = {}) {
        const maxCombos = Number(options.maxCombos) > 0 ? Number(options.maxCombos) : MAX_TITAN_FUSION_COMBOS;
        const ownedOnly = options.ownedOnly !== false;
        const ranked = rankTitanElements(attackIds, lib).slice(0, 2);
        const slotPairs = ranked.map((el) => {
            const pairs = spiritSkillPairsForElement(el, ownedById, lib, ownedOnly);
            if (!pairs.length) {
                const equipped = skillsForTitanElement(el, attackIds, ownedById, lib);
                return equipped ? [equipped] : [{ elemental: 0, primal: 0 }];
            }
            return pairs;
        });
        const combos = [];
        const slot0 = slotPairs[0] || [{ elemental: 0, primal: 0 }];
        if (slotPairs.length < 2) {
            for (const p0 of slot0) {
                combos.push([{ element: ranked[0], pair: p0 }]);
                if (combos.length >= maxCombos) break;
            }
            return combos.slice(0, maxCombos);
        }
        const slot1 = slotPairs[1]?.length
            ? slotPairs[1]
            : [{ elemental: 0, primal: 0 }];
        for (const p0 of slot0) {
            for (const p1 of slot1) {
                combos.push([
                    { element: ranked[0], pair: p0 },
                    { element: ranked[1], pair: p1 },
                ]);
                if (combos.length >= maxCombos) return combos;
            }
        }
        return combos.slice(0, maxCombos);
    }

    function formatFusionComboLabel(attackSlots, lib, cheats) {
        const skills = getTitanSpiritSkillsRoot(lib)?.skills || {};
        const nameFor = (id) => {
            const skill = skills[id] || skills[String(id)];
            const raw = skill?.name || String(id);
            return typeof cheats?.translate === 'function' ? (cheats.translate(raw) || raw) : raw;
        };
        return (attackSlots || [])
            .map((slot) => {
                const pair = slot?.pair;
                if (!pair?.elemental || !pair?.primal) return `${slot?.element || '?'}:{}`;
                return `${slot.element}:${nameFor(pair.elemental)}+${nameFor(pair.primal)}`;
            })
            .join(' · ');
    }

    function buildTitanSpiritArgs(attackIds, defenceIds, ownedById, lib, attackMaxUpgrade, defenceMaxUpgrade, options = {}) {
        const clearSpiritsWhenMaxUpgrade = options.clearSpiritsWhenMaxUpgrade !== false;
        const atkRanked = rankTitanElements(attackIds, lib).slice(0, 2);
        const defRanked = rankTitanElements(defenceIds, lib).slice(0, 2);
        const args = {};
        const put = (elementKey, skillsKey, element, maxUpgrade, resolveSkills) => {
            if (!element) return;
            args[elementKey] = element;
            if (maxUpgrade && clearSpiritsWhenMaxUpgrade) {
                args[skillsKey] = {};
                return;
            }
            const skills = resolveSkills();
            if (skills) {
                args[skillsKey] = { elemental: skills.elemental, primal: skills.primal };
            } else {
                args[skillsKey] = {};
            }
        };
        put(
            'firstSpiritElement',
            'firstSpiritSkills',
            atkRanked[0],
            !!attackMaxUpgrade,
            () => skillsForTitanElement(atkRanked[0], attackIds, ownedById, lib)
        );
        put(
            'secondSpiritElement',
            'secondSpiritSkills',
            atkRanked[1],
            !!attackMaxUpgrade,
            () => skillsForTitanElement(atkRanked[1], attackIds, ownedById, lib)
        );
        put(
            'defenceFirstSpiritElement',
            'defenceFirstSpiritSkills',
            defRanked[0],
            !!defenceMaxUpgrade,
            () => skillsForTitanElement(defRanked[0], defenceIds, ownedById, lib)
        );
        put(
            'defenceSecondSpiritElement',
            'defenceSecondSpiritSkills',
            defRanked[1],
            !!defenceMaxUpgrade,
            () => skillsForTitanElement(defRanked[1], defenceIds, ownedById, lib)
        );
        return args;
    }

    function getBattleConfigStorageGetters() {
        try {
            const root = window.$haxe;
            if (!root || typeof root !== 'object') return null;
            const cls = Object.values(root).find(
                (v) => typeof v === 'function' && v.j === 'game.data.storage.battle.BattleConfigStorage'
            );
            const props = cls?.prototype?.__properties__;
            if (!props || typeof props !== 'object') return null;
            return new Set(Object.values(props));
        } catch {
            return null;
        }
    }

    function getTitanBattleType(strBattleType) {
        const valid = getBattleConfigStorageGetters();
        const hwhMapped = typeof window.HWHFuncs?.getBattleType === 'function'
            ? window.HWHFuncs.getBattleType(strBattleType || 'titan_arena')
            : null;
        const candidates = [
            hwhMapped,
            'get_titanClanPvp',
            'get_titanPvpManual',
            'get_titanPvp',
            'get_titan',
            'get_clanPvp',
            'get_pvp',
        ].filter(Boolean);
        if (valid && valid.size) {
            for (const key of candidates) {
                if (valid.has(key)) return key;
            }
            for (const key of valid) {
                if (/^get_titan/i.test(key)) return key;
            }
        }
        return candidates[0] || 'get_titanClanPvp';
    }

    async function runLocalSeededTitanDemo(options) {
        const {
            send,
            battleCalc,
            lib,
            ownedTitansById = {},
            attackTitans,
            defenceTitans,
            battleOptions = {},
            count,
            log = () => {},
            setProgress = () => {},
            isStopped = () => false,
            waitWhilePaused = async () => {},
            nextRandom = randomInt,
            getActionTs = () => Date.now(),
            throwIfSendError = () => {},
            mechanic = TITAN_DEMO_MECHANIC,
        } = options;

        const atk = (attackTitans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
        const def = (defenceTitans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
        if (atk.length !== 5) throw new Error('Titan demo requires 5 attack titans');
        if (def.length !== 5) throw new Error('Titan demo requires 5 defence titans');

        const total = Math.max(1, count);
        const attackMaxUpgrade = battleOptions.attackMaxUpgrade === true;
        const defenceMaxUpgrade = battleOptions.defenceMaxUpgrade !== false;
        const spiritArgs = battleOptions.spiritArgsOverride
            || buildTitanSpiritArgs(
                atk,
                def,
                ownedTitansById,
                lib,
                attackMaxUpgrade,
                defenceMaxUpgrade,
                battleOptions
            );

        const args = {
            mechanic,
            defenceMaxUpgrade,
            defenceTeam: { units: def },
            defenceFavor: {},
            maxUpgrade: attackMaxUpgrade,
            team: { units: atk },
            favor: {},
            defenceBuffs: {},
            buffs: {},
            ...spiritArgs,
            parentId: 0,
            entryId: 0,
        };

        log('[Arena Training] titan demoBattles_startBattle #1');
        const startResponse = await send({
            calls: [{
                name: 'demoBattles_startBattle',
                args,
                context: { actionTs: getActionTs() },
                ident: 'body',
            }],
        });
        throwIfSendError(startResponse, 'demoBattles_startBattle');
        const responseData = startResponse.results?.[0]?.result?.response;
        const battleData = responseData?.battle || responseData;
        if (!battleData) throw new Error('No battle data in titan demoBattles_startBattle response');

        const serverSeed = battleData.seed;
        const simulations = [];
        let endDemoPayload = null;
        let demoEnded = false;
        const nameFn = (id) => resolveTitanName(id, window.cheats, lib);
        const matchupLabel = `ATK ${formatTitanLineup(atk, nameFn)}  vs  DEF ${formatTitanLineup(def, nameFn)}`;
        log(`[Arena Training] Titan BattleCalc local x${total} — ${matchupLabel}`);

        try {
            for (let i = 0; i < total; i++) {
                if (isStopped()) break;
                await waitWhilePaused();
                if (isStopped()) break;
                const seed = i === 0 ? null : Math.floor(Date.now() / 1000) + nextRandom(0, 1e3) + i;
                setProgress(`Titan Training: ${i + 1}/${total} — ${matchupLabel}`);
                try {
                    const sample = await calcBattleCopy(
                        battleData,
                        seed,
                        battleCalc,
                        getTitanBattleType,
                        (result) => result && result.result && typeof result.result.win === 'boolean'
                    );
                    if (!endDemoPayload && sample.endDemo) endDemoPayload = sample.endDemo;
                    simulations.push(slimSimulationSample(sample));
                } catch (error) {
                    console.error(`[Arena Training] Titan calc ${i + 1}/${total} failed:`, error);
                    simulations.push({ win: false, battleTime: 0, error: error.message });
                }
                await yieldForUi();
            }
        } finally {
            if (endDemoPayload) {
                try {
                    await send({
                        calls: [{
                            name: 'demoBattles_endBattle',
                            args: {
                                result: {
                                    win: !!endDemoPayload.result?.win,
                                    stars: Number(endDemoPayload.result?.stars) || 0,
                                },
                                progress: endDemoPayload.progress || [{
                                    v: CONSTANTS.BATTLE_VERSION,
                                    b: 0,
                                    seed: battleData?.seed || 0,
                                    attackers: { input: [], heroes: {} },
                                    defenders: { input: [], heroes: {} },
                                }],
                            },
                            context: { actionTs: getActionTs() },
                            ident: 'body',
                        }],
                    });
                    demoEnded = true;
                } catch (cleanupError) {
                    console.warn('[Arena Training] titan demoBattles_endBattle cleanup failed:', cleanupError);
                }
            }
            if (!demoEnded) {
                try {
                    await send({
                        calls: [{
                            name: 'demoBattles_endBattle',
                            args: {
                                result: { win: false, stars: 0 },
                                progress: [{
                                    v: CONSTANTS.BATTLE_VERSION,
                                    b: 0,
                                    seed: battleData?.seed || 0,
                                    attackers: { input: [], heroes: {} },
                                    defenders: { input: [], heroes: {} },
                                }],
                            },
                            context: { actionTs: getActionTs() },
                            ident: 'body',
                        }],
                    });
                } catch (cleanupError) {
                    console.warn('[Arena Training] titan demo close failed:', cleanupError);
                }
            }
        }

        const wins = simulations.filter((s) => s.win).length;
        const losses = simulations.length - wins;
        const winRate = simulations.length ? (wins / simulations.length) * 100 : 0;
        return {
            total: simulations.length,
            wins,
            losses,
            winRate,
            simulations,
            serverSeed,
            attackTitans: atk,
            defenceTitans: def,
            label: matchupLabel,
        };
    }
    let waitForHWH = null;
    if (typeof window !== 'undefined') {
        waitForHWH = setInterval(() => {
            if (window.HWHClasses?.ScriptMenu && window.Send && window.cheats?.BattleCalc && window.HWHFuncs) {
                const scriptMenu = window.HWHClasses.ScriptMenu.getInst();
                if (scriptMenu?.mainMenu) {
                    clearInterval(waitForHWH);
                    initializeExtension();
                }
            }
        }, 200);
    }

    function initializeExtension() {
        const { HWHClasses, HWHFuncs, Send, cheats, lib } = window;
        HWHFuncs.addExtentionName(EXTENSION_NAME, EXTENSION_VERSION, EXTENSION_AUTHOR);

        const training = createArenaTraining({ Send, cheats, lib, HWHFuncs });
        // Keep method `this` intact if callers extract simulateMatchup / runSingle.
        if (typeof training.simulateMatchup === 'function') {
            training.simulateMatchup = training.simulateMatchup.bind(training);
        }
        if (typeof training.runSingle === 'function') {
            training.runSingle = training.runSingle.bind(training);
        }
        window.ArenaTraining = training;

        if (window.LLMHWH) {
            window.LLMHWH.arenaTrainingRun = (options) => training.run(options);
            window.LLMHWH.arenaTrainingStartLoop = (options) => training.startLoop(options);
            window.LLMHWH.arenaTrainingStopLoop = () => training.stopLoop();
            window.LLMHWH.arenaTrainingGetLoopHistory = () => training.getLoopHistory();
            window.LLMHWH.arenaTrainingGetOpponents = (forceRefresh, options) => training.getOpponents(forceRefresh, options);
            window.LLMHWH.arenaTrainingGetResults = () => training.getResults();
            window.LLMHWH.arenaTrainingExportResults = () => training.exportResults();
            window.LLMHWH.arenaTrainingGetStatus = () => training.getStatus();
            window.LLMHWH.arenaTrainingStop = () => training.stop();
            window.LLMHWH.arenaTrainingPause = () => training.pause();
            window.LLMHWH.arenaTrainingResume = () => training.resume();
            window.LLMHWH.arenaTrainingSimulateMatchup = (options) => training.simulateMatchup(options);
            window.LLMHWH.arenaTrainingRunTitanDemo = (options) => training.runTitanDemoTraining(options);
            window.LLMHWH.arenaTrainingGetHwdailyTitanDefenses = () => training.getHwdailyTitanDefenses();
            window.LLMHWH.arenaTrainingRunTitanCounterTrain = (options) => training.runTitanCounterSuggestTrain(
                options?.defense,
                options
            );
        }

        // Binds checkbox (with retry) and schedules auto-start from the saved/checked value.
        bindAutoStartCheckbox(training, HWHFuncs);

        const counterPanel = initializeCounterSuggestPanel({
            HWHClasses, HWHFuncs, Send, cheats, lib, training, titanTrainingPage: null,
        });
        const titanTrainingPage = initializeTitanArenaTrainingPage({ HWHFuncs, training, cheats, lib });
        counterPanel.setTitanTrainingPage?.(titanTrainingPage);
        const transportButtons = installTrainingTransportButtons(training, counterPanel, titanTrainingPage);

        // Keep ▶/⏸/■ labels + enabled state in sync with running/paused/idle.
        if (typeof training.setStatusListener === 'function') {
            training.setStatusListener(() => syncTrainingTransportButtons(transportButtons, training, counterPanel));
        }
        syncTrainingTransportButtons(transportButtons, training, counterPanel);
        setInterval(
            () => syncTrainingTransportButtons(transportButtons, training, counterPanel),
            TRANSPORT_SYNC_MS
        );

        console.log(
            `${EXTENSION_NAME} v${EXTENSION_VERSION} ready — ToE default: RPC start → BattleCalc/salvage → end (GW/CoW-style); live UI: attackTitanArena({ mode: 'live' })`,
        );
    }

    function getMenuButtonLabelEl(button) {
        if (!button) return null;
        // Never fall back to the button root — replacing its textContent wipes HWH's inner DOM/handlers.
        return button.querySelector?.('.scriptMenu_buttonText, .scriptMenu_btnPlate') || null;
    }

    function styleTransportButton(button, { active = false, enabled = true } = {}) {
        if (!button) return;
        button.style.flexGrow = '0';
        button.style.width = '42px';
        button.style.minWidth = '42px';
        // Keep clicks enabled so idle/paused presses can still show a status toast.
        button.style.opacity = enabled ? (active ? '1' : '0.95') : '0.38';
        button.style.cursor = enabled ? 'pointer' : 'default';
        button.dataset.transportEnabled = enabled ? '1' : '0';
        button.dataset.transportActive = active ? '1' : '0';
        if (active && enabled) {
            button.style.boxShadow = 'inset 0 0 0 1px rgba(255,230,150,.55)';
        } else {
            button.style.boxShadow = '';
        }
    }

    function setTransportButton(button, { icon, title, active = false, enabled = true }) {
        if (!button) return;
        button.title = title;
        const label = getMenuButtonLabelEl(button);
        if (label) {
            label.textContent = icon;
        } else if (typeof button.msg !== 'undefined') {
            // Some HWH builds keep the visible caption on .msg
            try { button.msg = icon; } catch (_) { /* ignore */ }
        }
        styleTransportButton(button, { active, enabled });
    }

    function installTrainingTransportButtons(training, counterPanel, titanTrainingPage) {
        const combined = window.HWHClasses.ScriptMenu.getInst().addCombinedButton([
            {
                name: TRAIN_ICON.play,
                title: 'Start arena training loop',
                onClick: () => {
                    const status = training.getStatus?.() || {};
                    const active = !!(status.running || status.loopRunning);
                    if (status.paused && active) {
                        training.resume();
                    } else if (!active) {
                        training.startLoop({ label: 'menu-loop', opponentSource: 'topGet' });
                    } else {
                        window.HWHFuncs?.setProgress?.(
                            'Arena Training: already running — use ⏸ to pause or ■ to stop',
                            false
                        );
                    }
                    syncTrainingTransportButtons(buttons, training, counterPanel);
                },
                color: 'green',
            },
            {
                name: TRAIN_ICON.pause,
                title: 'Pause arena training',
                onClick: () => {
                    const status = training.getStatus?.() || {};
                    const active = !!(status.running || status.loopRunning);
                    if (!active) {
                        window.HWHFuncs?.setProgress?.(
                            'Arena Training: nothing running — press ▶ to start',
                            false
                        );
                    } else if (status.paused) {
                        window.HWHFuncs?.setProgress?.(
                            'Arena Training: already paused — press ▶ to resume',
                            false
                        );
                    } else {
                        training.pause();
                    }
                    syncTrainingTransportButtons(buttons, training, counterPanel);
                },
                color: 'orange',
            },
            {
                name: TRAIN_ICON.stop,
                title: 'Stop arena training',
                onClick: () => {
                    const status = training.getStatus?.() || {};
                    const counterActive = !!(counterPanel?.isActiveWork?.());
                    const active = !!(status.running || status.loopRunning || counterActive);
                    if (!active) {
                        window.HWHFuncs?.setProgress?.(
                            'Arena Training: nothing to stop — press ▶ to start',
                            false
                        );
                    } else {
                        training.stop();
                        counterPanel?.cancelActiveWork?.();
                        window.HWHFuncs?.setProgress?.(
                            'Arena Training: stop requested (loop + Counter Suggest)',
                            true
                        );
                    }
                    syncTrainingTransportButtons(buttons, training, counterPanel);
                },
                color: 'red',
            },
            {
                name: 'Counters',
                title: 'Open Counter Suggest — live gather/CD target, or pick a top-arena opponent',
                onClick: () => counterPanel?.openCounters?.(),
                color: 'purple',
            },
            {
                name: 'Titans',
                title: 'Titan Arena demo training vs HWDaily default defense list',
                onClick: () => titanTrainingPage?.open?.(),
                color: 'blue',
            },
        ]);

        const buttons = {
            play: combined?.children?.[0] || null,
            pause: combined?.children?.[1] || null,
            stop: combined?.children?.[2] || null,
            counters: combined?.children?.[3] || null,
            titans: combined?.children?.[4] || null,
            row: combined || null,
        };

        if (buttons.counters) {
            buttons.counters.style.flexGrow = '1';
        }
        if (buttons.titans) {
            buttons.titans.style.flexGrow = '0';
            buttons.titans.style.minWidth = '56px';
        }
        return buttons;
    }

    function syncTrainingTransportButtons(buttons, training, counterPanel) {
        if (!buttons) return;
        const status = training?.getStatus?.() || {};
        const counterActive = !!(counterPanel?.isActiveWork?.());
        const active = !!(status.running || status.loopRunning || counterActive);
        const isPaused = !!(status.paused && active);

        if (!active) {
            setTransportButton(buttons.play, {
                icon: TRAIN_ICON.play,
                title: '▶ Start arena training loop (idle)',
                active: false,
                enabled: true,
            });
            setTransportButton(buttons.pause, {
                icon: TRAIN_ICON.pause,
                title: '⏸ Pause — nothing running yet',
                active: false,
                enabled: false,
            });
            setTransportButton(buttons.stop, {
                icon: TRAIN_ICON.stop,
                title: '■ Stop — nothing running yet',
                active: false,
                enabled: false,
            });
            return;
        }

        if (isPaused) {
            setTransportButton(buttons.play, {
                icon: TRAIN_ICON.play,
                title: '▶ Resume paused training',
                active: true,
                enabled: true,
            });
            setTransportButton(buttons.pause, {
                icon: TRAIN_ICON.pause,
                title: '⏸ Paused — press ▶ to resume',
                active: true,
                enabled: false,
            });
            setTransportButton(buttons.stop, {
                icon: TRAIN_ICON.stop,
                title: '■ Stop paused training',
                active: false,
                enabled: true,
            });
            return;
        }

        setTransportButton(buttons.play, {
            icon: TRAIN_ICON.play,
            title: '▶ Running — use ⏸ to pause',
            active: false,
            enabled: false,
        });
        setTransportButton(buttons.pause, {
            icon: TRAIN_ICON.pause,
            title: '⏸ Pause training (keeps progress)',
            active: true,
            enabled: true,
        });
        setTransportButton(buttons.stop, {
            icon: TRAIN_ICON.stop,
            title: '■ Stop training (cannot continue)',
            active: false,
            enabled: true,
        });
    }

    function createArenaTraining({ Send, cheats, lib, HWHFuncs }) {
        const BattleCalc = cheats.BattleCalc;
        let running = false;
        let loopRunning = false;
        let stopRequested = false;
        let paused = false;
        let status = { running: false, loopRunning: false, paused: false };
        let lastResults = null;
        let loopSession = null;
        let opponentsCache = null;
        let opponentsMeta = { myPlace: null, serverId: null };
        let statusListener = null;
        /** One shared yield loop so BattleCalc sims do not each sleep a full poll interval. */
        let higherPriorityYieldTask = null;

        function sleep(ms) {
            return new Promise((resolve) => setTimeout(resolve, ms));
        }

        function emitStatusChange() {
            try {
                statusListener?.(getPublicStatus());
            } catch (error) {
                console.warn('[Arena Training] status listener failed:', error);
            }
        }

        function getPublicStatus() {
            return {
                ...status,
                paused,
                running,
                loopRunning,
                loopId: loopSession?.loopId || null,
                roundCount: loopSession?.rounds?.length || 0,
                startedAt: loopSession?.startedAt || null,
                lastSavedAt: loopSession?.lastSavedAt || null,
                lastResultsId: lastResults?.sessionId || null,
            };
        }

        /** Yield CPU while Do All / ToE / dungeon / AutoBattle are active (does not block manual ▶ start). */
        async function waitWhileHigherPriorityBusy() {
            if (stopRequested || !shouldDeferToHigherPriorityWork()) {
                return;
            }
            if (!higherPriorityYieldTask) {
                higherPriorityYieldTask = (async () => {
                    let didYield = false;
                    try {
                        const ok = await delayWhileHigherPriorityBusy({
                            shouldCancel: () => stopRequested,
                            onBeginWait: (busyLabel) => {
                                didYield = true;
                                console.log(`[Arena Training] Yielding to ${busyLabel}`);
                                status.message = `Waiting for ${busyLabel}`;
                                emitStatusChange();
                                HWHFuncs.setProgress?.(`Arena Training: waiting for ${busyLabel}...`, true);
                            },
                            scheduleSleep: (ms) => sleep(ms),
                        });
                        if (ok && didYield && !stopRequested) {
                            HWHFuncs.setProgress?.('Arena Training: resuming after Auto Daily / battles...', true);
                        }
                    } finally {
                        higherPriorityYieldTask = null;
                    }
                })();
            }
            await higherPriorityYieldTask;
        }

        /** Cooperative pause: waits between sims/combos/rounds until resume() or stop(). */
        async function waitWhilePaused() {
            await waitWhileHigherPriorityBusy();
            if (!paused || stopRequested) return;
            let announced = false;
            while (paused && !stopRequested) {
                if (!announced) {
                    announced = true;
                    status.paused = true;
                    status.message = 'Paused by user';
                    emitStatusChange();
                    console.log(
                        '[Arena Training] Paused — press ▶ / ArenaTraining.resume() to continue'
                    );
                    HWHFuncs.setProgress?.(
                        'Arena Training: PAUSED — press ▶ / ArenaTraining.resume() to continue',
                        true
                    );
                }
                await sleep(PAUSE_POLL_MS);
            }
            if (!stopRequested && announced) {
                status.paused = false;
                status.message = 'Resumed';
                emitStatusChange();
                console.log('[Arena Training] Resumed');
                HWHFuncs.setProgress?.('Arena Training: resumed...', true);
            }
        }

        const FATAL_ERROR_PATTERNS = [
            /InvalidSession/i,
            /Invalid session/i,
        ];

        function isFatalTrainingError(error) {
            const message = String(error?.message || error || '');
            return FATAL_ERROR_PATTERNS.some((pattern) => pattern.test(message));
        }

        function throwIfSendError(response, label = 'API call') {
            if (response?.error) {
                throw new Error(`${response.error.name}: ${response.error.description}`);
            }
            for (const item of response?.results || []) {
                if (item?.error) {
                    throw new Error(`${item.error.name}: ${item.error.description}`);
                }
            }
        }

        function stopTrainingOnFatalError(error, context = '') {
            if (!isFatalTrainingError(error)) {
                return false;
            }
            stopRequested = true;
            paused = false;
            loopRunning = false;
            status.paused = false;
            const prefix = context ? `${context}: ` : '';
            status.message = `${prefix}${error.message}`;
            if (loopSession) {
                loopSession.fatalError = error.message;
                loopSession.stoppedAt = new Date().toISOString();
            }
            emitStatusChange();
            HWHFuncs.setProgress(`Arena Training stopped — ${error.message}`, true);
            console.error(`[Arena Training] Fatal error, stopping loop${context ? ` (${context})` : ''}:`, error);
            return true;
        }

        async function fetchMetaTeamCandidates(options = {}) {
            const params = new URLSearchParams();
            if (options.metaTeamsSnapshotId) {
                params.set('snapshotId', String(options.metaTeamsSnapshotId));
            }
            const limit = Number(options.metaTeamsLimit ?? CONSTANTS.DEFAULT_META_TEAMS_LIMIT);
            if (limit > 0) {
                params.set('limit', String(limit));
            }

            try {
                const res = await fetch(`${BRIDGE_URL}/training/meta-candidates?${params}`);
                if (!res.ok) {
                    console.warn('[Arena Training] Bridge meta-candidates failed:', res.status);
                    return { snapshotId: null, candidates: [] };
                }
                const data = await res.json();
                return data.ok
                    ? { snapshotId: data.snapshotId, candidates: data.candidates || [] }
                    : { snapshotId: null, candidates: [] };
            } catch (e) {
                console.warn('[Arena Training] Bridge meta-candidates error:', e.message);
                return { snapshotId: null, candidates: [] };
            }
        }

        function buildMetaTeamCandidates(metaTeams, data, options, defaultBanner) {
            if (!metaTeams?.length) return [];

            const arenaFavor = data.favor?.arena || {};
            const ownedHeroIds = new Set(
                (data.heroes || [])
                    .filter((h) => h?.id && h.id < 6000)
                    .map((h) => Number(h.id))
            );
            const ownedPetIds = new Set(
                (data.heroes || [])
                    .filter((h) => h?.id >= 6000 && h.id < 7000)
                    .map((h) => Number(h.id))
            );
            const arenaPet = data.teams?.arena?.[5];
            const fallbackPet = arenaPet && ownedPetIds.has(Number(arenaPet))
                ? Number(arenaPet)
                : CONSTANTS.DEFAULT_PET_ID;

            const candidates = [];
            for (const team of metaTeams) {
                const heroes = (team.heroIds || team.hero_ids || []).map(Number).filter((id) => id > 0 && id < 6000);
                if (heroes.length !== 5) continue;
                if (!heroes.every((id) => ownedHeroIds.has(id))) continue;

                let pet = team.pet != null ? Number(team.pet) : null;
                if (pet && !ownedPetIds.has(pet)) {
                    pet = fallbackPet;
                }
                if (!pet) {
                    pet = fallbackPet;
                }

                const banner = team.banner != null ? Number(team.banner) : (defaultBanner || 1);
                candidates.push({
                    heroes,
                    pet,
                    banner,
                    favor: pickFavor(heroes, arenaFavor),
                    source: 'meta-team',
                    metaPopularity: team.popularityCount ?? team.popularity_count ?? null,
                    metaRank: team.rowRank ?? team.row_rank ?? null,
                    metaComboKey: team.comboKey ?? team.combo_key ?? buildComboKey(heroes, pet, banner),
                });
            }

            return candidates;
        }

        function buildMetaTeamOpponents(metaTeams) {
            if (!metaTeams?.length) return [];

            const opponents = [];
            for (let index = 0; index < metaTeams.length; index++) {
                const team = metaTeams[index];
                const heroes = (team.heroIds || team.hero_ids || [])
                    .map(Number)
                    .filter((id) => id > 0 && id < 6000);
                if (heroes.length !== 5) continue;

                const pet = team.pet != null ? Number(team.pet) : CONSTANTS.DEFAULT_PET_ID;
                const banner = team.banner != null ? Number(team.banner) : 1;
                const comboKey = team.comboKey ?? team.combo_key ?? buildComboKey(heroes, pet, banner);
                const heroNames = (team.heroNames || team.hero_names || heroes.map(heroName));
                const popularity = team.popularityCount ?? team.popularity_count ?? null;
                const rank = team.rowRank ?? team.row_rank ?? (index + 1);
                const label = heroNames.length
                    ? `Meta: ${heroNames.join(', ')}`
                    : `Meta team #${rank}`;

                const raw = {
                    userId: `meta_${comboKey.replace(/\|/g, '_')}`,
                    place: String(rank),
                    power: popularity,
                    heroes: [...heroes.map((id) => ({ id })), { id: pet, type: 'pet' }],
                    banners: [{ id: banner }],
                    user: { name: label },
                    source: 'meta-opponent',
                    metaComboKey: comboKey,
                    metaPopularity: popularity,
                    metaRank: rank,
                };

                opponents.push({
                    index: opponents.length,
                    userId: raw.userId,
                    name: label,
                    place: raw.place,
                    power: raw.power,
                    heroes,
                    heroNames,
                    pet,
                    banner,
                    source: raw.source,
                    metaComboKey: comboKey,
                    metaPopularity: popularity,
                    metaRank: rank,
                    raw,
                });
            }

            return opponents;
        }

        async function fetchMetaTeamOpponents(options = {}) {
            const meta = await fetchMetaTeamCandidates(options);
            const opponents = buildMetaTeamOpponents(meta.candidates);
            return {
                snapshotId: meta.snapshotId,
                opponents,
            };
        }

        async function saveRoundToBridge(result) {
            try {
                // Slim before stringify — full BattleCalc payloads used to spike memory into multi-GB.
                const payload = slimTrainingResult(result);
                const res = await fetch(`${BRIDGE_URL}/training/save`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                if (!res.ok) {
                    console.warn('[Arena Training] Bridge save failed:', res.status);
                    return false;
                }
                return true;
            } catch (e) {
                console.warn('[Arena Training] Bridge save error:', e.message);
                return false;
            }
        }

        function buildTitanBridgeSaveBody({
            sessionId,
            kind,
            label,
            powerMode,
            defenseEntry,
            attackTitans,
            attackLabel,
            attackTeamId,
            mechanic,
            fusionLabel,
            summary,
            testerUserId,
            testerName,
            payload,
        }) {
            const defTitans = (defenseEntry?.titans || summary?.defenceTitans || [])
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN);
            const atkTitans = (attackTitans || summary?.attackTitans || [])
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN);
            return {
                sessionId: sessionId || `titan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                kind: kind || summary?.kind || 'titan-demo',
                label: label || defenseEntry?.label || summary?.label || null,
                powerMode: powerMode || summary?.powerMode || null,
                defender: {
                    titans: defTitans,
                    comboKey: buildTitanComboKey(defTitans),
                    userId: defenseEntry?.userId || null,
                    label: defenseEntry?.label || null,
                },
                attack: {
                    titans: atkTitans.length === 5 ? atkTitans : null,
                    label: attackLabel || summary?.label || null,
                    teamId: attackTeamId || summary?.attackTeamId || summary?.candidateId || null,
                    mechanic: mechanic || summary?.mechanic || null,
                    fusionLabel: fusionLabel || summary?.fusionLabel || null,
                },
                winRate: summary?.winRate,
                wins: summary?.wins,
                losses: summary?.losses,
                simulations: summary?.total ?? summary?.simulations,
                total: summary?.total,
                testedAt: new Date().toISOString(),
                tester: {
                    userId: testerUserId || null,
                    name: testerName || null,
                },
                payload: payload || null,
            };
        }

        async function saveTitanResultToBridge(body) {
            try {
                const res = await fetch(`${BRIDGE_URL}/training/titan/save`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                if (!res.ok) {
                    console.warn('[Arena Training] Titan bridge save failed:', res.status);
                    return false;
                }
                return true;
            } catch (e) {
                console.warn('[Arena Training] Titan bridge save error:', e.message);
                return false;
            }
        }

        async function persistTitanRun(saveOpts) {
            if (saveOpts?.skipSave || saveOpts?.saveToBridge === false) return false;
            const isMax = String(saveOpts?.powerMode || '').startsWith('max')
                || saveOpts?.kind === 'titan-counter-max';
            const needsProfile = !isMax && (saveOpts.testerUserId == null || !saveOpts.testerName);
            const profile = needsProfile ? await resolveCurrentTesterProfile() : null;
            const testerUserId = isMax
                ? '0'
                : (saveOpts.testerUserId != null ? saveOpts.testerUserId : profile?.userId);
            const testerName = isMax
                ? 'maxHeros'
                : (saveOpts.testerName || profile?.name || null);
            const body = buildTitanBridgeSaveBody({
                ...saveOpts,
                testerUserId,
                testerName,
            });
            return saveTitanResultToBridge(body);
        }

        function mapTitanRecentRunToSummary(data) {
            if (!data?.ok || !data?.hit) return null;
            const wins = Number(data.wins) || 0;
            const losses = Number(data.losses) || 0;
            const total = Number(data.simulations) || wins + losses;
            if (!Number.isFinite(Number(data.winRate))) return null;
            return {
                winRate: Number(data.winRate),
                wins,
                losses,
                total,
                cached: true,
                skipReason: 'recent-run',
                testedAt: data.testedAt,
            };
        }

        async function fetchTitanRecentSimResult({
            defenseTitans,
            attackTitans,
            attackMaxUpgrade,
            maxAgeDays = TOE_TITAN_TRAIN_CACHE_DAYS,
            testerUserId,
        }) {
            const def = filterFiveTitans(defenseTitans);
            const atk = filterFiveTitans(attackTitans);
            if (def.length !== 5 || atk.length !== 5) return null;
            const params = new URLSearchParams({
                defenseKey: buildTitanComboKey(def),
                attackKey: buildTitanComboKey(atk),
                attackMaxUpgrade: attackMaxUpgrade ? '1' : '0',
                maxAgeDays: String(Number(maxAgeDays) > 0 ? maxAgeDays : TOE_TITAN_TRAIN_CACHE_DAYS),
            });
            if (!attackMaxUpgrade && testerUserId != null && testerUserId !== '') {
                params.set('testerUserId', String(testerUserId));
            }
            try {
                const res = await fetch(`${BRIDGE_URL}/training/titan/recent-run?${params}`);
                if (!res.ok) {
                    console.warn('[Arena Training] Titan recent-run lookup failed:', res.status);
                    return null;
                }
                const data = await res.json();
                return data?.ok ? data : null;
            } catch (error) {
                console.warn('[Arena Training] Titan recent-run lookup error:', error.message);
                return null;
            }
        }

        async function runTitanDemoFromCacheOrSim(trainingApi, defenseEntry, options = {}) {
            const attackMaxUpgrade = options.attackMaxUpgrade === true;
            const maxAgeDays = resolveTitanTrainCacheMaxAgeDays(attackMaxUpgrade, options);
            if (options.useRecentTrainCache !== false) {
                let testerUserId = options.testerUserId;
                if (!attackMaxUpgrade && (testerUserId == null || testerUserId === '')) {
                    try {
                        testerUserId = (await resolveCurrentTesterUserId())?.userId ?? null;
                    } catch (error) {
                        console.warn('[Arena Training] Titan demo cache: no tester userId', error.message);
                    }
                }
                const cached = mapTitanRecentRunToSummary(await fetchTitanRecentSimResult({
                    defenseTitans: defenseEntry.titans,
                    attackTitans: options.attackTitans,
                    attackMaxUpgrade,
                    maxAgeDays,
                    testerUserId,
                }));
                if (cached) {
                    console.log(
                        `[Arena Training] Titan demo cache — ${attackMaxUpgrade ? 'max→max' : 'power→max'}`,
                        cached
                    );
                    return cached;
                }
            }
            return trainingApi.runTitanDemoVsDefense(defenseEntry, options);
        }

        async function fetchTitanCachedMaxCounters(titanIds, minWinRate) {
            const ids = filterFiveTitans(titanIds);
            if (ids.length !== 5) return [];
            const floor = Number(minWinRate) > 0 ? Number(minWinRate) : CONSTANTS.DEFAULT_TARGET_WIN_RATE;
            const params = new URLSearchParams({
                comboKey: buildTitanComboKey(ids),
                minWinRate: String(floor),
                limit: '24',
            });
            try {
                const res = await fetch(`${BRIDGE_URL}/training/titan/counters?${params}`);
                if (!res.ok) {
                    console.warn('[Arena Training] Titan max cache lookup failed:', res.status);
                    return [];
                }
                const data = await res.json();
                if (!data?.ok || !Array.isArray(data.max)) return [];
                return data.max.filter((row) => (
                    filterFiveTitans(row?.titans).length === 5 && Number(row.winRate) >= floor
                ));
            } catch (error) {
                console.warn('[Arena Training] Titan max cache lookup error:', error.message);
                return [];
            }
        }

        function candidateFromCachedMax(row) {
            const titans = filterFiveTitans(row.titans);
            const label = row.label
                || titans.map((id) => resolveTitanName(id, window.cheats, window.lib)).join(' · ');
            return {
                kind: 'cached-max',
                id: row.teamId || row.attackKey || titans.join(','),
                label,
                titans,
                mechanic: TITAN_DEMO_MECHANIC,
                cachedMaxWinRate: Number(row.winRate),
                cachedMaxWins: row.wins,
                cachedMaxLosses: row.losses,
            };
        }

        function resolveOpponentComboContext(opponentRaw, opponentMeta = {}) {
            const team = extractOpponentConfig(opponentRaw || opponentMeta.raw || opponentMeta);
            const heroes = team.hasValidTeam
                ? team.heroes
                : (Array.isArray(opponentMeta.heroes) ? opponentMeta.heroes : []).slice(0, 5);
            const pet = team.pet ?? opponentMeta.pet;
            const banner = team.banner ?? opponentMeta.banner;
            const comboKey = heroes.length === 5
                ? buildComboKey(heroes, pet, banner)
                : null;
            return {
                heroes,
                pet,
                banner,
                comboKey,
                hasValidTeam: team.hasValidTeam || heroes.length === 5,
            };
        }

        async function fetchUserCounterSkipCheck(comboKey, counterLineup, testerUserId, options = {}) {
            const maxAgeDays = Number(options.skipCacheMaxAgeDays ?? CONSTANTS.DEFAULT_SKIP_CACHE_MAX_AGE_DAYS);
            const params = new URLSearchParams({
                comboKey,
                mode: 'user',
                testerUserId: String(testerUserId),
                myPet: String(counterLineup?.pet ?? ''),
                maxAgeDays: String(maxAgeDays),
            });
            for (const heroId of counterLineup?.heroes || []) {
                params.append('myHero', String(heroId));
            }

            try {
                const res = await fetch(`${BRIDGE_URL}/training/skip-check?${params}`);
                if (!res.ok) {
                    console.warn('[Arena Training] Bridge user skip-check failed:', res.status);
                    return { shouldSkip: false, reason: 'bridge_error' };
                }
                const data = await res.json();
                return data.ok ? data : { shouldSkip: false, reason: 'invalid_response' };
            } catch (e) {
                console.warn('[Arena Training] Bridge user skip-check error:', e.message);
                return { shouldSkip: false, reason: 'bridge_unreachable' };
            }
        }

        async function resolveCurrentTesterProfile() {
            try {
                const response = await Send({
                    calls: [{ name: 'userGetInfo', args: {}, ident: 'userGetInfo' }],
                });
                const userInfo = response.results?.find((r) => r.ident === 'userGetInfo')?.result?.response || {};
                const userId = userInfo?.userId ?? userInfo?.id ?? null;
                const name = userInfo?.name ?? userInfo?.nickname ?? null;
                return {
                    userId: userId != null ? String(userId) : null,
                    name: name != null && String(name).trim() ? String(name).trim() : null,
                };
            } catch (e) {
                console.warn('[Arena Training] Could not resolve tester user id:', e.message);
                return { userId: null, name: null };
            }
        }

        async function resolveCurrentTesterUserId() {
            const profile = await resolveCurrentTesterProfile();
            return profile.userId;
        }

        async function fetchOpponentSkipCheck(comboKey, options = {}) {
            const minWinRate = Number(options.skipCacheMinWinRate ?? CONSTANTS.DEFAULT_SKIP_CACHE_MIN_WIN_RATE);
            const maxAgeDays = Number(options.skipCacheMaxAgeDays ?? CONSTANTS.DEFAULT_SKIP_CACHE_MAX_AGE_DAYS);
            const params = new URLSearchParams({
                comboKey,
                minWinRate: String(minWinRate),
                maxAgeDays: String(maxAgeDays),
            });
            const opponentHeroIds = options.opponentHeroIds || options.opponentHeroes;
            if (Array.isArray(opponentHeroIds)) {
                for (const heroId of opponentHeroIds) {
                    params.append('opponentHero', String(heroId));
                }
            }

            try {
                const res = await fetch(`${BRIDGE_URL}/training/skip-check?${params}`);
                if (!res.ok) {
                    console.warn('[Arena Training] Bridge skip-check failed:', res.status);
                    return { shouldSkip: false, reason: 'bridge_error' };
                }
                const data = await res.json();
                return data.ok ? data : { shouldSkip: false, reason: 'invalid_response' };
            } catch (e) {
                console.warn('[Arena Training] Bridge skip-check error:', e.message);
                return { shouldSkip: false, reason: 'bridge_unreachable' };
            }
        }

        function getActionTs() {
            return Date.now();
        }

        function getBattleType(strBattleType) {
            if (!strBattleType) return 'get_pvp';
            if (strBattleType === 'arena' || strBattleType === 'pvp' || strBattleType === 'grand') {
                return 'get_pvp';
            }
            return 'get_pvp';
        }

        function isValidBattleResult(result) {
            return result && result.result && typeof result.result.win === 'boolean';
        }

        function parseHeroes(raw) {
            if (!raw) return [];
            return Array.isArray(raw) ? raw : Object.values(raw);
        }

        function heroPower(hero) {
            return Number(hero?.power || hero?.sumPower || 0);
        }

        function heroName(heroId) {
            return resolveHeroName(heroId, cheats, lib);
        }

        function combinations(items, size, maxCount = Infinity) {
            if (!Array.isArray(items) || items.length < size) return [];
            const limit = maxCount == null || !Number.isFinite(maxCount) ? Infinity : maxCount;
            const result = [];
            const combo = [];
            function backtrack(start) {
                if (result.length >= limit) return;
                if (combo.length === size) {
                    result.push([...combo]);
                    return;
                }
                for (let i = start; i < items.length; i++) {
                    combo.push(items[i]);
                    backtrack(i + 1);
                    combo.pop();
                }
            }
            backtrack(0);
            return result;
        }

        function resolveTesterInfo(userInfo, maxUpgrade = true) {
            if (maxUpgrade !== false) {
                return { userId: '0', name: 'maxHeros', maxUpgrade: true };
            }
            const userId = userInfo?.userId ?? userInfo?.id ?? null;
            const name = userInfo?.name ?? userInfo?.nickname ?? null;
            return {
                userId: userId != null ? String(userId) : null,
                name: name != null ? String(name) : null,
                maxUpgrade: false,
            };
        }

        function counterLineupFromBest(best, arenaFavor = {}) {
            const heroes = (best?.heroes || []).map(Number);
            return {
                heroes,
                pet: Number(best?.pet) || CONSTANTS.DEFAULT_PET_ID,
                banner: best?.banner,
                favor: best?.favor || pickFavor(heroes, arenaFavor),
                source: best?.source || 'max-counter',
                heroNames: best?.heroNames,
            };
        }

        function counterLineupFromCache(cachedMatch, arenaFavor = {}, defaultBanner = 1) {
            const heroes = (cachedMatch?.myHeroIds || []).map(Number).filter((id) => id > 0 && id < 6000);
            const pet = Number(cachedMatch?.myPet) || CONSTANTS.DEFAULT_PET_ID;
            return {
                heroes,
                pet,
                banner: defaultBanner,
                favor: pickFavor(heroes, arenaFavor),
                source: 'cached-counter',
                heroNames: cachedMatch?.myHeroNames,
                cachedWinRate: cachedMatch?.winRate != null ? Number(cachedMatch.winRate) : null,
            };
        }

        function normalizeExcludeKeys(keys = []) {
            return new Set(
                keys.map((entry) => (typeof entry === 'string' ? entry : candidateKey(entry)))
            );
        }

        function buildRatingStashEvents(meta = {}) {
            const actionTs = meta.actionTs || getActionTs();
            const timestamp = meta.timestamp || Math.floor(Date.now() / 1000);
            const sessionNumber = meta.sessionNumber || 1;
            const windowCounter = meta.windowCounter || 12;
            const baseParams = {
                sessionNumber,
                assetsReloadNum: 0,
                assetsType: 'web',
                assetsLoadingPercent: 0,
                assetsLoadingTime: 0,
            };
            return [
                {
                    type: '.client.window.close',
                    params: {
                        ...baseParams,
                        actionTs,
                        windowName: 'rating',
                        prevWindowName: 'global',
                        timestamp,
                        windowCounter,
                    },
                },
                {
                    type: '.client.button.click',
                    params: {
                        ...baseParams,
                        actionTs: actionTs + 100,
                        windowName: 'rating',
                        buttonName: 'rating_tab:0',
                        timestamp,
                        windowCounter: 0,
                        assetsType: 'cache',
                        assetsLoadingTime: 0,
                    },
                },
                {
                    type: '.client.window.open',
                    params: {
                        ...baseParams,
                        actionTs: actionTs + 103,
                        windowName: 'rating',
                        prevWindowName: 'global',
                        timestamp,
                        windowCounter: windowCounter + 1,
                        assetsLoadingTime: 17,
                    },
                },
            ];
        }

        function parseTopGetArenaEntry(entry, users = {}, index = 0) {
            if (!entry || typeof entry !== 'object') return null;

            const userId = entry.userId ?? entry.id ?? entry.uid ?? entry.user_id;
            const user = entry.user || users[String(userId)] || users[userId] || {};
            const heroesRaw = entry.heroes
                || entry.heroIds
                || entry.team?.units
                || entry.team?.heroes
                || entry.defenceTeam?.units
                || entry.defence?.units
                || [];

            const heroes = [];
            const heroItems = Array.isArray(heroesRaw) ? heroesRaw : Object.values(heroesRaw || {});
            for (const item of heroItems) {
                if (typeof item === 'number') {
                    heroes.push({ id: item });
                } else if (item?.id != null) {
                    heroes.push(item);
                }
            }

            const petId = entry.pet ?? entry.team?.pet ?? entry.defenceTeam?.pet;
            if (petId != null && !heroes.some((hero) => (hero?.id || hero) >= 6000)) {
                heroes.push({ id: Number(petId), type: 'pet' });
            }

            if (!heroes.length && !userId) return null;

            const banners = entry.banners
                || (entry.banner != null ? [{ id: entry.banner }] : [])
                || (entry.defenceBanner != null ? [{ id: entry.defenceBanner }] : []);

            return {
                userId: userId != null ? String(userId) : `top_${index}`,
                place: entry.place ?? entry.rank ?? entry.position ?? String(index + 1),
                power: entry.power ?? entry.teamPower ?? entry.score ?? entry.value,
                heroes,
                banners,
                user: { name: user.name || entry.name || entry.nickname || `Top ${index + 1}` },
                source: 'topGet',
            };
        }

        function normalizeArenaTopResponse(response, users = {}) {
            if (!response) return [];

            const userMap = users && typeof users === 'object' ? users : {};
            let entries = [];

            if (Array.isArray(response.top)) {
                entries = response.top;
            } else if (Array.isArray(response)) {
                entries = response;
            } else if (Array.isArray(response.list)) {
                entries = response.list;
            } else if (Array.isArray(response.rating)) {
                entries = response.rating;
            } else if (Array.isArray(response.data)) {
                entries = response.data;
            } else if (Array.isArray(response.entries)) {
                entries = response.entries;
            } else if (typeof response === 'object') {
                entries = Object.entries(response)
                    .filter(([key]) => key !== 'users' && key !== 'place')
                    .map(([, value]) => value)
                    .filter((value) => (
                        value
                        && typeof value === 'object'
                        && !Array.isArray(value)
                        && (value.heroes || value.heroIds || value.team || value.userId || value.id)
                    ));
            }

            return entries
                .map((entry, index) => parseTopGetArenaEntry(entry, userMap, index))
                .filter((entry) => entry && extractOpponentConfig(entry).hasValidTeam);
        }

        function extractTopGetResult(response) {
            return response?.results?.find((r) => (
                r.ident === 'group_1_body' || r.ident === 'topGet'
            ))?.result?.response;
        }

        async function resolveServerId(options = {}) {
            if (options.serverId != null) return Number(options.serverId);
            const response = await Send({
                calls: [{ name: 'userGetInfo', args: {}, ident: 'userGetInfo' }],
            });
            const userInfo = response.results?.find((r) => r.ident === 'userGetInfo')?.result?.response || {};
            return Number(userInfo.serverId || userInfo.server || 0) || null;
        }

        async function fetchArenaTopOpponents(options = {}) {
            const actionTs = getActionTs();
            const serverId = await resolveServerId(options);
            if (!serverId) {
                throw new Error('Could not resolve serverId for topGet arena');
            }

            const calls = [];
            if (options.skipStashClient !== true) {
                calls.push({
                    name: 'stashClient',
                    args: { data: buildRatingStashEvents({ ...options.stashMeta, actionTs }) },
                    context: { actionTs },
                    ident: 'group_0_body',
                });
            }

            calls.push({
                name: 'topGet',
                args: {
                    type: 'arena',
                    extraId: options.extraId ?? 0,
                    serverId,
                },
                context: { actionTs: actionTs + 1500 },
                ident: 'group_1_body',
            });

            const response = await Send({ calls });
            if (response?.error) {
                throw new Error(`${response.error.name}: ${response.error.description}`);
            }

            const topGetResult = extractTopGetResult(response);
            const users = topGetResult?.users || {};
            let opponents = normalizeArenaTopResponse(topGetResult, users);
            if (options.opponentLimit > 0) {
                opponents = opponents.slice(0, options.opponentLimit);
            }
            if (!opponents.length) {
                throw new Error('topGet arena returned no opponent teams');
            }

            opponentsMeta = {
                myPlace: topGetResult?.place || null,
                serverId,
                count: opponents.length,
            };

            return opponents;
        }

        async function fetchArenaFindEnemies() {
            const response = await Send({
                calls: [{ name: 'arenaFindEnemies', args: {}, ident: 'arenaFindEnemies' }],
            });
            return response.results?.find((r) => r.ident === 'arenaFindEnemies')?.result?.response || [];
        }

        async function fetchOpponents(options = {}) {
            const source = options.opponentSource || 'topGet';
            if (source === 'arenaFindEnemies') {
                return fetchArenaFindEnemies();
            }
            return fetchArenaTopOpponents(options);
        }

        async function loadTrainingBaseData() {
            const response = await Send({
                calls: [
                    { name: 'teamGetAll', args: {}, ident: 'teamGetAll' },
                    { name: 'teamGetFavor', args: {}, ident: 'teamGetFavor' },
                    { name: 'heroGetAll', args: {}, ident: 'heroGetAll' },
                    { name: 'userGetInfo', args: {}, ident: 'userGetInfo' },
                ],
            });

            const get = (ident) => response.results?.find((r) => r.ident === ident)?.result?.response;
            return {
                teams: get('teamGetAll') || {},
                favor: get('teamGetFavor') || {},
                heroes: parseHeroes(get('heroGetAll')),
                userInfo: get('userGetInfo') || {},
            };
        }

        async function loadGameData(options = {}) {
            if (options.opponentOverride) {
                const base = await loadTrainingBaseData();
                return { ...base, opponents: [options.opponentOverride] };
            }

            const [base, opponents] = await Promise.all([
                loadTrainingBaseData(),
                fetchOpponents(options),
            ]);
            return { ...base, opponents };
        }

        function extractOpponentConfig(opponent) {
            const heroes = [];
            let pet = CONSTANTS.DEFAULT_PET_ID;
            let banner = 1;

            for (const item of opponent?.heroes || []) {
                const id = typeof item === 'number' ? item : item?.id;
                if (!id) continue;
                if (id >= 6000 && id < 7000) {
                    pet = id;
                } else if (id < 6000 && heroes.length < 5) {
                    heroes.push(id);
                }
            }

            if (opponent?.pet != null && opponent.pet >= 6000) {
                pet = Number(opponent.pet);
            }

            if (opponent?.banner != null) {
                banner = Number(opponent.banner);
            } else if (opponent?.banners?.[0]) {
                const b = opponent.banners[0];
                banner = typeof b === 'number' ? b : (b?.id || 1);
            }

            const favor = {};
            const sourceFavor = opponent?.favor && typeof opponent.favor === 'object'
                ? opponent.favor
                : null;
            if (sourceFavor) {
                for (const [key, value] of Object.entries(sourceFavor)) {
                    const heroId = Number(key);
                    const petId = Number(
                        value && typeof value === 'object'
                            ? (value.favorPetId ?? value.petId ?? value.id ?? value.pet)
                            : value
                    );
                    if (heroId > 0 && heroId < 6000 && petId >= 6000 && petId < 7000) {
                        favor[String(heroId)] = petId;
                    }
                }
            }
            // When heroes arrive as full unit objects, patronage often lives on favorPetId.
            if (!Object.keys(favor).length) {
                for (const item of opponent?.heroes || []) {
                    if (!item || typeof item !== 'object') continue;
                    const heroId = Number(item.id ?? item.heroId);
                    const petId = Number(item.favorPetId ?? item.patronPetId ?? item.favorPet);
                    if (heroId > 0 && heroId < 6000 && petId >= 6000 && petId < 7000) {
                        favor[String(heroId)] = petId;
                    }
                }
            }
            const bannerStones = opponent?.bannerStones
                || opponent?.defenceBannerStones
                || {};

            return {
                hasValidTeam: heroes.length === 5,
                heroes,
                pet,
                banner,
                favor,
                bannerStones: bannerStones && typeof bannerStones === 'object' ? bannerStones : {},
            };
        }

        function describeOpponentTeam(opponent) {
            const team = extractOpponentConfig(opponent || {});
            return {
                userId: opponent?.userId ?? null,
                name: opponent?.user?.name || opponent?.name || null,
                place: opponent?.place ?? null,
                source: opponent?.source ?? null,
                heroCount: team.heroes.length,
                heroes: team.heroes,
                pet: team.pet,
                banner: team.banner,
            };
        }

        function recordInvalidOpponentRound(loopSession, roundNum, opponentMeta, opponentRaw) {
            const teamInfo = describeOpponentTeam(opponentRaw || opponentMeta);
            console.warn(
                `[Arena Training] Round ${roundNum} skipped — incomplete opponent team (${teamInfo.heroCount}/5 heroes)`,
                teamInfo
            );
            pushLoopRound(loopSession, {
                round: roundNum,
                skipped: true,
                skipReason: 'invalid_opponent_team',
                opponent: {
                    index: opponentMeta?.index,
                    userId: teamInfo.userId,
                    name: teamInfo.name,
                    place: teamInfo.place,
                    source: teamInfo.source,
                    metaComboKey: opponentMeta?.metaComboKey,
                },
                heroCount: teamInfo.heroCount,
                heroes: teamInfo.heroes,
                completedAt: new Date().toISOString(),
            });
        }

        function buildMyTeamConfig(heroIds, pet, banner, arenaFavor, bannerStones = {}) {
            return {
                heroes: heroIds,
                pet,
                banners: [banner],
                favor: pickFavor(heroIds, arenaFavor),
                bannerStones: bannerStones && typeof bannerStones === 'object' ? bannerStones : {},
            };
        }

        async function endDemoBattle(calcResult, battleData) {
            const progress = calcResult.progress?.length
                ? calcResult.progress
                : [{
                    v: CONSTANTS.BATTLE_VERSION,
                    b: 0,
                    seed: battleData?.seed || Math.floor(Math.random() * 1e9),
                    attackers: { input: [], heroes: {} },
                    defenders: { input: [], heroes: {} },
                }];

            const response = await Send({
                calls: [{
                    name: 'demoBattles_endBattle',
                    args: {
                        result: {
                            win: !!calcResult.result?.win,
                            stars: calcResult.result?.stars || 0,
                        },
                        progress,
                    },
                    context: { actionTs: getActionTs() },
                    ident: 'body',
                }],
            });

            throwIfSendError(response, 'demoBattles_endBattle');

            const battle = response?.results?.[0]?.result?.response?.battle;
            return {
                parentId: battle?.parentId,
                battleId: battle?.id,
            };
        }

        function resolveTestFightCount(explicitFallback) {
            return getTestFightCount(
                (name) => HWHFuncs.getInput?.(name),
                explicitFallback || CONSTANTS.DEFAULT_SIMULATIONS
            );
        }

        async function simulateTeam(myTeam, opponentTeam, simulationCount, battleOptions = {}) {
            const count = resolveTestFightCount(simulationCount);
            return runLocalSeededDemo({
                send: Send,
                battleCalc: BattleCalc,
                getBattleType,
                isValidBattleResult,
                endDemo: endDemoBattle,
                myTeam,
                opponentTeam,
                battleOptions,
                count,
                log: (message) => console.log(message),
                setProgress: (message) => HWHFuncs.setProgress(message),
                isStopped: () => stopRequested,
                waitWhilePaused,
                getActionTs,
                throwIfSendError,
            });
        }

        function resolveBanner(userInfo, teams) {
            if (userInfo?.banner) {
                return Array.isArray(userInfo.banner) ? userInfo.banner[0] : userInfo.banner;
            }
            return 1;
        }

        function resolveGrandBanners(userInfo, fallbackBanner = 1) {
            const banners = [];
            if (Array.isArray(userInfo?.banners) && userInfo.banners.length) {
                for (let i = 0; i < 3; i++) {
                    banners.push(Number(userInfo.banners[i] ?? userInfo.banners[0]));
                }
                return banners;
            }
            if (userInfo?.banner != null) {
                const banner = Array.isArray(userInfo.banner) ? userInfo.banner[0] : userInfo.banner;
                return [banner, banner, banner];
            }
            return [fallbackBanner, fallbackBanner + 1, fallbackBanner + 2].map((b) => b || 1);
        }

        function candidateKey(candidate) {
            return `${candidate.heroes.join(',')}:${candidate.pet}`;
        }

        function dedupeCandidates(candidates, seen = new Set()) {
            const unique = [];
            for (const candidate of candidates) {
                const key = candidateKey(candidate);
                if (seen.has(key)) continue;
                seen.add(key);
                unique.push(candidate);
            }
            return unique;
        }

        function resolveHeroPoolSize(options = {}) {
            if (options.topLimit > 0) return Number(options.topLimit);
            if (options.heroPoolSize > 0) return Number(options.heroPoolSize);
            return CONSTANTS.DEFAULT_POOL_SIZE;
        }

        function applyTrainingOptions(options = {}) {
            const heroPoolSize = resolveHeroPoolSize(options);
            return { ...options, heroPoolSize, topLimit: heroPoolSize };
        }

        function resolvePetPool(ownedPets, arenaTeam, options = {}) {
            if (options.petPool?.length) {
                return options.petPool.map(Number);
            }

            const exhaustive = options.searchUntilTarget !== false;
            if (exhaustive) {
                const pets = [...new Set([
                    arenaTeam[5],
                    ...ownedPets,
                    CONSTANTS.DEFAULT_PET_ID,
                ].filter(Boolean))];
                return pets.length ? pets : [CONSTANTS.DEFAULT_PET_ID];
            }

            return [...new Set([
                arenaTeam[5],
                ...ownedPets.slice(0, 3),
                CONSTANTS.DEFAULT_PET_ID,
            ].filter(Boolean))];
        }

        function buildTrainingPools(data, options) {
            const arenaTeam = data.teams?.arena || [];
            const arenaFavor = data.favor?.arena || {};
            const grandFavor = data.favor?.grand || arenaFavor;
            const ownedHeroes = data.heroes
                .filter((h) => h?.id && h.id < 6000)
                .sort((a, b) => heroPower(b) - heroPower(a));

            const ownedPets = data.heroes
                .filter((h) => h?.id >= 6000 && h.id < 7000)
                .sort((a, b) => heroPower(b) - heroPower(a))
                .map((h) => h.id);

            const poolSize = resolveHeroPoolSize(options);
            const heroPool = (options.heroPool?.length
                ? options.heroPool.map(Number)
                : ownedHeroes.slice(0, poolSize).map((h) => h.id));

            const petPool = resolvePetPool(ownedPets, arenaTeam, options);
            const banner = options.banner ?? resolveBanner(data.userInfo, data.teams);
            const grandBanners = resolveGrandBanners(data.userInfo, banner);

            const priorityCandidates = [
                ...buildArenaCandidates(arenaTeam, arenaFavor, banner, options),
                ...buildGrandArenaCandidates(data.teams?.grand || [], grandFavor, grandBanners, banner, options),
            ];

            return {
                arenaTeam,
                arenaFavor,
                heroPool,
                petPool,
                banner,
                priorityCandidates,
            };
        }

        function buildArenaCandidates(arenaTeam, arenaFavor, banner, options = {}) {
            if (options.includeCurrentTeam === false || arenaTeam.length < 6) {
                return [];
            }

            const heroes = arenaTeam.slice(0, 5).map(Number);
            return [{
                heroes,
                pet: Number(arenaTeam[5]),
                banner,
                favor: pickFavor(heroes, arenaFavor),
                source: 'arena-team',
            }];
        }

        function buildGrandArenaCandidates(grandTeams, grandFavor, grandBanners, banner, options = {}) {
            if (options.includeGrandArenaTeams === false || !Array.isArray(grandTeams)) {
                return [];
            }

            const candidates = [];
            grandTeams.forEach((team, index) => {
                if (!Array.isArray(team) || team.length < 6) return;
                const heroes = team.slice(0, 5).map(Number);
                if (heroes.some((id) => !id)) return;
                candidates.push({
                    heroes,
                    pet: Number(team[5]),
                    banner: grandBanners[index] ?? banner,
                    favor: pickFavor(heroes, grandFavor),
                    source: `grand-arena-team-${index + 1}`,
                });
            });
            return candidates;
        }

        function buildGeneratedCandidates(pools, { maxHeroCombos = Infinity, excludeKeys = new Set() } = {}) {
            const { heroPool, petPool, banner, arenaFavor } = pools;
            const heroCombos = combinations(heroPool, 5, maxHeroCombos);
            const generated = [];

            for (const heroIds of heroCombos) {
                for (const pet of petPool) {
                    const candidate = {
                        heroes: heroIds,
                        pet,
                        banner,
                        favor: pickFavor(heroIds, arenaFavor),
                        source: 'generated',
                    };
                    if (excludeKeys.has(candidateKey(candidate))) continue;
                    generated.push(candidate);
                }
            }

            return generated;
        }

        function buildPhasedCandidatePlan(data, options) {
            const pools = buildTrainingPools(data, options);
            const arenaCandidates = buildArenaCandidates(
                pools.arenaTeam,
                pools.arenaFavor,
                pools.banner,
                options
            );
            const grandArenaCandidates = buildGrandArenaCandidates(
                data.teams?.grand || [],
                data.favor?.grand || pools.arenaFavor,
                resolveGrandBanners(data.userInfo, pools.banner),
                pools.banner,
                options
            );
            const priorityCandidates = dedupeCandidates([
                ...arenaCandidates,
                ...grandArenaCandidates,
            ]);

            return {
                ...pools,
                arenaCandidates,
                grandArenaCandidates,
                priorityCandidates,
            };
        }

        function pickOpponent(opponents, options) {
            const validOpponents = (opponents || []).filter((opponent) => extractOpponentConfig(opponent).hasValidTeam);
            if (!validOpponents.length) {
                throw new Error('No arena opponents with complete 5-hero teams available');
            }
            if (options.opponentUserId != null) {
                const found = validOpponents.find((o) => String(o.userId) === String(options.opponentUserId));
                if (!found) {
                    throw new Error(`Opponent ${options.opponentUserId} not found or has incomplete team data`);
                }
                return found;
            }
            const index = Math.max(0, Math.min(validOpponents.length - 1, Number(options.opponentIndex) || 0));
            return validOpponents[index];
        }

        function resolveOpponentRaw(opponents, options) {
            if (options.opponentOverride) {
                return options.opponentOverride;
            }
            if (options.opponentUserId != null) {
                const found = (opponents || []).find((o) => String(o.userId) === String(options.opponentUserId));
                if (found) {
                    return found;
                }
            }
            return pickOpponent(opponents, options);
        }

        return {
            async getOpponents(forceRefresh = false, options = {}) {
                const source = options.opponentSource || 'topGet';
                if (!forceRefresh && opponentsCache?.source === source && opponentsCache?.list) {
                    return opponentsCache.list;
                }

                const opponents = await fetchOpponents({ ...options, opponentSource: source });
                opponentsCache = {
                    source,
                    myPlace: opponentsMeta.myPlace,
                    serverId: opponentsMeta.serverId,
                    list: opponents.map((opp, index) => {
                        const team = extractOpponentConfig(opp);
                        return {
                            index,
                            userId: opp.userId,
                            name: opp.user?.name || `Opponent ${opp.userId}`,
                            place: opp.place,
                            power: opp.power,
                            heroes: team.heroes,
                            heroNames: team.heroes.map(heroName),
                            pet: team.pet,
                            banner: team.banner,
                            source,
                            raw: opp,
                        };
                    }),
                };
                return opponentsCache.list;
            },

            getStatus() {
                return getPublicStatus();
            },

            setStatusListener(listener) {
                statusListener = typeof listener === 'function' ? listener : null;
                return this.getStatus();
            },

            getResults() {
                return lastResults;
            },

            exportResults() {
                return lastResults ? { exportedAt: new Date().toISOString(), ...lastResults } : null;
            },

            pause() {
                if (!running && !loopRunning) {
                    console.log('[Arena Training] Nothing to pause');
                    return { paused: false, ...this.getStatus(), message: 'Nothing to pause' };
                }
                if (paused) {
                    return { paused: true, ...this.getStatus(), message: 'Already paused' };
                }
                paused = true;
                status.paused = true;
                status.message = 'Pause requested…';
                emitStatusChange();
                HWHFuncs.setProgress?.('Arena Training: pause requested (finishing current BattleCalc)…', true);
                console.log('[Arena Training] Pause requested — will idle after the current BattleCalc');
                return { paused: true, ...this.getStatus(), message: 'Pause requested' };
            },

            resume() {
                if (!paused) {
                    return { paused: false, ...this.getStatus(), message: 'Not paused' };
                }
                paused = false;
                status.paused = false;
                status.message = 'Resume requested…';
                emitStatusChange();
                console.log('[Arena Training] Resume requested');
                HWHFuncs.setProgress?.('Arena Training: resuming…', true);
                return { paused: false, ...this.getStatus(), message: 'Resumed' };
            },

            isStopRequested() {
                return !!stopRequested;
            },

            resetStopRequest() {
                stopRequested = false;
                return this.getStatus();
            },

            stop() {
                stopRequested = true;
                paused = false;
                loopRunning = false;
                running = false;
                status.running = false;
                status.loopRunning = false;
                status.paused = false;
                status.message = 'Stop requested…';
                emitStatusChange();
                HWHFuncs.setProgress?.('Arena Training: stop requested', true);
                return this.getStatus();
            },

            stopLoop() {
                return this.stop();
            },

            getLoopHistory() {
                return loopSession;
            },

            getLoopStatus() {
                return {
                    loopRunning,
                    paused,
                    loopId: loopSession?.loopId || null,
                    roundCount: loopSession?.rounds?.length || 0,
                    startedAt: loopSession?.startedAt || null,
                    lastSavedAt: loopSession?.lastSavedAt || null,
                };
            },

            async runCounterPairWorkflow(opponentMeta, runOptions = {}, trainOptions = {}, roundNum = 1) {
                const opponentRaw = runOptions.opponentOverride ?? opponentMeta.raw ?? null;
                const maxTargetWinRate = Number(trainOptions.targetWinRate ?? CONSTANTS.DEFAULT_TARGET_WIN_RATE);
                const userTargetWinRate = Number(
                    trainOptions.userTeamTargetWinRate ?? CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE
                );
                const excludeKeys = normalizeExcludeKeys(trainOptions.excludeCandidateKeys);
                const pairAttempts = [];
                let attempt = 0;
                let finalMaxResult = null;
                let finalUserResult = null;
                let userTargetMet = false;

                const opponentCombo = resolveOpponentComboContext(opponentRaw, opponentMeta);
                const comboKey = opponentCombo.comboKey;
                let workflowTesterUserId;
                const cachedMaxQueue = [];
                let cachedMaxLoaded = false;

                const pushCachedMaxAttempt = (lineup, attemptNum, skipInfo = null) => {
                    const skippedResult = {
                        skipped: true,
                        skipReason: 'cached_counter',
                        attempt: attemptNum,
                        opponentComboKey: comboKey,
                        cachedBestWinRate: lineup.cachedWinRate
                            ?? skipInfo?.bestWinRate
                            ?? skipInfo?.cachedBestWinRate,
                        cachedBestMatch: {
                            myHeroIds: lineup.heroes,
                            myHeroNames: lineup.heroNames,
                            myPet: lineup.pet,
                            winRate: lineup.cachedWinRate,
                        },
                        cachedLastTestedAt: skipInfo?.lastTestedAt ?? skipInfo?.cachedLastTestedAt,
                        counterLineup: lineup,
                        opponent: {
                            index: opponentMeta.index,
                            userId: opponentMeta.userId,
                            name: opponentMeta.name,
                            place: opponentMeta.place,
                            power: opponentMeta.power,
                            source: opponentMeta.source,
                            metaComboKey: opponentMeta.metaComboKey,
                            metaPopularity: opponentMeta.metaPopularity,
                            metaRank: opponentMeta.metaRank,
                        },
                        completedAt: new Date().toISOString(),
                    };
                    pairAttempts.push({
                        attempt: attemptNum,
                        type: 'max-cache',
                        result: slimTrainingResult(skippedResult),
                    });
                    pushLoopRound(loopSession, skippedResult);
                    console.log(
                        `[Arena Training] Round ${roundNum} attempt ${attemptNum} — using cached ${lineup.cachedWinRate?.toFixed?.(1) ?? lineup.cachedWinRate ?? '?'}% counter (${cachedMaxQueue.length} remaining in cache queue)`
                    );
                    return lineup;
                };

                const enqueueCachedMaxMatches = (skipInfo) => {
                    const matches = Array.isArray(skipInfo?.bestMatches) && skipInfo.bestMatches.length
                        ? skipInfo.bestMatches
                        : (skipInfo?.bestMatch || skipInfo?.cachedBestMatch
                            ? [skipInfo.bestMatch || skipInfo.cachedBestMatch]
                            : []);
                    let queued = 0;
                    for (const match of matches) {
                        if (!Array.isArray(match?.myHeroIds) || match.myHeroIds.length !== 5) continue;
                        const lineup = counterLineupFromCache(match);
                        const key = candidateKey(lineup);
                        if (excludeKeys.has(key)) continue;
                        if (cachedMaxQueue.some((entry) => candidateKey(entry) === key)) continue;
                        cachedMaxQueue.push(lineup);
                        queued++;
                    }
                    return queued;
                };

                const tryApplyCachedMaxSkip = (skipInfo, attemptNum) => {
                    const shouldSkip = skipInfo?.shouldSkip || skipInfo?.skipped;
                    if (!shouldSkip) {
                        if (comboKey) {
                            console.log(
                                `[Arena Training] Round ${roundNum} skip-check — no cached ${trainOptions.skipCacheMinWinRate ?? CONSTANTS.DEFAULT_SKIP_CACHE_MIN_WIN_RATE}%+ max counter for ${comboKey}`
                            );
                        }
                        return null;
                    }

                    const queued = enqueueCachedMaxMatches(skipInfo);
                    if (!cachedMaxQueue.length) {
                        console.warn(
                            `[Arena Training] Round ${roundNum} skip-check returned shouldSkip without a usable 5-hero counter`,
                            skipInfo
                        );
                        return null;
                    }
                    if (queued > 0) {
                        console.log(
                            `[Arena Training] Round ${roundNum} — queued ${cachedMaxQueue.length} cached ${trainOptions.skipCacheMinWinRate ?? CONSTANTS.DEFAULT_SKIP_CACHE_MIN_WIN_RATE}%+ max counter(s) to try with user team first`
                        );
                    }
                    return pushCachedMaxAttempt(cachedMaxQueue.shift(), attemptNum, skipInfo);
                };

                while (!stopRequested && (!loopSession || loopRunning)) {
                    await waitWhilePaused();
                    if (stopRequested || (loopSession && !loopRunning)) break;
                    attempt++;
                    let counterLineup = null;
                    let maxResult = null;
                    let usedCache = false;

                    if (
                        !cachedMaxLoaded
                        && trainOptions.skipCachedOpponents !== false
                        && comboKey
                    ) {
                        cachedMaxLoaded = true;
                        const skipInfo = await fetchOpponentSkipCheck(comboKey, {
                            ...trainOptions,
                            opponentHeroIds: opponentCombo.heroes,
                        });
                        counterLineup = tryApplyCachedMaxSkip(skipInfo, attempt);
                        usedCache = !!counterLineup;
                    } else if (cachedMaxQueue.length) {
                        counterLineup = pushCachedMaxAttempt(cachedMaxQueue.shift(), attempt);
                        usedCache = true;
                    }

                    if (!counterLineup) {
                        const defShort = formatLineupShort(
                            opponentCombo.heroes,
                            opponentCombo.pet,
                            heroName
                        );
                        status.message = `R${roundNum} a${attempt} max vs DEF ${defShort}`;
                        HWHFuncs.setProgress(`Arena Training: ${status.message}`, true);
                        maxResult = await this.runSingle({
                            ...trainOptions,
                            maxUpgrade: true,
                            skipCachedOpponents: false,
                            opponentHeroIds: opponentCombo.heroes,
                            excludeCandidateKeys: [...excludeKeys],
                            searchUntilTarget: true,
                            opponentUserId: opponentMeta.userId,
                            opponentIndex: runOptions.opponentIndex ?? opponentMeta.index ?? 0,
                            opponentOverride: opponentRaw,
                            label: `${trainOptions.label}-r${roundNum}-max-a${attempt}`,
                        });
                        finalMaxResult = slimTrainingResult(maxResult);
                        pairAttempts.push({ attempt, type: 'max-search', result: finalMaxResult });
                        pushLoopRound(loopSession, finalMaxResult);

                        if (maxResult?.skipped && maxResult.cachedBestMatch?.myHeroIds?.length === 5) {
                            counterLineup = tryApplyCachedMaxSkip(maxResult, attempt);
                            usedCache = !!counterLineup;
                        }

                        if (!counterLineup) {
                            if (trainOptions.saveToBridge !== false) {
                                const saved = await saveRoundToBridge(finalMaxResult);
                                if (saved && loopSession) {
                                    loopSession.lastSavedAt = new Date().toISOString();
                                }
                            }

                            if (!maxResult.best || maxResult.best.winRate < maxTargetWinRate) {
                                console.log(
                                    `[Arena Training] Round ${roundNum} — no further ${maxTargetWinRate}%+ max counter found after ${attempt} attempt(s)`
                                );
                                break;
                            }

                            counterLineup = counterLineupFromBest(maxResult.best);
                            console.log(
                                `[Arena Training] Round ${roundNum} attempt ${attempt} max — ${maxResult.best.winRate.toFixed(1)}%:`,
                                maxResult.best.heroNames.join(', ')
                            );
                        }
                    } else if (usedCache) {
                        console.log(
                            `[Arena Training] Round ${roundNum} attempt ${attempt} max — cached ${counterLineup.cachedWinRate?.toFixed?.(1) ?? '?'}%:`,
                            (counterLineup.heroNames || counterLineup.heroes.map(heroName)).join(', ')
                        );
                    }

                    let userWinRate = null;
                    let userResult = null;

                    if (
                        trainOptions.skipCachedOpponents !== false
                        && comboKey
                        && counterLineup
                    ) {
                        if (workflowTesterUserId === undefined) {
                            workflowTesterUserId = await resolveCurrentTesterUserId();
                        }
                        if (workflowTesterUserId) {
                            const userSkip = await fetchUserCounterSkipCheck(
                                comboKey,
                                counterLineup,
                                workflowTesterUserId,
                                trainOptions
                            );
                            if (userSkip.shouldSkip) {
                                userWinRate = userSkip.cachedWinRate ?? 0;
                                userResult = {
                                    skipped: true,
                                    skipReason: 'cached_user_counter',
                                    attempt,
                                    opponentComboKey: comboKey,
                                    cachedWinRate: userSkip.cachedWinRate,
                                    cachedMatch: userSkip.cachedMatch,
                                    cachedLastTestedAt: userSkip.lastTestedAt,
                                    tester: {
                                        userId: workflowTesterUserId,
                                        name: userSkip.testerName,
                                        maxUpgrade: false,
                                    },
                                    counterLineup,
                                    best: {
                                        heroes: counterLineup.heroes,
                                        heroNames: counterLineup.heroNames
                                            || counterLineup.heroes.map(heroName),
                                        pet: counterLineup.pet,
                                        winRate: userWinRate,
                                        wins: userSkip.cachedWins,
                                        losses: userSkip.cachedLosses,
                                    },
                                    completedAt: new Date().toISOString(),
                                };
                                pairAttempts.push({
                                    attempt,
                                    type: 'user-cache',
                                    result: slimTrainingResult(userResult),
                                    counterLineup,
                                });
                                pushLoopRound(loopSession, userResult);
                                console.log(
                                    `[Arena Training] Round ${roundNum} attempt ${attempt} user skipped — cached ${userWinRate.toFixed(1)}% within ${trainOptions.skipCacheMaxAgeDays ?? CONSTANTS.DEFAULT_SKIP_CACHE_MAX_AGE_DAYS} days`
                                );
                            }
                        }
                    }

                    if (!userResult) {
                        const atkShort = formatLineupShort(
                            counterLineup.heroes,
                            counterLineup.pet,
                            heroName
                        );
                        const defShort = formatLineupShort(
                            opponentCombo.heroes,
                            opponentCombo.pet,
                            heroName
                        );
                        status.message = `R${roundNum} a${attempt} ATK ${atkShort}  vs  DEF ${defShort}`;
                        HWHFuncs.setProgress(`Arena Training: ${status.message}`, true);
                        userResult = await this.runSingle({
                            ...trainOptions,
                            maxUpgrade: false,
                            counterLineup,
                            counterLineupOnly: true,
                            skipCachedOpponents: false,
                            opponentUserId: opponentMeta.userId,
                            opponentIndex: runOptions.opponentIndex ?? opponentMeta.index ?? 0,
                            opponentOverride: opponentRaw,
                            label: `${trainOptions.label}-r${roundNum}-user-a${attempt}`,
                        });
                        userResult = slimTrainingResult(userResult);
                        pairAttempts.push({ attempt, type: 'user-counter', result: userResult, counterLineup });
                        pushLoopRound(loopSession, userResult);

                        if (trainOptions.saveToBridge !== false) {
                            const userSaved = await saveRoundToBridge(userResult);
                            if (userSaved && loopSession) {
                                loopSession.lastSavedAt = new Date().toISOString();
                            }
                        }

                        userWinRate = userResult.best?.winRate ?? 0;
                    }

                    finalUserResult = slimTrainingResult(userResult);
                    lastResults = finalUserResult;

                    const userHeroNames = userResult.best?.heroNames?.join(', ')
                        || counterLineup.heroNames?.join(', ')
                        || counterLineup.heroes.map(heroName).join(', ');
                    if (!userResult.skipped) {
                        console.log(
                            `[Arena Training] Round ${roundNum} attempt ${attempt} user — ${userWinRate.toFixed(1)}%:`,
                            userHeroNames
                        );
                    }

                    if (userWinRate >= userTargetWinRate) {
                        userTargetMet = true;
                        console.log(
                            `[Arena Training] Round ${roundNum} — user team reached ${userTargetWinRate}%+ with counter lineup`
                        );
                        break;
                    }

                    excludeKeys.add(candidateKey(counterLineup));
                    const nextFromCache = cachedMaxQueue.length > 0;
                    console.log(
                        nextFromCache
                            ? `[Arena Training] Round ${roundNum} — user ${userWinRate.toFixed(1)}% < ${userTargetWinRate}%, trying next cached max counter (${cachedMaxQueue.length} left)`
                            : `[Arena Training] Round ${roundNum} — user ${userWinRate.toFixed(1)}% < ${userTargetWinRate}%, searching another ${maxTargetWinRate}%+ max counter`
                    );

                    const maxAttempts = Number(trainOptions.maxCounterAttempts);
                    if (Number.isFinite(maxAttempts) && maxAttempts > 0 && attempt >= maxAttempts) {
                        console.warn(`[Arena Training] Round ${roundNum} — stopped after ${maxAttempts} counter attempts`);
                        break;
                    }
                }

                const summary = slimTrainingResult({
                    round: roundNum,
                    attempts: attempt,
                    userTargetWinRate,
                    maxTargetWinRate,
                    userTargetMet,
                    excludeCount: excludeKeys.size,
                    pairAttempts,
                    maxResult: finalMaxResult,
                    userResult: finalUserResult,
                    completedAt: new Date().toISOString(),
                });
                lastResults = summary;
                return summary;
            },

            startLoop(options = {}) {
                if (loopRunning) {
                    return { started: false, ...this.getLoopStatus(), message: 'Loop already running' };
                }

                const trainDefaults = {
                    label: 'loop',
                    opponentSource: 'topGet',
                    topLimit: 12,
                    heroPoolSize: 12,
                    maxCombinations: 20,
                    simulationsPerCombo: 10,
                    targetWinRate: CONSTANTS.DEFAULT_TARGET_WIN_RATE,
                    userTeamTargetWinRate: CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE,
                    searchUntilTarget: true,
                    skipCachedOpponents: true,
                    skipCacheMinWinRate: CONSTANTS.DEFAULT_SKIP_CACHE_MIN_WIN_RATE,
                    skipCacheMaxAgeDays: CONSTANTS.DEFAULT_SKIP_CACHE_MAX_AGE_DAYS,
                    includeCurrentTeam: true,
                    includeGrandArenaTeams: true,
                    useMetaTeams: true,
                    useMetaTeamsAsOpponents: true,
                    metaTeamsLimit: CONSTANTS.DEFAULT_META_TEAMS_LIMIT,
                    includeUserTeamTest: true,
                    saveToBridge: true,
                    delayBetweenRoundsMs: 2000,
                    repeatCycle: true,
                    maxRounds: 0,
                };
                const trainOptions = applyTrainingOptions({ ...trainDefaults, ...options });

                loopRunning = true;
                stopRequested = false;
                paused = false;
                loopSession = {
                    loopId: `loop_${Date.now()}`,
                    label: trainOptions.label,
                    startedAt: new Date().toISOString(),
                    config: trainOptions,
                    rounds: [],
                    lastSavedAt: null,
                };

                status.loopRunning = true;
                status.paused = false;
                status.message = 'Loop training started';
                emitStatusChange();

                (async () => {
                    let roundNum = 0;

                    const runOpponentRound = async (opponentMeta, runOptions = {}) => {
                        if (!loopRunning || stopRequested) return false;
                        await waitWhilePaused();
                        if (!loopRunning || stopRequested) return false;
                        if (trainOptions.maxRounds > 0 && roundNum >= trainOptions.maxRounds) {
                            loopRunning = false;
                            return false;
                        }

                        roundNum++;
                        status.loopRound = roundNum;
                        const phaseLabel = runOptions.phaseLabel || 'Loop';
                        const defShort = formatLineupShort(
                            opponentMeta?.heroes || opponentMeta?.heroIds,
                            opponentMeta?.pet,
                            heroName
                        );
                        const defWho = opponentMeta?.name || opponentMeta?.userId || 'opponent';
                        status.message = `${phaseLabel} R${roundNum} vs DEF ${defShort} (${defWho})`;
                        HWHFuncs.setProgress(`Arena Training: ${status.message}`, true);

                        try {
                            const opponentRaw = runOptions.opponentOverride ?? opponentMeta.raw ?? null;
                            if (opponentRaw && !extractOpponentConfig(opponentRaw).hasValidTeam) {
                                recordInvalidOpponentRound(loopSession, roundNum, opponentMeta, opponentRaw);
                                return true;
                            }

                            if (trainOptions.includeUserTeamTest === false) {
                                const result = slimTrainingResult(await this.runSingle({
                                    ...trainOptions,
                                    maxUpgrade: true,
                                    skipCachedOpponents: false,
                                    opponentUserId: opponentMeta.userId,
                                    opponentIndex: runOptions.opponentIndex ?? opponentMeta.index ?? 0,
                                    opponentOverride: opponentRaw,
                                    label: `${trainOptions.label}-r${roundNum}-max`,
                                }));
                                lastResults = result;
                                if (trainOptions.saveToBridge !== false) {
                                    const saved = await saveRoundToBridge(result);
                                    if (saved) loopSession.lastSavedAt = new Date().toISOString();
                                }
                                pushLoopRound(loopSession, result);
                            } else {
                                await this.runCounterPairWorkflow(
                                    opponentMeta,
                                    runOptions,
                                    trainOptions,
                                    roundNum
                                );
                            }
                        } catch (err) {
                            console.error(`[Arena Training] Round ${roundNum} failed:`, err);
                            pushLoopRound(loopSession, {
                                round: roundNum,
                                opponentIndex: opponentMeta?.index,
                                opponentSource: opponentMeta?.source,
                                error: err.message,
                                fatal: isFatalTrainingError(err),
                                completedAt: new Date().toISOString(),
                            });
                            if (stopTrainingOnFatalError(err, `round ${roundNum}`)) {
                                return false;
                            }
                        }

                        if (trainOptions.delayBetweenRoundsMs > 0) {
                            await sleep(trainOptions.delayBetweenRoundsMs);
                        }
                        return true;
                    };

                    try {
                        while (loopRunning && !stopRequested) {
                            await waitWhilePaused();
                            if (!loopRunning || stopRequested) break;
                            const opponents = await this.getOpponents(true, trainOptions);
                            const indexes = Array.isArray(trainOptions.opponentIndexes) && trainOptions.opponentIndexes.length
                                ? trainOptions.opponentIndexes
                                : opponents.map((o) => o.index);

                            for (const idx of indexes) {
                                if (!loopRunning || stopRequested) break;
                                await waitWhilePaused();
                                if (!loopRunning || stopRequested) break;
                                const opponentList = await this.getOpponents(false, trainOptions);
                                const opponentMeta = opponentList.find((o) => o.index === idx);
                                if (!opponentMeta) continue;
                                const shouldContinue = await runOpponentRound.call(this, opponentMeta, {
                                    phaseLabel: 'Arena',
                                    opponentIndex: idx,
                                    opponentOverride: opponentMeta.raw,
                                });
                                if (!shouldContinue) break;
                            }

                            if (
                                loopRunning
                                && !stopRequested
                                && trainOptions.useMetaTeamsAsOpponents !== false
                            ) {
                                const meta = await fetchMetaTeamOpponents(trainOptions);
                                if (meta.opponents.length) {
                                    loopSession.metaOpponentsSnapshotId = meta.snapshotId;
                                    console.log(
                                        `[Arena Training] Meta opponent phase: ${meta.opponents.length} teams from snapshot ${meta.snapshotId}`
                                    );
                                    for (const opponentMeta of meta.opponents) {
                                        if (!loopRunning || stopRequested) break;
                                        await waitWhilePaused();
                                        if (!loopRunning || stopRequested) break;
                                        const shouldContinue = await runOpponentRound.call(this, opponentMeta, {
                                            phaseLabel: 'Meta opponent',
                                            opponentOverride: opponentMeta.raw,
                                            opponentIndex: 0,
                                        });
                                        if (!shouldContinue) break;
                                    }
                                } else {
                                    console.warn('[Arena Training] No meta team opponents available from bridge');
                                }
                            }

                            if (trainOptions.maxRounds > 0 && roundNum >= trainOptions.maxRounds) break;
                            if (!trainOptions.repeatCycle) break;
                        }
                    } finally {
                        loopRunning = false;
                        paused = false;
                        status.loopRunning = false;
                        status.paused = false;
                        status.message = loopSession?.fatalError
                            ? `Loop stopped — ${loopSession.fatalError}`
                            : stopRequested
                                ? `Loop stopped after ${roundNum} rounds`
                                : `Loop finished after ${roundNum} rounds`;
                        loopSession.completedAt = new Date().toISOString();
                        loopSession.totalRounds = roundNum;
                        emitStatusChange();
                        HWHFuncs.setProgress(status.message, true);
                    }
                })();

                HWHFuncs.setProgress('Arena loop training started — results auto-save to bridge', true);
                return { started: true, ...this.getLoopStatus(), message: 'Loop training started' };
            },

            async run(options = {}) {
                this.resetStopRequest();
                options = applyTrainingOptions(options);

                if (options.includeUserTeamTest === false) {
                    return this.runSingle({
                        ...options,
                        maxUpgrade: true,
                        label: `${options.label || 'arena-training'}-max`,
                    });
                }

                const opponents = await this.getOpponents(false, options);
                const opponentRaw = resolveOpponentRaw(opponents, options);
                const opponentMeta = opponents.find((o) => o.raw === opponentRaw)
                    || opponents[options.opponentIndex ?? 0]
                    || (() => {
                        const team = extractOpponentConfig(opponentRaw);
                        return {
                            index: options.opponentIndex ?? 0,
                            userId: opponentRaw?.userId,
                            name: opponentRaw?.user?.name,
                            place: opponentRaw?.place,
                            power: opponentRaw?.power,
                            heroes: team.heroes,
                            pet: team.pet,
                            banner: team.banner,
                            source: opponentRaw?.source || options.opponentSource,
                            raw: opponentRaw,
                        };
                    })();

                return this.runCounterPairWorkflow(
                    opponentMeta,
                    {
                        opponentOverride: opponentRaw,
                        opponentIndex: options.opponentIndex ?? opponentMeta.index ?? 0,
                    },
                    options,
                    1
                );
            },

            async runSingle(options = {}) {
                if (running) {
                    throw new Error('Arena training already running');
                }
                if (stopRequested) {
                    return {
                        skipped: true,
                        stopReason: 'user_stop',
                        label: options.label || 'arena-training',
                        completedAt: new Date().toISOString(),
                    };
                }

                options = applyTrainingOptions(options);
                running = true;
                // Preserve an outer loop pause; only clear pause for standalone single runs.
                if (!loopRunning) {
                    paused = false;
                }
                const maxUpgrade = options.maxUpgrade !== false;
                const userTeamOnly = options.userTeamOnly === true;
                const counterLineupOnly = options.counterLineupOnly === true && !!options.counterLineup;
                const externalExcludeKeys = normalizeExcludeKeys(options.excludeCandidateKeys);
                const sessionSuffix = maxUpgrade ? 'max' : 'user';
                const sessionId = `arena_train_${Date.now()}_${sessionSuffix}`;
                const startedAt = new Date().toISOString();
                const simulationsPerCombo = resolveTestFightCount(options.simulationsPerCombo);
                const targetWinRate = Number(options.targetWinRate ?? CONSTANTS.DEFAULT_TARGET_WIN_RATE);
                const searchUntilTarget = options.searchUntilTarget !== false;

                status = {
                    running: true,
                    loopRunning,
                    paused,
                    sessionId,
                    currentCombo: 0,
                    totalCombos: 0,
                    targetWinRate,
                    searchUntilTarget,
                    label: options.label || 'arena-training',
                    message: 'Loading arena data...',
                };
                emitStatusChange();

                try {
                    HWHFuncs.setProgress('Arena Training: loading opponents and heroes...', true);
                    const data = await loadGameData(options);
                    const tester = resolveTesterInfo(data.userInfo, maxUpgrade);
                    const opponentRaw = resolveOpponentRaw(data.opponents, options);
                    const opponentTeam = extractOpponentConfig(opponentRaw);
                    if (!opponentTeam.hasValidTeam) {
                        const teamInfo = describeOpponentTeam(opponentRaw);
                        throw new Error(
                            `Selected opponent has invalid team data (${teamInfo.heroCount}/5 heroes, user ${teamInfo.userId || teamInfo.name || 'unknown'})`
                        );
                    }

                    const opponentComboKey = buildComboKey(
                        opponentTeam.heroes,
                        opponentTeam.pet,
                        opponentTeam.banner
                    );

                    if (options.skipCachedOpponents !== false && maxUpgrade) {
                        const skipInfo = await fetchOpponentSkipCheck(opponentComboKey, {
                            ...options,
                            opponentHeroIds: opponentTeam.heroes,
                        });
                        if (skipInfo.shouldSkip) {
                            const skippedResult = {
                                sessionId,
                                label: options.label || 'arena-training',
                                startedAt,
                                completedAt: new Date().toISOString(),
                                skipped: true,
                                skipReason: 'cached_counter',
                                opponentComboKey,
                                cachedBestWinRate: skipInfo.bestWinRate,
                                cachedBestMatch: skipInfo.bestMatch,
                                cachedLastTestedAt: skipInfo.lastTestedAt,
                                opponent: {
                                    index: data.opponents.indexOf(opponentRaw),
                                    userId: opponentRaw.userId,
                                    name: opponentRaw.user?.name,
                                    place: opponentRaw.place,
                                    power: opponentRaw.power,
                                    banner: opponentTeam.banner,
                                    source: opponentRaw.source || options.opponentSource || 'topGet',
                                    team: opponentTeam,
                                },
                                config: {
                                    skipCachedOpponents: true,
                                    skipCacheMinWinRate: Number(options.skipCacheMinWinRate ?? CONSTANTS.DEFAULT_SKIP_CACHE_MIN_WIN_RATE),
                                    skipCacheMaxAgeDays: Number(options.skipCacheMaxAgeDays ?? CONSTANTS.DEFAULT_SKIP_CACHE_MAX_AGE_DAYS),
                                },
                            };
                            lastResults = slimTrainingResult(skippedResult);
                            HWHFuncs.setProgress(
                                `Arena Training skipped — cached ${skipInfo.bestWinRate?.toFixed?.(1) ?? skipInfo.bestWinRate}% counter (${opponentComboKey})`,
                                true
                            );
                            return lastResults;
                        }
                    }

                    const plan = buildPhasedCandidatePlan(data, options);
                    const {
                        arenaCandidates,
                        grandArenaCandidates,
                        heroPool,
                        petPool,
                        banner,
                    } = plan;

                    let metaTeamCandidates = [];
                    let metaTeamsSnapshotId = null;
                    if (!userTeamOnly && options.useMetaTeams !== false) {
                        const meta = await fetchMetaTeamCandidates(options);
                        metaTeamsSnapshotId = meta.snapshotId;
                        metaTeamCandidates = buildMetaTeamCandidates(meta.candidates, data, options, banner);
                        if (metaTeamCandidates.length) {
                            console.log(
                                `[Arena Training] Loaded ${metaTeamCandidates.length} meta team candidates from snapshot ${metaTeamsSnapshotId}`
                            );
                        }
                    }

                    const testedKeys = new Set();
                    const rankings = [];
                    let stoppedBecause = 'exhausted';
                    let targetMet = false;
                    let plannedGenerated = 0;
                    let plannedMeta = metaTeamCandidates.length;

                    const battleOptions = { maxUpgrade };
                    const testCandidateBatch = async (candidates, phaseLabel) => {
                        for (let i = 0; i < candidates.length; i++) {
                            await waitWhilePaused();
                            if (stopRequested) {
                                stoppedBecause = 'user_stop';
                                return true;
                            }

                            const candidate = candidates[i];
                            const key = candidateKey(candidate);
                            if (externalExcludeKeys.has(key) || testedKeys.has(key)) continue;
                            testedKeys.add(key);

                            status.currentCombo = rankings.length + 1;
                            status.message = `${phaseLabel} ${i + 1}/${candidates.length}`;

                            const heroLabels = candidate.heroes.map(heroName);
                            const atkLabel = formatLineupShort(candidate.heroes, candidate.pet, heroName);
                            const defLabel = formatLineupShort(opponentTeam.heroes, opponentTeam.pet, heroName);
                            const defName = opponentRaw?.user?.name || opponentRaw?.name || opponentRaw?.userId || 'def';
                            HWHFuncs.setProgress(
                                `Arena Training [${phaseLabel}] ATK ${atkLabel}  vs  DEF ${defLabel} (${defName})`,
                                true
                            );

                            const myTeam = buildMyTeamConfig(
                                candidate.heroes,
                                candidate.pet,
                                candidate.banner ?? banner,
                                candidate.favor,
                                candidate.bannerStones
                            );

                            await yieldForUi();
                            await waitWhilePaused();
                            if (stopRequested) {
                                stoppedBecause = 'user_stop';
                                return true;
                            }
                            const simulation = await simulateTeam(
                                myTeam,
                                opponentTeam,
                                simulationsPerCombo,
                                battleOptions
                            );
                                            rankings.push(slimRankingEntry({
                                rank: 0,
                                heroes: candidate.heroes,
                                heroNames: heroLabels,
                                pet: candidate.pet,
                                banner: myTeam.banners[0],
                                bannerStones: myTeam.bannerStones || {},
                                favor: myTeam.favor,
                                source: candidate.source,
                                wins: simulation.wins,
                                losses: simulation.losses,
                                winRate: simulation.winRate,
                                averageBattleTime: simulation.averageBattleTime,
                                simulations: simulation.simulations,
                            }));

                            if (searchUntilTarget && simulation.winRate >= targetWinRate) {
                                stoppedBecause = 'target_met';
                                targetMet = true;
                                status.message = `Found ${simulation.winRate.toFixed(1)}% in ${phaseLabel}`;
                                return true;
                            }
                        }
                        return false;
                    };

                    status.totalCombos = arenaCandidates.length + grandArenaCandidates.length + plannedMeta;

                    if (counterLineupOnly) {
                        const arenaFavor = data.favor?.arena || {};
                        const candidate = {
                            ...options.counterLineup,
                            banner: options.counterLineup.banner ?? banner,
                            favor: options.counterLineup.favor || pickFavor(options.counterLineup.heroes, arenaFavor),
                            bannerStones: options.counterLineup.bannerStones || {},
                        };
                        if (!candidate.heroNames?.length) {
                            candidate.heroNames = candidate.heroes.map(heroName);
                        }
                        status.totalCombos = 1;
                        status.message = `${maxUpgrade ? 'Max' : 'User'} counter lineup vs ${opponentRaw.user?.name || opponentRaw.userId}`;
                        await testCandidateBatch([candidate], maxUpgrade ? 'counter max' : 'counter user');
                    } else if (userTeamOnly) {
                        status.totalCombos = arenaCandidates.length + grandArenaCandidates.length;
                        status.message = `User team test vs ${opponentRaw.user?.name || opponentRaw.userId}`;
                        if (!(await testCandidateBatch(arenaCandidates, 'user arena'))) {
                            await testCandidateBatch(grandArenaCandidates, 'user grand arena');
                        }
                    } else {
                        status.message = `Phase 1: arena team vs ${opponentRaw.user?.name || opponentRaw.userId}`;

                        if (await testCandidateBatch(arenaCandidates, 'arena')) {
                            // target met or user stopped
                        } else {
                            status.message = `Phase 2: grand arena teams vs ${opponentRaw.user?.name || opponentRaw.userId}`;
                            status.totalCombos += grandArenaCandidates.length;
                            if (!(await testCandidateBatch(grandArenaCandidates, 'grand arena'))) {
                                const runGeneratedPhase = async (phaseNumber) => {
                                    const maxCombinations = options.maxCombinations || CONSTANTS.DEFAULT_MAX_COMBOS;
                                    const generatedCap = searchUntilTarget
                                        ? (options.maxGeneratedCombos || CONSTANTS.DEFAULT_MAX_GENERATED_COMBOS)
                                        : maxCombinations;
                                    const generatedCandidates = buildGeneratedCandidates(plan, {
                                        maxHeroCombos: generatedCap,
                                        excludeKeys: testedKeys,
                                    }).slice(0, generatedCap);

                                    if (generatedCandidates.length > 0) {
                                        plannedGenerated = generatedCandidates.length;
                                        status.totalCombos += plannedGenerated;
                                        status.message = `Phase ${phaseNumber}: testing ${plannedGenerated} generated combos`;
                                        await testCandidateBatch(generatedCandidates, 'generated');
                                    } else if (!searchUntilTarget) {
                                        stoppedBecause = 'max_combos';
                                    }
                                };

                                if (metaTeamCandidates.length > 0) {
                                    status.message = `Phase 3: ${metaTeamCandidates.length} meta teams vs ${opponentRaw.user?.name || opponentRaw.userId}`;
                                    if (!(await testCandidateBatch(metaTeamCandidates, 'meta'))) {
                                        await runGeneratedPhase(4);
                                    }
                                } else {
                                    await runGeneratedPhase(3);
                                }
                            }
                        }
                    }

                    if (stopRequested && stoppedBecause !== 'target_met') {
                        stoppedBecause = 'user_stop';
                    }

                    rankings.sort((a, b) => {
                        if (b.winRate !== a.winRate) return b.winRate - a.winRate;
                        if (b.wins !== a.wins) return b.wins - a.wins;
                        return a.averageBattleTime - b.averageBattleTime;
                    });
                    rankings.forEach((entry, index) => {
                        entry.rank = index + 1;
                    });

                    const bestRanking = rankings[0] || null;
                    if (bestRanking && counterLineupOnly && options.counterLineup) {
                        if (bestRanking.banner == null && options.counterLineup.banner != null) {
                            bestRanking.banner = Number(options.counterLineup.banner);
                        }
                        if ((!bestRanking.bannerStones || !Object.keys(bestRanking.bannerStones).length)
                            && options.counterLineup.bannerStones
                            && typeof options.counterLineup.bannerStones === 'object') {
                            bestRanking.bannerStones = options.counterLineup.bannerStones;
                        }
                        if ((!bestRanking.favor || !Object.keys(bestRanking.favor).length)
                            && options.counterLineup.favor
                            && typeof options.counterLineup.favor === 'object') {
                            bestRanking.favor = options.counterLineup.favor;
                        }
                    }

                    lastResults = slimTrainingResult({
                        sessionId,
                        label: options.label || 'arena-training',
                        startedAt,
                        completedAt: new Date().toISOString(),
                        stoppedEarly: stopRequested,
                        stoppedBecause,
                        targetWinRate,
                        targetMet,
                        tester,
                        searchPhases: {
                            arena: arenaCandidates.length,
                            grandArena: grandArenaCandidates.length,
                            meta: plannedMeta,
                            metaSnapshotId: metaTeamsSnapshotId,
                            generated: plannedGenerated,
                        },
                        opponent: {
                            index: options.opponentOverride ? (options.opponentIndex ?? 0) : data.opponents.indexOf(opponentRaw),
                            userId: opponentRaw.userId,
                            name: opponentRaw.user?.name,
                            place: opponentRaw.place,
                            power: opponentRaw.power,
                            banner: opponentTeam.banner,
                            source: opponentRaw.source || options.opponentSource || 'topGet',
                            metaComboKey: opponentRaw.metaComboKey || null,
                            metaPopularity: opponentRaw.metaPopularity ?? null,
                            metaRank: opponentRaw.metaRank ?? null,
                            team: opponentTeam,
                        },
                        counterLineup: counterLineupOnly && options.counterLineup
                            ? {
                                heroes: options.counterLineup.heroes,
                                pet: options.counterLineup.pet,
                                banner: options.counterLineup.banner,
                                bannerStones: options.counterLineup.bannerStones || {},
                                favor: options.counterLineup.favor || {},
                            }
                            : undefined,
                        config: {
                            heroPool,
                            petPool,
                            simulationsPerCombo,
                            targetWinRate,
                            searchUntilTarget,
                            maxUpgrade: tester.maxUpgrade,
                            userTeamOnly,
                            counterLineupOnly,
                            banner: counterLineupOnly
                                ? (options.counterLineup?.banner ?? bestRanking?.banner ?? null)
                                : undefined,
                            bannerStones: counterLineupOnly
                                ? (options.counterLineup?.bannerStones || bestRanking?.bannerStones || {})
                                : undefined,
                            userTeamTargetWinRate: Number(
                                options.userTeamTargetWinRate ?? CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE
                            ),
                            excludeCandidateCount: externalExcludeKeys.size,
                            maxCombinations: options.maxCombinations || CONSTANTS.DEFAULT_MAX_COMBOS,
                            includeCurrentTeam: options.includeCurrentTeam !== false,
                            includeGrandArenaTeams: options.includeGrandArenaTeams !== false,
                            useMetaTeams: options.useMetaTeams !== false,
                            useMetaTeamsAsOpponents: options.useMetaTeamsAsOpponents !== false,
                            metaTeamsLimit: Number(options.metaTeamsLimit ?? CONSTANTS.DEFAULT_META_TEAMS_LIMIT),
                            metaTeamsSnapshotId: options.metaTeamsSnapshotId || metaTeamsSnapshotId || null,
                            opponentSource: options.opponentSource || 'topGet',
                            topLimit: options.topLimit,
                            heroPoolSize: options.heroPoolSize,
                            opponentLimit: options.opponentLimit || 0,
                            myArenaPlace: opponentsMeta.myPlace,
                        },
                        plannedCombos: arenaCandidates.length + grandArenaCandidates.length + plannedMeta + plannedGenerated,
                        testedCombos: rankings.length,
                        rankings,
                        best: bestRanking,
                    });

                    const best = lastResults.best || rankings[0];
                    const summary = best
                        ? `Best: ${(best.heroNames || []).join(', ')} + pet ${best.pet} (${Number(best.winRate || 0).toFixed(1)}% WR)`
                        : 'No combinations tested';
                    const stopNote = stoppedBecause === 'target_met'
                        ? ` Target ${targetWinRate}%+ reached.`
                        : (searchUntilTarget ? ` Exhausted ${rankings.length} combos (no ${targetWinRate}%+).` : '');
                    HWHFuncs.setProgress(`Arena Training done. ${summary}${stopNote}`, true);
                    console.log('[Arena Training] Results:', {
                        testedCombos: lastResults.testedCombos,
                        bestWinRate: best?.winRate,
                        stoppedBecause: lastResults.stoppedBecause,
                    });
                    return lastResults;
                } finally {
                    running = false;
                    if (!loopRunning) {
                        paused = false;
                    }
                    status = {
                        running: false,
                        loopRunning,
                        paused,
                        sessionId,
                        currentCombo: status.currentCombo,
                        totalCombos: status.totalCombos,
                        message: stopRequested ? 'Stopped by user' : 'Completed',
                    };
                    emitStatusChange();
                }
            },

            async loadOwnedTitans(options = {}) {
                const response = await Send({
                    calls: [
                        { name: 'titanGetAll', args: {}, ident: 'titanGetAll' },
                        { name: 'teamGetAll', args: {}, ident: 'teamGetAll' },
                    ],
                });
                const get = (ident) => response.results?.find((r) => r.ident === ident)?.result?.response;
                const titansRaw = get('titanGetAll');
                const teams = get('teamGetAll') || {};
                const ownedById = {};
                const list = Array.isArray(titansRaw) ? titansRaw : Object.values(titansRaw || {});
                for (const t of list) {
                    if (t?.id != null) ownedById[t.id] = t;
                }
                const clanPvp = filterFiveTitans(teams.clan_pvp_titan);
                const cow = filterFiveTitans(teams.clan_global_pvp_titan);
                const toe = filterFiveTitans(teams.titan_arena);
                const attackTeams = listConfiguredTitanAttackTeams(teams);
                let attack = [];
                if (options.preferClanPvpTitan) {
                    attack = clanPvp.length === 5 ? clanPvp : (cow.length === 5 ? cow : toe);
                } else {
                    attack = toe.length === 5 ? toe : (clanPvp.length === 5 ? clanPvp : cow);
                }
                if (attack.length !== 5 && attackTeams[0]) {
                    attack = attackTeams[0].titans;
                }
                return {
                    ownedById,
                    attackTitans: attack,
                    clanPvpTitans: clanPvp,
                    cowTitans: cow,
                    toeTitans: toe,
                    attackTeams,
                };
            },

            getHwdailyTitanDefenses() {
                return HWDAILY_TITAN_COUNTER_LIST.slice();
            },

            async runTitanDemoVsDefense(defenseEntry, options = {}) {
                if (!defenseEntry?.titans?.length) {
                    throw new Error('Invalid HWDaily defense entry');
                }
                const sims = Number(options.simulationsPerCombo) > 0
                    ? Number(options.simulationsPerCombo)
                    : DEFAULT_TITAN_DEMO_SIMULATIONS;
                const attackContext = options.attackContext
                    || await this.loadOwnedTitans({ preferClanPvpTitan: options.preferClanPvpTitan === true });
                const { ownedById, attackTeams } = attackContext;
                let attackTitans = (options.attackTitans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
                let mechanic = options.mechanic || TITAN_DEMO_MECHANIC;
                let attackTeamId = options.attackTeamId || null;
                if (attackTitans.length !== 5 && attackTeamId) {
                    const pick = (attackTeams || []).find((row) => row.id === attackTeamId);
                    if (pick) {
                        attackTitans = pick.titans;
                        mechanic = pick.mechanic || mechanic;
                    }
                }
                if (attackTitans.length !== 5) {
                    attackTitans = filterFiveTitans(attackContext.attackTitans);
                }
                if (attackTitans.length !== 5) {
                    throw new Error('Set Guild War, CoW, or Titan Arena team (5 titans) in-game first');
                }
                const summary = await runLocalSeededTitanDemo({
                    send: Send,
                    battleCalc: BattleCalc,
                    lib,
                    ownedTitansById: ownedById,
                    attackTitans,
                    defenceTitans: defenseEntry.titans,
                    count: sims,
                    mechanic,
                    battleOptions: {
                        attackMaxUpgrade: options.attackMaxUpgrade === true,
                        defenceMaxUpgrade: options.defenceMaxUpgrade !== false,
                        clearSpiritsWhenMaxUpgrade: options.clearSpiritsWhenMaxUpgrade,
                        spiritArgsOverride: options.spiritArgsOverride,
                    },
                    log: (msg) => console.log(msg),
                    setProgress: (msg) => HWHFuncs.setProgress?.(msg, true),
                    isStopped: () => stopRequested,
                    waitWhilePaused,
                    getActionTs,
                    throwIfSendError,
                });
                const out = {
                    defenseId: defenseEntry.id,
                    label: defenseEntry.label,
                    note: defenseEntry.note,
                    totems: defenseEntry.totems,
                    attackTeamId,
                    mechanic,
                    attackTitans,
                    kind: 'titan-demo',
                    powerMode: options.attackMaxUpgrade === true ? 'max→max' : 'power→max',
                    ...summary,
                };
                if (options.saveToBridge !== false) {
                    await persistTitanRun({
                        sessionId: options.sessionId
                            || `titan-demo-${defenseEntry.id || 'def'}-${attackTeamId || 'atk'}-${Date.now()}`,
                        kind: 'titan-demo',
                        powerMode: out.powerMode,
                        defenseEntry,
                        attackTitans,
                        attackLabel: options.attackLabel
                            || (attackTeams || []).find((t) => t.id === attackTeamId)?.label
                            || attackTeamId
                            || out.label,
                        attackTeamId,
                        mechanic,
                        summary: out,
                        saveToBridge: options.saveToBridge,
                    });
                }
                return out;
            },

            async runTitanDemoFromCacheOrSim(defenseEntry, options = {}) {
                return runTitanDemoFromCacheOrSim(this, defenseEntry, options);
            },

            fetchTitanCachedMaxCounters(titanIds, minWinRate) {
                return fetchTitanCachedMaxCounters(titanIds, minWinRate);
            },

            /**
             * Max→max: fixed attack titans, sweep fusion (spirit) pairs on your totem elements.
             */
            async runTitanFusionLab(defenseEntry, options = {}) {
                if (!defenseEntry?.titans?.length) throw new Error('Invalid titan defense');
                const attackContext = options.attackContext
                    || await this.loadOwnedTitans({ preferClanPvpTitan: options.preferClanPvpTitan === true });
                const { ownedById, attackTeams } = attackContext;
                let attackTitans = filterFiveTitans(options.attackTitans);
                let mechanic = options.mechanic || TITAN_DEMO_MECHANIC;
                const attackTeamId = options.attackTeamId || null;
                if (attackTitans.length !== 5 && attackTeamId) {
                    const pick = (attackTeams || []).find((row) => row.id === attackTeamId);
                    if (pick) {
                        attackTitans = pick.titans;
                        mechanic = pick.mechanic || mechanic;
                    }
                }
                if (attackTitans.length !== 5) {
                    attackTitans = filterFiveTitans(attackContext.attackTitans);
                }
                if (attackTitans.length !== 5) {
                    throw new Error('Select an attack team with 5 titans first');
                }
                const sims = Number(options.simulationsPerCombo) > 0
                    ? Number(options.simulationsPerCombo)
                    : TITAN_FUSION_LAB_SIMS;
                const combos = enumerateAttackFusionCombos(attackTitans, ownedById, lib, {
                    maxCombos: options.maxCombos || MAX_TITAN_FUSION_COMBOS,
                    ownedOnly: options.ownedOnly !== false,
                });
                const defRanked = rankTitanElements(defenseEntry.titans, lib).slice(0, 2);
                const defSlots = defenseSpiritPairsFromFusionList(
                    defenseEntry.titans,
                    defenseEntry,
                    lib,
                    window.cheats
                );
                const atkRanked = rankTitanElements(attackTitans, lib).slice(0, 2);
                const results = [];
                let best = null;
                for (const attackSlots of combos) {
                    if (stopRequested) break;
                    await waitWhilePaused();
                    const spiritArgsOverride = buildExplicitSpiritArgs(
                        atkRanked,
                        defRanked,
                        attackSlots,
                        defSlots
                    );
                    const summary = await runLocalSeededTitanDemo({
                        send: Send,
                        battleCalc: BattleCalc,
                        lib,
                        ownedTitansById: ownedById,
                        attackTitans,
                        defenceTitans: defenseEntry.titans,
                        count: sims,
                        mechanic,
                        battleOptions: {
                            attackMaxUpgrade: true,
                            defenceMaxUpgrade: true,
                            clearSpiritsWhenMaxUpgrade: false,
                            spiritArgsOverride,
                        },
                        log: (msg) => console.log(msg),
                        setProgress: (msg) => HWHFuncs.setProgress?.(msg, true),
                        isStopped: () => stopRequested,
                        waitWhilePaused,
                        getActionTs,
                        throwIfSendError,
                    });
                    const row = {
                        kind: 'titan-fusion-lab',
                        powerMode: 'max→max',
                        fusionLabel: formatFusionComboLabel(attackSlots, lib, window.cheats),
                        attackSlots,
                        defenseSlots: defSlots,
                        attackTeamId,
                        attackTitans,
                        ...summary,
                    };
                    results.push(row);
                    if (!best || row.winRate > best.winRate) best = row;
                    if (options.saveToBridge !== false) {
                        await persistTitanRun({
                            sessionId: `titan-fusion-${defenseEntry.id || 'def'}-${results.length}-${Date.now()}`,
                            kind: 'titan-fusion-lab',
                            powerMode: 'max→max',
                            defenseEntry,
                            attackTitans,
                            attackLabel: row.fusionLabel,
                            attackTeamId,
                            mechanic,
                            fusionLabel: row.fusionLabel,
                            summary: row,
                        });
                    }
                }
                const payload = {
                    kind: 'titan-fusion-lab',
                    powerMode: 'max→max',
                    defenseId: defenseEntry.id,
                    label: defenseEntry.label,
                    combosTested: results.length,
                    best,
                    results,
                };
                if (options.saveToBridge !== false && best) {
                    await persistTitanRun({
                        sessionId: `titan-fusion-best-${defenseEntry.id || 'def'}-${Date.now()}`,
                        kind: 'titan-fusion-lab-best',
                        powerMode: 'max→max',
                        defenseEntry,
                        attackTitans,
                        attackTeamId,
                        mechanic,
                        fusionLabel: best.fusionLabel,
                        summary: best,
                        payload: { combosTested: results.length },
                    });
                }
                return payload;
            },

            /**
             * Power→max: sweep configured attack teams (GW / CoW / ToE) with your equipped fusion presets.
             */
            async runTitanTeamLab(defenseEntry, options = {}) {
                if (!defenseEntry?.titans?.length) throw new Error('Invalid titan defense');
                const attackContext = options.attackContext
                    || await this.loadOwnedTitans({ preferClanPvpTitan: options.preferClanPvpTitan === true });
                const { ownedById, attackTeams } = attackContext;
                const teams = Array.isArray(options.attackTeams) && options.attackTeams.length
                    ? options.attackTeams
                    : attackTeams;
                if (!teams.length) {
                    throw new Error('Set Guild War, CoW, or Titan Arena team (5 titans) in-game');
                }
                const sims = Number(options.simulationsPerCombo) > 0
                    ? Number(options.simulationsPerCombo)
                    : TITAN_TEAM_LAB_SIMS;
                const defRanked = rankTitanElements(defenseEntry.titans, lib).slice(0, 2);
                const defSlots = defenseSpiritPairsFromFusionList(
                    defenseEntry.titans,
                    defenseEntry,
                    lib,
                    window.cheats
                );
                const results = [];
                let best = null;
                for (const team of teams) {
                    if (stopRequested) break;
                    await waitWhilePaused();
                    const atkRanked = rankTitanElements(team.titans, lib).slice(0, 2);
                    const atkSlots = atkRanked.map((el) => ({
                        element: el,
                        pair: skillsForTitanElement(el, team.titans, ownedById, lib),
                    }));
                    const spiritArgsOverride = buildExplicitSpiritArgs(
                        atkRanked,
                        defRanked,
                        atkSlots,
                        defSlots
                    );
                    const summary = await runLocalSeededTitanDemo({
                        send: Send,
                        battleCalc: BattleCalc,
                        lib,
                        ownedTitansById: ownedById,
                        attackTitans: team.titans,
                        defenceTitans: defenseEntry.titans,
                        count: sims,
                        mechanic: team.mechanic || TITAN_DEMO_MECHANIC,
                        battleOptions: {
                            attackMaxUpgrade: false,
                            defenceMaxUpgrade: true,
                            clearSpiritsWhenMaxUpgrade: false,
                            spiritArgsOverride,
                        },
                        log: (msg) => console.log(msg),
                        setProgress: (msg) => HWHFuncs.setProgress?.(msg, true),
                        isStopped: () => stopRequested,
                        waitWhilePaused,
                        getActionTs,
                        throwIfSendError,
                    });
                    const row = {
                        kind: 'titan-team-lab',
                        powerMode: 'power→max',
                        teamLabel: team.label,
                        attackTeamId: team.id,
                        attackTitans: team.titans,
                        mechanic: team.mechanic,
                        ...summary,
                    };
                    results.push(row);
                    if (!best || row.winRate > best.winRate) best = row;
                    if (options.saveToBridge !== false) {
                        await persistTitanRun({
                            sessionId: `titan-team-${defenseEntry.id || 'def'}-${team.id}-${Date.now()}`,
                            kind: 'titan-team-lab',
                            powerMode: 'power→max',
                            defenseEntry,
                            attackTitans: team.titans,
                            attackLabel: team.label,
                            attackTeamId: team.id,
                            mechanic: team.mechanic,
                            summary: row,
                        });
                    }
                }
                const teamPayload = {
                    kind: 'titan-team-lab',
                    powerMode: 'power→max',
                    defenseId: defenseEntry.id,
                    label: defenseEntry.label,
                    teamsTested: results.length,
                    best,
                    results,
                };
                if (options.saveToBridge !== false && best) {
                    await persistTitanRun({
                        sessionId: `titan-team-best-${defenseEntry.id || 'def'}-${Date.now()}`,
                        kind: 'titan-team-lab-best',
                        powerMode: 'power→max',
                        defenseEntry,
                        attackTitans: best.attackTitans,
                        attackLabel: best.teamLabel,
                        attackTeamId: best.attackTeamId,
                        mechanic: best.mechanic,
                        summary: best,
                        payload: { teamsTested: results.length },
                    });
                }
                return teamPayload;
            },

            /**
             * Counter Suggest titan train, same loop as hero counters:
             * max→max until a lineup clears the max threshold, then that lineup at your power vs max defense.
             * If your power misses the user threshold, exclude it and search the next max→max lineup.
             */
            async runTitanCounterSuggestTrain(defenseEntry, options = {}) {
                if (!defenseEntry?.titans?.length) throw new Error('Invalid titan defense');
                const attackContext = options.attackContext
                    || await this.loadOwnedTitans({ preferClanPvpTitan: options.preferClanPvpTitan === true });
                const { ownedById } = attackContext;
                const sims = Number(options.simulationsPerCombo) > 0
                    ? Number(options.simulationsPerCombo)
                    : TITAN_COUNTER_TRAIN_SIMS;
                const maxTargetWinRate = Number(
                    options.maxTargetWinRate ?? options.targetWinRate ?? CONSTANTS.DEFAULT_TARGET_WIN_RATE
                );
                const userTargetWinRate = Number(
                    options.userTeamTargetWinRate ?? CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE
                );
                const freshCandidates = buildTitanAttackCandidates(
                    options.attackTeamId,
                    attackContext.attackTeams,
                    options.metaLimit || TITAN_COUNTER_META_LIMIT
                );
                const cachedMaxRows = options.skipCachedMax === false
                    ? []
                    : await fetchTitanCachedMaxCounters(defenseEntry.titans, maxTargetWinRate);
                const cachedBySet = new Map();
                const ordered = [];
                for (const row of cachedMaxRows) {
                    const cand = candidateFromCachedMax(row);
                    const key = titanSetKey(cand.titans);
                    if (!key || cachedBySet.has(key)) continue;
                    cachedBySet.set(key, cand);
                    ordered.push(cand);
                }
                for (const cand of freshCandidates) {
                    if (cachedBySet.has(titanSetKey(cand.titans))) continue;
                    ordered.push(cand);
                }
                if (!ordered.length) {
                    throw new Error('No attack or meta titan lineups to test');
                }
                if (cachedBySet.size) {
                    console.log(
                        `[Arena Training] Titan defense ${buildTitanComboKey(defenseEntry.titans)} has ${cachedBySet.size} cached max counter(s) — user power next, max training skipped for those`
                    );
                }
                const maxAttempts = Number(options.maxCounterAttempts);
                const defRanked = rankTitanElements(defenseEntry.titans, lib).slice(0, 2);
                const defSlots = defenseSpiritPairsFromFusionList(
                    defenseEntry.titans,
                    defenseEntry,
                    lib,
                    window.cheats
                );
                const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
                const useRecentTrainCache = options.useRecentTrainCache !== false;
                let trainCacheTesterUserId = null;
                if (useRecentTrainCache) {
                    try {
                        trainCacheTesterUserId = (await resolveCurrentTesterUserId())?.userId ?? null;
                    } catch (error) {
                        console.warn('[Arena Training] Titan train cache: no tester userId', error.message);
                    }
                }
                const tried = [];
                let best = null;
                let bestMax = null;
                let stoppedReason = null;
                let userTargetMet = false;

                const simCandidate = async (cand, attackMaxUpgrade) => {
                    if (useRecentTrainCache) {
                        const cached = mapTitanRecentRunToSummary(await fetchTitanRecentSimResult({
                            defenseTitans: defenseEntry.titans,
                            attackTitans: cand.titans,
                            attackMaxUpgrade,
                            maxAgeDays: resolveTitanTrainCacheMaxAgeDays(attackMaxUpgrade, options),
                            testerUserId: attackMaxUpgrade ? undefined : trainCacheTesterUserId,
                        }));
                        if (cached) {
                            console.log(
                                `[Arena Training] Titan train cache — ${attackMaxUpgrade ? 'max→max' : 'power→max'} ${cand.label}`,
                                { winRate: cached.winRate, testedAt: cached.testedAt }
                            );
                            return {
                                ...cached,
                                kind: cand.kind,
                                candidateId: cand.id,
                                label: cand.label,
                                attackTitans: cand.titans,
                                mechanic: cand.mechanic || TITAN_DEMO_MECHANIC,
                                attackMaxUpgrade,
                                phase: attackMaxUpgrade ? 'max' : 'power',
                                skipped: true,
                            };
                        }
                    }
                    const atkRanked = rankTitanElements(cand.titans, lib).slice(0, 2);
                    const atkSlots = atkRanked.map((el) => {
                        if (attackMaxUpgrade) {
                            const libPairs = spiritSkillPairsForElement(el, ownedById, lib, false);
                            return {
                                element: el,
                                pair: libPairs[0]
                                    || skillsForTitanElement(el, cand.titans, ownedById, lib),
                            };
                        }
                        return {
                            element: el,
                            pair: skillsForTitanElement(el, cand.titans, ownedById, lib),
                        };
                    });
                    const summary = await runLocalSeededTitanDemo({
                        send: Send,
                        battleCalc: BattleCalc,
                        lib,
                        ownedTitansById: ownedById,
                        attackTitans: cand.titans,
                        defenceTitans: defenseEntry.titans,
                        count: sims,
                        mechanic: cand.mechanic || TITAN_DEMO_MECHANIC,
                        battleOptions: {
                            attackMaxUpgrade,
                            defenceMaxUpgrade: true,
                            clearSpiritsWhenMaxUpgrade: false,
                            spiritArgsOverride: buildExplicitSpiritArgs(
                                atkRanked,
                                defRanked,
                                atkSlots,
                                defSlots
                            ),
                        },
                        log: (msg) => console.log(msg),
                        setProgress: (msg) => HWHFuncs.setProgress?.(msg, true),
                        isStopped: () => stopRequested,
                        waitWhilePaused,
                        getActionTs,
                        throwIfSendError,
                    });
                    return {
                        ...summary,
                        kind: cand.kind,
                        candidateId: cand.id,
                        label: cand.label,
                        attackTitans: cand.titans,
                        mechanic: cand.mechanic || TITAN_DEMO_MECHANIC,
                        attackMaxUpgrade,
                        phase: attackMaxUpgrade ? 'max' : 'power',
                    };
                };

                const saveRow = async (row, index, phase) => {
                    if (options.saveToBridge === false) return;
                    await persistTitanRun({
                        sessionId: `titan-counter-${phase}-${defenseEntry.id || 'live'}-${index}-${Date.now()}`,
                        kind: phase === 'max' ? 'titan-counter-max' : 'titan-counter-power',
                        powerMode: phase === 'max' ? 'max→max' : 'power→max',
                        defenseEntry,
                        attackTitans: row.attackTitans,
                        attackLabel: row.label,
                        attackTeamId: row.candidateId,
                        mechanic: row.mechanic,
                        summary: row,
                    });
                };

                for (let index = 0; index < ordered.length; index += 1) {
                    if (stopRequested) {
                        stoppedReason = 'stopped';
                        break;
                    }
                    if (Number.isFinite(maxAttempts) && maxAttempts > 0 && index >= maxAttempts) {
                        stoppedReason = 'max-attempts';
                        break;
                    }
                    await waitWhilePaused();
                    const cand = ordered[index];
                    const progressBase = {
                        index: index + 1,
                        total: ordered.length,
                        label: cand.label,
                        maxTargetWinRate,
                        userTargetWinRate,
                    };
                    let maxRow = null;
                    if (cand.kind === 'cached-max') {
                        maxRow = {
                            kind: cand.kind,
                            candidateId: cand.id,
                            label: cand.label,
                            attackTitans: cand.titans,
                            mechanic: cand.mechanic,
                            winRate: cand.cachedMaxWinRate,
                            wins: cand.cachedMaxWins,
                            losses: cand.cachedMaxLosses,
                            phase: 'max',
                            attackMaxUpgrade: true,
                            skipped: true,
                            skipReason: 'cached_max',
                        };
                        tried.push(maxRow);
                        if (!bestMax || maxRow.winRate > bestMax.winRate) bestMax = maxRow;
                        console.log(
                            `[Arena Training] Titan max→max cached ${cand.cachedMaxWinRate.toFixed(1)}% ${cand.label} — testing your power`
                        );
                        onProgress?.({
                            ...progressBase,
                            phase: 'max-cached',
                            winRate: maxRow.winRate,
                            wins: maxRow.wins,
                            losses: maxRow.losses,
                        });
                    } else {
                        onProgress?.({ ...progressBase, phase: 'max-running' });
                        maxRow = await simCandidate(cand, true);
                        tried.push(maxRow);
                        if (!bestMax || maxRow.winRate > bestMax.winRate) bestMax = maxRow;
                        if (!maxRow.skipped) await saveRow(maxRow, index, 'max');
                        onProgress?.({
                            ...progressBase,
                            phase: 'max-done',
                            winRate: maxRow.winRate,
                            wins: maxRow.wins,
                            losses: maxRow.losses,
                            totalSims: maxRow.total,
                        });
                        if (stopRequested) {
                            stoppedReason = 'stopped';
                            break;
                        }
                        if (maxRow.winRate < maxTargetWinRate) {
                            console.log(
                                `[Arena Training] Titan max→max ${cand.label} ${maxRow.winRate?.toFixed?.(1) ?? maxRow.winRate}% < ${maxTargetWinRate}% — next lineup`
                            );
                            continue;
                        }
                    }

                    onProgress?.({
                        ...progressBase,
                        phase: 'power-running',
                        maxWinRate: maxRow.winRate,
                    });
                    const powerRow = await simCandidate(cand, false);
                    powerRow.maxWinRate = maxRow.winRate;
                    tried.push(powerRow);
                    if (!best || powerRow.winRate > best.winRate) best = powerRow;
                    if (!powerRow.skipped) await saveRow(powerRow, index, 'power');
                    onProgress?.({
                        ...progressBase,
                        phase: 'power-done',
                        winRate: powerRow.winRate,
                        wins: powerRow.wins,
                        losses: powerRow.losses,
                        totalSims: powerRow.total,
                        maxWinRate: maxRow.winRate,
                    });
                    const powerRate = Number(powerRow.winRate);
                    if (Number.isFinite(powerRate) && powerRate >= userTargetWinRate) {
                        userTargetMet = true;
                        stoppedReason = 'user-target';
                        console.log(
                            `[Arena Training] Titan power→max ${cand.label} ${powerRate.toFixed(1)}% — using this team`
                        );
                        break;
                    }
                    console.log(
                        `[Arena Training] Titan power→max ${cand.label} ${Number.isFinite(powerRate) ? powerRate.toFixed(1) : powerRow.winRate}% < ${userTargetWinRate}% — another max→max`
                    );
                }
                if (!stoppedReason) {
                    stoppedReason = bestMax && bestMax.winRate >= maxTargetWinRate ? 'exhausted' : 'no-max-counter';
                }
                const trainPayload = {
                    kind: 'titan-counter-train',
                    defenseId: defenseEntry.id,
                    label: defenseEntry.label,
                    simsPerCandidate: sims,
                    cachedMaxCount: cachedBySet.size,
                    maxTargetWinRate,
                    userTargetWinRate,
                    userTargetMet,
                    stoppedReason,
                    best: best || bestMax,
                    bestMax,
                    bestPower: best,
                    tried,
                    candidatesTested: ordered.length
                        ? new Set(tried.map((row) => row.candidateId)).size
                        : 0,
                };
                if (options.saveToBridge !== false && trainPayload.best) {
                    await persistTitanRun({
                        sessionId: `titan-counter-session-${defenseEntry.id || 'live'}-${Date.now()}`,
                        kind: 'titan-counter-train',
                        powerMode: trainPayload.best.attackMaxUpgrade ? 'max→max' : 'power→max',
                        defenseEntry,
                        attackTitans: trainPayload.best.attackTitans,
                        attackLabel: trainPayload.best.label,
                        attackTeamId: trainPayload.best.candidateId,
                        summary: trainPayload.best,
                        payload: {
                            stoppedReason,
                            userTargetMet,
                            maxTargetWinRate,
                            userTargetWinRate,
                            candidatesTested: trainPayload.candidatesTested,
                        },
                    });
                }
                return trainPayload;
            },

            /**
             * Demo-train your titan_arena team vs the embedded HWDaily defense list (no ToE attempts).
             */
            async runTitanDemoTraining(options = {}) {
                let defs = options.defenses;
                if (!defs) {
                    if (Array.isArray(options.defenseIds) && options.defenseIds.length) {
                        const wanted = new Set(options.defenseIds.map(String));
                        defs = HWDAILY_TITAN_COUNTER_LIST.filter((d) => wanted.has(d.id));
                    } else {
                        defs = HWDAILY_TITAN_COUNTER_LIST.slice();
                    }
                }
                const attackContext = await this.loadOwnedTitans({
                    preferClanPvpTitan: options.preferClanPvpTitan === true,
                });
                let attackTitans = filterFiveTitans(options.attackTitans);
                let attackTeamId = options.attackTeamId || null;
                let mechanic = options.mechanic || null;
                if (attackTitans.length !== 5 && attackTeamId) {
                    const pick = (attackContext.attackTeams || []).find((row) => row.id === attackTeamId);
                    if (pick) {
                        attackTitans = pick.titans;
                        mechanic = pick.mechanic;
                    }
                }
                if (attackContext.attackTitans.length !== 5 && attackTitans.length !== 5) {
                    throw new Error('Set Guild War, CoW, or Titan Arena team (5 titans) in-game first');
                }
                const results = [];
                for (const def of defs) {
                    if (stopRequested) break;
                    await waitWhilePaused();
                    results.push(await this.runTitanDemoVsDefense(def, {
                        ...options,
                        attackContext,
                        attackTitans: attackTitans.length === 5 ? attackTitans : undefined,
                        attackTeamId,
                        mechanic: mechanic || undefined,
                    }));
                }
                lastResults = { kind: 'titan-demo', attackTitans: attackContext.attackTitans, results };
                return lastResults;
            },
            /**
             * SimLab: one current-power (or max) counter lineup vs an explicit enemy team.
             * Reuses counterLineupOnly + opponentOverride; saves to bridge by default.
             */
            async simulateMatchup(options = {}) {
                if (stopRequested) {
                    return {
                        skipped: true,
                        stopReason: 'user_stop',
                        label: options.label || 'simlab-counter',
                        winRate: 0,
                        wins: 0,
                        losses: 0,
                    };
                }
                const myTeam = options.myTeam || {};
                const opponentTeam = options.opponentTeam || {};
                const heroes = (Array.isArray(myTeam.heroes) ? myTeam.heroes : [])
                    .map(Number)
                    .filter((id) => id > 0 && id < 6000);
                const defenceHeroes = (Array.isArray(opponentTeam.heroes) ? opponentTeam.heroes : [])
                    .map(Number)
                    .filter((id) => id > 0 && id < 6000);

                if (heroes.length !== 5) {
                    throw new Error('simulateMatchup requires myTeam.heroes with 5 hero ids');
                }
                if (defenceHeroes.length !== 5) {
                    throw new Error('simulateMatchup requires opponentTeam.heroes with 5 hero ids');
                }

                const pet = Number(myTeam.pet);
                if (!Number.isFinite(pet) || pet < 6000) {
                    throw new Error('simulateMatchup requires myTeam.pet');
                }

                const label = options.label || 'simlab-counter';
                const maxUpgrade = options.maxUpgrade === true;
                const simulationsPerCombo = Number(options.simulationsPerCombo) > 0
                    ? Number(options.simulationsPerCombo)
                    : CONSTANTS.DEFAULT_SIMULATIONS;

                const counterLineup = {
                    heroes,
                    pet,
                    banner: myTeam.banner ?? myTeam.banners?.[0],
                    favor: myTeam.favor && typeof myTeam.favor === 'object' ? myTeam.favor : {},
                    bannerStones: myTeam.bannerStones && typeof myTeam.bannerStones === 'object'
                        ? myTeam.bannerStones
                        : {},
                    heroNames: myTeam.heroNames,
                };

                const opponentOverride = {
                    userId: opponentTeam.userId != null ? String(opponentTeam.userId) : 'simlab-enemy',
                    user: {
                        name: opponentTeam.name
                            || opponentTeam.user?.name
                            || String(opponentTeam.userId || 'SimLab enemy'),
                    },
                    heroes: defenceHeroes,
                    pet: Number(opponentTeam.pet) || CONSTANTS.DEFAULT_PET_ID,
                    banner: Number(opponentTeam.banner) || 1,
                    favor: opponentTeam.favor && typeof opponentTeam.favor === 'object'
                        ? opponentTeam.favor
                        : {},
                    bannerStones: opponentTeam.bannerStones
                        || opponentTeam.defenceBannerStones
                        || {},
                    place: opponentTeam.place,
                    power: opponentTeam.power,
                    source: opponentTeam.source || 'simlab',
                };

                const result = await this.runSingle({
                    label,
                    maxUpgrade,
                    counterLineupOnly: true,
                    counterLineup,
                    opponentOverride,
                    opponentUserId: opponentOverride.userId,
                    simulationsPerCombo,
                    skipCachedOpponents: false,
                    searchUntilTarget: false,
                    useMetaTeams: false,
                    includeCurrentTeam: false,
                    includeGrandArenaTeams: false,
                });

                // Keep SimLab support + grouping metadata on the saved round.
                result.counterLineup = {
                    ...(result.counterLineup || {}),
                    ...counterLineup,
                };
                // Re-assert defense patronage so Target Defense Favor on the detail page is populated.
                if (result.opponent && typeof result.opponent === 'object') {
                    const existingTeam = result.opponent.team && typeof result.opponent.team === 'object'
                        ? result.opponent.team
                        : {};
                    const favor = opponentOverride.favor && typeof opponentOverride.favor === 'object'
                        ? opponentOverride.favor
                        : {};
                    result.opponent = {
                        ...result.opponent,
                        team: {
                            ...existingTeam,
                            heroes: existingTeam.heroes || defenceHeroes,
                            pet: existingTeam.pet ?? opponentOverride.pet,
                            banner: existingTeam.banner ?? opponentOverride.banner,
                            bannerStones: existingTeam.bannerStones || opponentOverride.bannerStones || {},
                            favor: (existingTeam.favor && Object.keys(existingTeam.favor).length)
                                ? existingTeam.favor
                                : favor,
                        },
                    };
                }
                if (options.simLabGroupId) result.simLabGroupId = String(options.simLabGroupId);
                if (options.simLabPhase) result.simLabPhase = String(options.simLabPhase);

                if (options.saveToBridge !== false) {
                    await saveRoundToBridge(result);
                }

                const best = result?.best || result?.rankings?.[0] || null;
                return {
                    wins: Number(best?.wins) || 0,
                    losses: Number(best?.losses) || 0,
                    winRate: Number(best?.winRate) || 0,
                    averageBattleTime: Number(best?.averageBattleTime) || 0,
                    sessionId: result?.sessionId || null,
                    result: slimTrainingResult(result),
                };
            },
        };
    }


    // --- Titan Arena Training page (HWDaily default defenses) ---
    const TITAN_TRAINING_PAGE_VERSION = '1.34.5';
    function initializeTitanArenaTrainingPage({ HWHFuncs, training, cheats, lib }) {
        const HOST_ID = 'ah-titan-arena-training-host';
        document.getElementById(HOST_ID)?.remove();

        const state = {
            visible: false,
            attackTitans: [],
            attackTeams: [],
            selectedAttackId: null,
            selectedId: 'hwd-0',
            simulations: DEFAULT_TITAN_DEMO_SIMULATIONS,
            running: false,
            message: '',
            results: [],
        };

        const host = document.createElement('div');
        host.id = HOST_ID;
        host.style.cssText = 'position:fixed;z-index:99998;top:72px;right:12px;max-height:90vh;';
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { all: initial; font-family: Inter, system-ui, sans-serif; font-size: 12px; }
                .panel {
                    width: 320px; max-height: 88vh; overflow: auto;
                    background: linear-gradient(165deg, #1a2436 0%, #121a28 100%);
                    border: 1px solid rgba(120,180,255,.35);
                    border-radius: 10px;
                    color: #e8f0ff;
                    box-shadow: 0 12px 40px rgba(0,0,0,.45);
                }
                .header { padding: 12px 14px 8px; border-bottom: 1px solid rgba(120,180,255,.2); }
                .title { font-size: 13px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: #a8d4ff; }
                .subtitle { margin-top: 4px; font-size: 11px; color: rgba(232,240,255,.72); line-height: 1.35; }
                .atk { margin-top: 8px; padding: 8px; border-radius: 8px; background: rgba(255,255,255,.05); font-size: 11px; }
                .section { padding: 10px 14px; }
                .section-title { font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #7eb8ff; margin-bottom: 6px; }
                .list { display: flex; flex-direction: column; gap: 4px; max-height: 42vh; overflow: auto; }
                .row {
                    padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(120,180,255,.18);
                    background: rgba(255,255,255,.03); cursor: pointer; text-align: left; color: inherit; width: 100%;
                }
                .row:hover { border-color: rgba(120,180,255,.5); }
                .row.selected { border-color: #7eb8ff; background: rgba(80,130,200,.22); }
                .row-label { font-weight: 600; font-size: 11px; }
                .row-meta { margin-top: 3px; font-size: 10px; color: rgba(232,240,255,.6); }
                .row-rate { margin-top: 4px; font-size: 11px; font-weight: 700; color: #b8f0c0; }
                .footer { padding: 10px 14px 14px; border-top: 1px solid rgba(120,180,255,.2); display: flex; flex-direction: column; gap: 8px; }
                .sim-input { width: 56px; padding: 4px 6px; border-radius: 6px; border: 1px solid rgba(120,180,255,.35); background: #0e1520; color: #e8f0ff; }
                .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
                button {
                    margin: 0; padding: 9px 10px; border-radius: 8px; border: 1px solid rgba(120,180,255,.45);
                    background: rgba(60,100,160,.45); color: #e8f0ff; font-weight: 700; font-size: 11px; cursor: pointer;
                }
                button:disabled { opacity: .45; cursor: default; }
                button.primary { background: linear-gradient(180deg, #3a7ad9, #2459a8); border-color: #6ba8ff; }
                .status { min-height: 2.6em; font-size: 10px; color: rgba(232,240,255,.75); line-height: 1.35; }
                .close { float: right; background: transparent; border: 0; color: #9ec5ff; font-size: 16px; padding: 0 4px; cursor: pointer; }
            </style>
            <div class="panel" hidden>
                <header class="header">
                    <button type="button" class="close" id="closeBtn" title="Close">×</button>
                    <div class="title">Titan Arena Training</div>
                    <div class="subtitle">Demo battles vs HWDaily meta defenses · no ToE attempts</div>
                    <div class="atk" id="atkLine">Attack: loading…</div>
                    <div class="list" id="atkTeamPick" style="margin-top:8px;"></div>
                </header>
                <div class="section">
                    <div class="section-title">Default counter list (${HWDAILY_TITAN_COUNTER_LIST.length} teams)</div>
                    <div class="list" id="defList"></div>
                </div>
                <footer class="footer">
                    <div>Simulations per matchup: <input type="number" class="sim-input" id="simCount" min="1" max="50" value="${DEFAULT_TITAN_DEMO_SIMULATIONS}"></div>
                    <div class="actions">
                        <button type="button" class="primary" id="runOneBtn">Demo selected</button>
                        <button type="button" id="runAllBtn">Demo all</button>
                    </div>
                    <div class="status" id="statusEl"></div>
                </footer>
            </div>
        `;
        document.documentElement.appendChild(host);

        const panel = shadow.querySelector('.panel');
        const defList = shadow.getElementById('defList');
        const atkLine = shadow.getElementById('atkLine');
        const atkTeamPick = shadow.getElementById('atkTeamPick');
        const statusEl = shadow.getElementById('statusEl');
        const simCount = shadow.getElementById('simCount');
        const runOneBtn = shadow.getElementById('runOneBtn');
        const runAllBtn = shadow.getElementById('runAllBtn');
        const closeBtn = shadow.getElementById('closeBtn');

        const nameFn = (id) => resolveTitanName(id, cheats, lib);

        function escapePanelText(text) {
            return String(text ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
        }

        function renderList() {
            defList.innerHTML = '';
            for (const def of HWDAILY_TITAN_COUNTER_LIST) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'row' + (def.id === state.selectedId ? ' selected' : '');
                const atkId = state.selectedAttackId;
                const result = state.results.find((r) => r.defenseId === def.id
                    && (atkId == null || r.attackTeamId === atkId || !r.attackTeamId));
                const rate = result
                    ? `<div class="row-rate">${result.winRate.toFixed(0)}% (${result.wins}W/${result.losses}L)</div>`
                    : '';
                btn.innerHTML = `
                    <div class="row-label">${escapePanelText(def.label)}</div>
                    <div class="row-meta">${escapePanelText(formatTitanLineup(def.titans, nameFn))}${def.note ? ' · ' + escapePanelText(def.note) : ''}</div>
                    ${rate}
                `;
                btn.addEventListener('click', () => {
                    state.selectedId = def.id;
                    renderList();
                });
                defList.appendChild(btn);
            }
        }

        function renderAttackTeamPick() {
            atkTeamPick.innerHTML = '';
            const teams = state.attackTeams || [];
            if (!teams.length) return;
            for (const team of teams) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'row' + (team.id === state.selectedAttackId ? ' selected' : '');
                btn.innerHTML = `
                    <div class="row-label">${escapePanelText(team.label)}</div>
                    <div class="row-meta">${escapePanelText(formatTitanLineup(team.titans, nameFn))}</div>
                `;
                btn.addEventListener('click', () => {
                    state.selectedAttackId = team.id;
                    state.attackTitans = team.titans;
                    render();
                });
                atkTeamPick.appendChild(btn);
            }
        }

        function render() {
            panel.hidden = !state.visible;
            const pick = state.attackTeams.find((t) => t.id === state.selectedAttackId)
                || state.attackTeams[0];
            if (pick) {
                state.selectedAttackId = pick.id;
                state.attackTitans = pick.titans;
            }
            atkLine.textContent = state.attackTitans.length === 5
                ? `Attack: ${pick?.label || 'team'} · ${formatTitanLineup(state.attackTitans, nameFn)}`
                : 'Attack: set Guild War, CoW, or ToE titan team in-game (5 titans)';
            statusEl.textContent = state.message;
            runOneBtn.disabled = state.running || state.attackTitans.length !== 5;
            runAllBtn.disabled = state.running || state.attackTitans.length !== 5;
            renderAttackTeamPick();
            renderList();
        }

        async function refreshAttackTeam() {
            try {
                const ctx = await training.loadOwnedTitans();
                state.attackTeams = ctx.attackTeams || [];
                state.attackTitans = ctx.attackTitans || [];
                state.selectedAttackId = state.attackTeams.find((t) => t.id === 'gw')?.id
                    || state.attackTeams[0]?.id
                    || null;
            } catch (error) {
                state.message = error?.message || String(error);
            }
            render();
        }

        async function runBatch(defs) {
            if (state.running) return;
            state.running = true;
            const sims = Math.max(1, Math.min(50, Number(simCount.value) || DEFAULT_TITAN_DEMO_SIMULATIONS));
            state.simulations = sims;
            state.message = `Running ${defs.length} demo matchup(s)…`;
            render();
            try {
                const pick = state.attackTeams.find((t) => t.id === state.selectedAttackId)
                    || state.attackTeams[0];
                const payload = await training.runTitanDemoTraining({
                    defenses: defs,
                    simulationsPerCombo: sims,
                    preferClanPvpTitan: pick?.id === 'gw',
                    attackTitans: pick?.titans,
                    attackTeamId: pick?.id,
                    mechanic: pick?.mechanic,
                });
                state.results = payload.results || [];
                const last = state.results[state.results.length - 1];
                state.message = last
                    ? `Done — ${last.label}: ${last.winRate.toFixed(0)}% (${last.wins}W/${last.losses}L)`
                    : 'Done';
            } catch (error) {
                state.message = error?.message || String(error);
                console.error('[Titan Arena Training]', error);
            } finally {
                state.running = false;
                await refreshAttackTeam();
            }
        }

        runOneBtn.addEventListener('click', () => {
            const def = HWDAILY_TITAN_COUNTER_LIST.find((d) => d.id === state.selectedId);
            if (def) runBatch([def]);
        });
        runAllBtn.addEventListener('click', () => runBatch(HWDAILY_TITAN_COUNTER_LIST));
        closeBtn.addEventListener('click', () => {
            state.visible = false;
            render();
        });

        async function open() {
            state.visible = true;
            state.message = '';
            await refreshAttackTeam();
            render();
            HWHFuncs.setProgress?.('Titan Arena Training: HWDaily defense list ready', false);
        }

        console.log(`[Arena Training] Titan page v${TITAN_TRAINING_PAGE_VERSION} (${HWDAILY_TITAN_COUNTER_LIST.length} HWDaily defenses)`);
        return { open, refreshAttackTeam };
    }
    // --- Counter Suggest panel (merged from Arena Counter Suggest HwH Ext) ---
    function initializeCounterSuggestPanel({ HWHClasses, HWHFuncs, Send, cheats, lib, training }) {
        let titanTrainingPageRef = null;
        const EXTENSION_NAME = 'Arena Counter Suggest';
        // EXTENSION_VERSION — outer Arena Training HwH Ext version (keeps logs in sync with AHSimLab)
        const COUNTER_LIST_LIMIT = 3;
        const TITAN_HWDLIST_LIMIT = 12;
        const SIMLAB_LIST_LIMIT = 8;
        const PLAYER_CLASS = 'game.model.user.Player';
        const PLAYER_BANNER_DATA_CLASS = 'game.model.user.banner.PlayerBannerData';
        const PLAYER_BANNER_ENTRY_CLASS = 'game.model.user.banner.PlayerBannerEntry';
        const INT_MAP_CLASS = 'haxe.ds.IntMap';
        const BATTLE_TEAM_CLASS = 'game.data.storage.battle.BattleTeam';
        const BANNER_STONE_DESC_CLASS = 'game.data.storage.resource.BannerStoneDescription';
        const SIMLAB_SIMULATIONS = 10;
        const SIMLAB_TARGET_WIN_RATE = 90;
        /** Gold SimLab: full defense favor/flag/slots; badge when win rate ≥ this. */
        const GOLD_SIMLAB_WIN_RATE = 95;
        const GOLD_SIMLAB_MIN_SLOTS = 3;
        const GOLD_SIMLAB_MIN_FAVORS = 5;
        /** Team-pet candidates SimLab tries. 0 = every owned pet (no cap). */
        const SIMLAB_MAX_PETS = 0;
        /** War flags in the game (Fervor…False Immortality). SimLab sweeps all, not only owned. */
        const SIMLAB_BANNER_ID_MAX = 11;
        /** Pattern types in ID order (12 ranks each). Red+6 = last rank → ids 12,24,…,156. */
        const SIMLAB_PATTERN_TYPE_COUNT = 13;
        /** Favor assignment variants to shuffle/sim after pet+flag+slots are locked. */
        const SIMLAB_FAVOR_VARIANT_LIMIT = 10;
        /** 0 = all C(13,3) Red+6 slot triples; set >0 to cap long sweeps. */
        const SIMLAB_MAX_SLOT_COMBOS = 0;
        const HOST_ID = 'ah-arena-counter-suggest-host';
        const POLL_ACTIVE_MS = 600;
        const POLL_IDLE_MS = 2500;
        const POPUP_CLASS = 'game.view.popup.team.ArenaAttackTeamGatherPopupWithEnemyTeam';
        const MEDIATOR_CLASS = 'game.mediator.gui.popup.arena.ArenaAttackTeamGatherPopupMediator';
        const TEAM_GATHER_POPUP_CLASSES = [
            POPUP_CLASS,
            'game.view.popup.team.TeamGatherPopup',
            'game.common.statedTeamGather.StateBasedTeamGatherPopup',
        ];
        const TEAM_GATHER_MEDIATOR_PATTERN = /ArenaAttackTeamGatherPopupMediator|TitanArenaEnemyPopupMediator|TeamGatherPopupMediator/i;
        const CD_ATTACK_POPUP_CLASS = 'game.mechanics.clanDomination.popup.ClanDominationSelectAttackTargetPopup';
        const CD_ATTACK_MEDIATOR_CLASS = 'game.mechanics.clanDomination.mediator.ClanDominationSelectAttackTargetPopupMediator';
        const CD_MAP_POPUP_CLASS = 'game.mechanics.clanDomination.popup.ClanDominationMapPopup';
        const CD_CASTLE_POPUP_CLASS = 'game.mechanics.clanDomination.popup.ClanDominationCastlePopup';
        const POPUP_MANAGER_CLASS = 'game.mediator.gui.popup.GamePopupManager';
        const MIN_WIN_RATE = 50;
        const MAX_AGE_DAYS = 30;
        const CD_CACHE_TTL_MS = 60_000;
        const CD_OBSERVE_TTL_MS = 120_000;

        // Re-inject / Tampermonkey upgrade: tear down previous instance.
        try {
            if (typeof window.__ahCounterSuggestTeardown === 'function') {
                window.__ahCounterSuggestTeardown();
            }
        } catch (error) {
            console.warn(`[${EXTENSION_NAME}] teardown failed:`, error);
        }
        document.getElementById(HOST_ID)?.remove();

        console.log(`${EXTENSION_NAME}: HWH UI is ready, initializing v${EXTENSION_VERSION}...`);

        const classCache = new Map();
        let popupManagerCache = null;
        let popupManagerCacheAt = 0;
        let lastComboKey = null;
        let lastRenderSignature = '';
        let pollDelayMs = POLL_IDLE_MS;
        let lastFetchAt = 0;
        let fetchInFlight = null;
        let panelState = {
            visible: false,
            /** Keep panel open when opened from the Counters menu (poller must not auto-hide). */
            pinned: false,
            status: 'idle',
            message: '',
            mode: 'arena',
            enemy: null,
            counters: null,
            selected: null, // { match, source, key }
            simOptions: [], // prior SimLab loadouts for this defense (current power)
            simBest: null, // full SimLab loadout bound to the selected row
            pickerOpponents: [], // top-arena list when opened from menu without gather/CD
            attacking: false,
            simming: false,
            training: false,
            /** Titan demo win rates keyed by `${attackTeamId}:${defenseId}` */
            titanDemoResults: {},
            titanAttackContext: null,
            titanAttackTeams: [],
            selectedTitanAttackId: null,
            titanLabBest: { fusion: null, team: null },
            titanCounterBest: null,
            /** Saved titan counters for the open defense: { mine, max }. */
            titanSavedCounters: { mine: [], max: [], bestByAttack: {} },
        };
        const clanDominationEnemyCache = new Map();
        let clanDominationFetchInFlight = new Map();
        let lastObservedCdEnemy = null; // { levelId, enemy, at }
        let trainStatusTimer = null;

        function isBusy() {
            return panelState.attacking || panelState.simming || panelState.training;
        }

        function trainingStopRequested() {
            return typeof training?.isStopRequested === 'function' && training.isStopRequested();
        }

        function cancelActiveWork() {
            panelState.training = false;
            panelState.simming = false;
            panelState.attacking = false;
            stopTrainStatusPolling();
            if (panelState.status === 'training' || panelState.status === 'simming' || panelState.status === 'attacking') {
                panelState.status = panelState.enemy ? 'ready' : panelState.status;
            }
            panelState.message = 'Stopped';
            panelController?.render(true);
        }

        function needsTrainingData() {
            if (panelState.training) return true;
            if (panelState.status === 'bridge_error' || panelState.status === 'loading') return false;
            if (panelState.status === 'attacking' || panelState.status === 'simming') return false;
            const counters = panelState.counters;
            if (!counters) return false;
            if (counters.reason === 'opponent_not_found') return true;
            const atPower = Array.isArray(counters.atPower) ? counters.atPower : [];
            const maxBeat = normalizeCounterList(counters.maxBeat);
            return panelState.status === 'ready' && atPower.length === 0 && maxBeat.length === 0;
        }

        function normalizeCounterList(value) {
            if (Array.isArray(value)) return value.filter(Boolean);
            if (value && typeof value === 'object') return [value];
            return [];
        }

        function selectionKey(match, source) {
            const resolved = source || 'power';
            if (resolved === 'simlab' && (match?.simId || match?.id)) {
                return `simlab:${match.simId || match.id}`;
            }
            const heroes = (match?.myHeroIds || match?.heroes || []).map(Number).join(',');
            const pet = Number(match?.myPet ?? match?.pet) || 0;
            return `${resolved}:${heroes}|${pet}`;
        }

        function sameHeroSet(a, b) {
            const left = (Array.isArray(a) ? a : []).map(Number).filter((id) => id > 0 && id < 6000).sort((x, y) => x - y);
            const right = (Array.isArray(b) ? b : []).map(Number).filter((id) => id > 0 && id < 6000).sort((x, y) => x - y);
            if (left.length !== 5 || right.length !== 5) return false;
            return left.every((id, i) => id === right[i]);
        }

        function petLabel(petId) {
            const id = Number(petId) || 0;
            if (!id) return 'No pet';
            return CONSTANTS.PET_NAMES[id] || heroName(id) || `Pet ${id}`;
        }

        function escapePanelText(value) {
            return String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }

        function findSimOptionForMatch(match, source = null) {
            const options = Array.isArray(panelState.simOptions) ? panelState.simOptions : [];
            if (!options.length || !match) return null;
            if (source === 'simlab' || match.simId) {
                const id = String(match.simId || match.id || '');
                return options.find((opt) => String(opt.simId) === id) || null;
            }
            const heroes = match.myHeroIds || match.heroes || [];
            return options.find((opt) => sameHeroSet(opt.heroes, heroes)) || null;
        }

        function bindSimBestFromHistory(key, match, source = null) {
            const src = source || panelState.selected?.source || '';
            const hist = findSimOptionForMatch(match, src);
            if (hist) {
                panelState.simBest = {
                    key,
                    simId: hist.simId,
                    heroes: hist.heroes,
                    pet: hist.pet,
                    banner: hist.banner,
                    bannerStones: hist.bannerStones,
                    favor: hist.favor,
                    winRate: hist.winRate,
                    wins: hist.wins,
                    losses: hist.losses,
                    heroNames: hist.heroNames,
                    fromHistory: true,
                    goldSimLab: !!hist.goldSimLab,
                };
                return panelState.simBest;
            }
            if (panelState.simBest?.key !== key) {
                panelState.simBest = null;
            }
            return panelState.simBest;
        }

        function selectMatch(match, source) {
            if (!match) return;
            const resolvedSource = source || 'power';
            const key = selectionKey(match, resolvedSource);
            panelState.selected = {
                match,
                source: resolvedSource,
                key,
            };
            bindSimBestFromHistory(key, match, resolvedSource);
            panelController?.render();
        }

        function clearSelection() {
            panelState.selected = null;
            panelState.simBest = null;
            panelState.selectedTitanCombo = null;
            panelState.selectedTitanCounterKey = null;
        }

        function titanCounterKey(entry) {
            return `${entry?.source || 'titan'}:${entry?.id || titanLineupKey(entry?.titans)}`;
        }

        function rememberTitanCounter(entry) {
            const titans = (entry?.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length !== 5) return false;
            panelState.selectedTitanCounterKey = titanCounterKey(entry);
            panelState.selectedTitanCombo = {
                titans,
                label: entry.label || entry.teamLabel || '',
                source: entry.source || '',
            };
            if (entry.source === 'team' && entry.id) panelState.selectedTitanAttackId = entry.id;
            return true;
        }

        function resolveSelectedTitanCombo() {
            const picked = panelState.selectedTitanCombo;
            const titans = (picked?.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length === 5) return { ...picked, titans };
            const team = resolveTitanAttackForPanel();
            const teamTitans = (team?.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (teamTitans.length === 5) {
                return { titans: teamTitans, label: team.label || '', source: team.id || 'team' };
            }
            return null;
        }

        function resolveTitanAttackForPanel() {
            const teams = Array.isArray(panelState.titanAttackTeams) ? panelState.titanAttackTeams : [];
            if (!teams.length) return null;
            const id = panelState.selectedTitanAttackId;
            return teams.find((row) => row.id === id) || teams[0];
        }

        function ensureDefaultTitanAttackSelection() {
            const teams = panelState.titanAttackTeams || [];
            if (!teams.length) {
                panelState.selectedTitanAttackId = null;
                return;
            }
            if (teams.some((row) => row.id === panelState.selectedTitanAttackId)) return;
            const onToe = panelState.mode === 'titanArena' || panelState.enemy?.mode === 'titanArena';
            const prefer = (onToe && teams.find((row) => row.id === 'toe'))
                || teams.find((row) => row.id === 'gw')
                || teams.find((row) => row.id === 'cow')
                || teams[0];
            panelState.selectedTitanAttackId = prefer?.id || null;
        }

        function titanResultKeyForDefense(defenseId) {
            const atk = resolveTitanAttackForPanel();
            return titanDemoResultKey(atk?.id, defenseId);
        }

        function clearSimHistory() {
            panelState.simOptions = [];
            if (panelState.simBest?.fromHistory) {
                panelState.simBest = null;
            }
        }

        function simOptionAsMatch(opt) {
            if (!opt?.heroes?.length) return null;
            return {
                simId: opt.simId,
                myHeroIds: opt.heroes,
                myHeroNames: opt.heroNames,
                myPet: opt.pet,
                myBanner: opt.banner,
                myFavor: opt.favor,
                winRate: opt.winRate,
                wins: opt.wins,
                losses: opt.losses,
                goldSimLab: !!opt.goldSimLab,
                maxUpgrade: !!opt.maxUpgrade,
                powerMode: opt.powerMode || (opt.maxUpgrade ? 'max→max' : 'power→max'),
            };
        }

        let panelController = null;
        let pollTimer = null;

        function getHaxeRoot() {
            const root = window.$haxe;
            return root && typeof root === 'object' ? root : null;
        }

        function findClass(fullName) {
            if (classCache.has(fullName)) return classCache.get(fullName);
            const root = getHaxeRoot();
            if (!root) return null;
            const matches = Object.values(root).filter(
                (value) => typeof value === 'function' && value.j === fullName
            );
            if (matches.length !== 1) return null;
            classCache.set(fullName, matches[0]);
            return matches[0];
        }

        function findSemanticKey(properties, semanticName) {
            if (!properties) return null;
            for (const key in properties) {
                if (properties[key] === semanticName) return key;
            }
            return null;
        }

        function callSemantic(obj, semanticName) {
            if (!obj?.__class__) return undefined;
            const method = findSemanticKey(obj.__class__.prototype?.__properties__, semanticName)
                || findSemanticKey(obj.__class__.__properties__, semanticName);
            if (!method || typeof obj[method] !== 'function') return undefined;
            try {
                return obj[method]();
            } catch {
                return undefined;
            }
        }

        function classNameOf(value) {
            return value?.__class__?.j || null;
        }

        function hasBannerStones(slots) {
            return !!(slots && typeof slots === 'object' && Object.keys(slots).length > 0);
        }

        function countFilledBannerSlots(slots) {
            if (!slots || typeof slots !== 'object') return 0;
            return Object.entries(slots)
                .filter(([, value]) => value != null && value !== '')
                .length;
        }

        /** Gold SimLab = enemy defense had full favors + flag + all slots. */
        function isGoldSimLabDefense({ favor, banner, bannerStones, heroIds } = {}) {
            const heroes = Array.isArray(heroIds)
                ? heroIds.map(Number).filter((id) => id > 0 && id < 6000)
                : [];
            const favorNeed = heroes.length || GOLD_SIMLAB_MIN_FAVORS;
            const favorCount = favor && typeof favor === 'object'
                ? Object.keys(favor).filter((k) => favor[k] != null && favor[k] !== '').length
                : 0;
            const hasFlag = banner != null && banner !== '' && Number(banner) > 0;
            const slotCount = countFilledBannerSlots(bannerStones);
            return hasFlag && slotCount >= GOLD_SIMLAB_MIN_SLOTS && favorCount >= favorNeed;
        }

        function isGoldSimLabBadge(round = {}) {
            const winRate = round.winRate != null ? Number(round.winRate) : null;
            return !!round.goldSimLab
                && winRate != null
                && Number.isFinite(winRate)
                && winRate >= GOLD_SIMLAB_WIN_RATE;
        }

        function isGoldSimMax(round = {}) {
            return isGoldSimLabBadge(round)
                && (round.maxUpgrade === true || round.powerMode === 'max→max');
        }

        function goldSimBadgeHtml(round = {}) {
            if (isGoldSimMax(round)) {
                return `<span class="sim-badge gold simmax" title="Gold SimMax · max→max · full defense favor/flag/slots · ≥${GOLD_SIMLAB_WIN_RATE}%">Gold SimMax</span>`;
            }
            if (isGoldSimLabBadge(round)) {
                return `<span class="sim-badge gold" title="Gold SimLab · full defense favor/flag/slots · ≥${GOLD_SIMLAB_WIN_RATE}%">Gold</span>`;
            }
            return null;
        }

        function getIntMapBacking(map) {
            if (!map || classNameOf(map) !== INT_MAP_CLASS) return null;
            if (map.D && typeof map.D === 'object' && !Array.isArray(map.D) && !map.D.__class__) {
                return map.D;
            }
            const candidates = Object.values(map).filter((value) => {
                if (!value || typeof value !== 'object' || Array.isArray(value) || value.__class__) return false;
                const proto = Object.getPrototypeOf(value);
                return proto === Object.prototype || proto === null;
            });
            if (candidates.length === 1) return candidates[0];
            const likely = candidates.filter((value) => {
                const values = Object.values(value);
                return values.length === 0
                    || values.every((item) => (
                        classNameOf(item) === BANNER_STONE_DESC_CLASS
                        || classNameOf(item) === PLAYER_BANNER_ENTRY_CLASS
                        || typeof item === 'number'
                    ));
            });
            return likely[0] || candidates[0] || null;
        }

        function stoneIdFromValue(value) {
            if (value == null) return null;
            if (typeof value === 'number' || typeof value === 'string') {
                const id = Number(value);
                return Number.isFinite(id) && id > 0 ? id : null;
            }
            if (typeof value === 'object') {
                const semanticId = Number(callSemantic(value, 'get_id'));
                if (Number.isFinite(semanticId) && semanticId > 0) return semanticId;
                const rawId = Number(value._id ?? value.id);
                if (Number.isFinite(rawId) && rawId > 0) return rawId;
            }
            return null;
        }

        function normalizeBannerStones(slots) {
            if (!slots) return {};
            if (classNameOf(slots) === INT_MAP_CLASS) {
                return normalizeBannerStones(getIntMapBacking(slots) || {});
            }
            if (Array.isArray(slots)) {
                const out = {};
                slots.forEach((value, index) => {
                    const id = stoneIdFromValue(value);
                    if (id != null) out[String(index)] = id;
                });
                return out;
            }
            if (typeof slots === 'object') {
                const out = {};
                for (const [key, value] of Object.entries(slots)) {
                    const id = stoneIdFromValue(value);
                    if (id != null) out[String(key)] = id;
                }
                return out;
            }
            return {};
        }

        function slotsFromPlayerBannerEntry(entry) {
            if (!entry || classNameOf(entry) !== PLAYER_BANNER_ENTRY_CLASS) return {};
            const map = Object.values(entry).find((value) => classNameOf(value) === INT_MAP_CLASS);
            return normalizeBannerStones(map);
        }

        function findPlayerInstance() {
            const manager = getPopupManager();
            if (!manager) return null;
            const roots = uniqueRefs(
                Object.values(manager)
                    .filter(Array.isArray)
                    .flat()
                    .filter((value) => value?.__class__)
            );
            const seen = new Set();
            let player = null;
            const walk = (value, depth) => {
                if (!value || typeof value !== 'object' || depth > 6 || seen.has(value) || player) return;
                seen.add(value);
                if (classNameOf(value) === PLAYER_CLASS) {
                    player = value;
                    return;
                }
                try {
                    Object.values(value).forEach((child) => walk(child, depth + 1));
                } catch {
                    // ignore
                }
            };
            roots.forEach((root) => walk(root, 0));
            return player;
        }

        function findPlayerBannerData(player = findPlayerInstance()) {
            if (!player) return null;
            return Object.values(player).find((value) => classNameOf(value) === PLAYER_BANNER_DATA_CLASS) || null;
        }

        function resolveAttackBannerStonesFromClient(bannerId) {
            const targetId = Number(bannerId);
            if (!Number.isFinite(targetId) || targetId <= 0) return {};
            const data = findPlayerBannerData();
            if (!data) return {};
            const map = Object.values(data).find((value) => classNameOf(value) === INT_MAP_CLASS);
            const backing = getIntMapBacking(map);
            if (!backing) return {};
            const entry = backing[String(targetId)] || backing[targetId];
            return slotsFromPlayerBannerEntry(entry);
        }

        function extractBannerStonesFromBattleTeam(team) {
            if (!team) return {};
            try {
                const stones = callSemantic(team, 'get_bannerStones');
                const normalized = normalizeBannerStones(stones);
                if (hasBannerStones(normalized)) return normalized;
            } catch {
                // continue
            }
            try {
                const bannerVo = callSemantic(team, 'get_bannerVO');
                if (bannerVo && typeof bannerVo === 'object') {
                    const entry = classNameOf(bannerVo) === PLAYER_BANNER_ENTRY_CLASS
                        ? bannerVo
                        : Object.values(bannerVo).find((value) => classNameOf(value) === PLAYER_BANNER_ENTRY_CLASS);
                    const fromEntry = slotsFromPlayerBannerEntry(entry);
                    if (hasBannerStones(fromEntry)) return fromEntry;
                }
            } catch {
                // continue
            }
            return {};
        }

        function getPopupManager() {
            const Manager = findClass(POPUP_MANAGER_CLASS);
            if (!Manager) return popupManagerCache;
            const getInstance = findSemanticKey(Manager.__properties__, 'get_instance');
            let manager = null;
            try {
                manager = getInstance ? Manager[getInstance]?.() : null;
            } catch {
                manager = null;
            }
            if (manager) {
                popupManagerCache = manager;
                popupManagerCacheAt = Date.now();
                return manager;
            }
            if (popupManagerCache && Date.now() - popupManagerCacheAt <= 2000) {
                return popupManagerCache;
            }
            return null;
        }

        function uniqueRefs(items) {
            return [...new Set(items.filter(Boolean))];
        }

        function getOpenPopupsByClass(fullName) {
            const manager = getPopupManager();
            if (!manager) return [];
            return uniqueRefs(
                safeObjectValues(manager)
                    .filter(Array.isArray)
                    .flat()
                    .filter((value) => value && typeof value === 'object' && value.__class__?.j === fullName)
            );
        }

        function getMediatorFromPopup(popup, preferredClass = MEDIATOR_CLASS, classPattern = /ArenaAttackTeamGatherPopupMediator/i) {
            if (preferredClass) {
                const exact = uniqueRefs(
                    Object.values(popup ?? {}).filter((value) => value?.__class__?.j === preferredClass)
                );
                if (exact[0]) return exact[0];
            }

            const matches = uniqueRefs(
                Object.values(popup ?? {}).filter((value) => {
                    const className = value?.__class__?.j || '';
                    return classPattern.test(className);
                })
            );
            return matches[0] || null;
        }

        function getClanDominationMediatorFromPopup(popup) {
            return getMediatorFromPopup(
                popup,
                CD_ATTACK_MEDIATOR_CLASS,
                /ClanDominationSelectAttackTargetPopupMediator/i
            );
        }

        function isClanDominationMapOpen() {
            return getOpenPopupsByClass(CD_MAP_POPUP_CLASS).length > 0
                || getOpenPopupsByClass(CD_CASTLE_POPUP_CLASS).length > 0
                || getOpenPopupsByClass(CD_ATTACK_POPUP_CLASS).length > 0;
        }

        function rememberClanDominationEnemy(levelId, enemy, raw = null, opts = {}) {
            if (!enemy || levelId == null) return;
            const key = String(levelId);
            clanDominationEnemyCache.set(key, { at: Date.now(), enemy, raw });
            // Bulk AOC scans must not become the "selected" attack target.
            if (!opts?.skipObserved) {
                lastObservedCdEnemy = { levelId: Number(levelId), enemy, at: Date.now() };
            }
        }

        function isBulkClanDominationScanIdent(ident) {
            if (ident == null) return false;
            const id = String(ident);
            return id === 'aocEnemyTownScan'
                || id.startsWith('aocEnemyTown')
                || id.startsWith('aoc_');
        }

        function getObservedClanDominationEnemy() {
            if (!lastObservedCdEnemy) return null;
            if (Date.now() - lastObservedCdEnemy.at > CD_OBSERVE_TTL_MS) {
                lastObservedCdEnemy = null;
                return null;
            }
            return lastObservedCdEnemy;
        }

        function decodeRpcBody(body) {
            if (typeof body === 'string') return body;
            try {
                if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
                if (ArrayBuffer.isView(body)) {
                    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
                }
            } catch {
                // ignore
            }
            return '';
        }

        function parseRpcCalls(body) {
            const text = decodeRpcBody(body);
            if (!text) return [];
            try {
                const envelope = JSON.parse(text);
                const calls = Array.isArray(envelope?.calls) ? envelope.calls : [];
                return calls.map((call, index) => ({
                    name: String(call?.name || ''),
                    args: call?.args && typeof call.args === 'object' ? call.args : {},
                    ident: String(call?.ident ?? index),
                })).filter((call) => call.name.length > 0);
            } catch {
                return [];
            }
        }

        function readXhrJson(request) {
            try {
                if (request.responseType === 'json') return request.response;
                if (request.responseType === '' || request.responseType === 'text') {
                    return JSON.parse(request.responseText);
                }
            } catch {
                // ignore
            }
            return request.response;
        }

        function ingestClanDominationEnemyTeams(levelId, responsePayload, ident = null) {
            const numericLevelId = Number(levelId);
            if (!Number.isFinite(numericLevelId) || numericLevelId <= 0) return null;
            let list = null;
            if (responsePayload && typeof responsePayload === 'object' && Array.isArray(responsePayload.results)) {
                const row = (ident != null
                    ? responsePayload.results.find((r) => r?.ident === ident)
                    : null)
                    || responsePayload.results[0]
                    || null;
                list = row?.result?.response ?? row?.result ?? null;
            } else {
                list = responsePayload;
            }
            const entries = Array.isArray(list) ? list : (list ? [list] : []);
            const entry = entries[0] || null;
            const enemy = parseClanDominationEnemyEntry(entry, numericLevelId);
            if (!enemy) {
                console.warn(`[${EXTENSION_NAME}] observed getEnemyTeams but could not parse team`, {
                    levelId: numericLevelId,
                    entryKeys: entry && typeof entry === 'object' ? Object.keys(entry) : null,
                });
                return null;
            }
            const bulkScan = !!window.__ahSuppressCounterSuggestCdIngest
                || isBulkClanDominationScanIdent(ident);
            rememberClanDominationEnemy(numericLevelId, enemy, entry, { skipObserved: bulkScan });
            console.log(`[${EXTENSION_NAME}] observed Clan Domination enemy`, {
                levelId: numericLevelId,
                userId: enemy.userId,
                power: enemy.power,
                comboKey: enemy.comboKey,
                bulkScan,
            });

            // Always cache. Only open/update the panel for a real attack-target popup.
            // Ignore bulk fetches (AOC Visible Enemy Towns refresh / background scan).
            if (bulkScan) {
                return enemy;
            }
            if (isBusy() || !isClanDominationMapOpen()) {
                return enemy;
            }
            // Require the attack-target popup — map-open alone must not open Counters.
            if (getOpenPopupsByClass(CD_ATTACK_POPUP_CLASS).length === 0) {
                return enemy;
            }
            const selected = readClanDominationTarget();
            const selectedLevel = selected?.levelId != null ? Number(selected.levelId) : null;
            if (selectedLevel != null && selectedLevel === numericLevelId) {
                showEnemyPanel(enemy, 'clanDomination');
            }
            return enemy;
        }

        function installClanDominationEnemyObserver() {
            if (window.__ahCounterSuggestCdObserver === EXTENSION_VERSION) return;

            // Catch game-initiated RPCs (map player click), not only extension Send().
            const originalXhrSend = XMLHttpRequest.prototype.send;
            function ahCounterSuggestCdXhrSend(body) {
                let tracked = [];
                try {
                    tracked = parseRpcCalls(body).filter((call) => call.name === 'clanDomination_getEnemyTeams');
                } catch {
                    tracked = [];
                }
                if (tracked.length) {
                    this.addEventListener('loadend', () => {
                        try {
                            if (this.status !== 200) return;
                            const response = readXhrJson(this);
                            tracked.forEach((call) => {
                                ingestClanDominationEnemyTeams(call.args?.levelId, response, call.ident);
                            });
                        } catch (error) {
                            console.warn(`[${EXTENSION_NAME}] CD XHR observer failed:`, error);
                        }
                    }, { once: true });
                }
                return originalXhrSend.apply(this, arguments);
            }
            XMLHttpRequest.prototype.send = ahCounterSuggestCdXhrSend;

            const currentSend = typeof window.Send === 'function' ? window.Send : Send;
            const wrappedSend = typeof currentSend === 'function'
                ? async function ahCounterSuggestCdSend(payload) {
                    const result = await currentSend.apply(this, arguments);
                    try {
                        const calls = Array.isArray(payload?.calls) ? payload.calls : [];
                        calls.forEach((call) => {
                            if (!call || call.name !== 'clanDomination_getEnemyTeams') return;
                            ingestClanDominationEnemyTeams(call.args?.levelId, result, call.ident);
                        });
                    } catch (error) {
                        console.warn(`[${EXTENSION_NAME}] CD Send observer failed:`, error);
                    }
                    return result;
                }
                : null;
            if (wrappedSend) {
                window.Send = wrappedSend;
            }

            window.__ahCounterSuggestCdObserver = EXTENSION_VERSION;
            window.__ahCounterSuggestCdRestore = () => {
                if (XMLHttpRequest.prototype.send === ahCounterSuggestCdXhrSend
                    || XMLHttpRequest.prototype.send?.name === 'ahCounterSuggestCdXhrSend') {
                    XMLHttpRequest.prototype.send = originalXhrSend;
                }
                if (wrappedSend && window.Send === wrappedSend) {
                    window.Send = currentSend;
                }
                delete window.__ahCounterSuggestCdObserver;
                delete window.__ahCounterSuggestCdRestore;
            };
            console.log(`[${EXTENSION_NAME}] Clan Domination getEnemyTeams observer installed`);
        }

        function callUnitId(unit) {
            if (unit == null) return null;
            if (typeof unit === 'number' || typeof unit === 'string') {
                const id = Number(unit);
                return Number.isFinite(id) && id > 0 ? id : null;
            }
            try {
                if (typeof unit.G === 'function') {
                    const id = Number(unit.G());
                    if (Number.isFinite(id) && id > 0) return id;
                }
            } catch {
                // continue
            }
            try {
                const desc = typeof unit.Ge === 'function' ? unit.Ge() : null;
                if (desc && typeof desc.G === 'function') {
                    const id = Number(desc.G());
                    if (Number.isFinite(id) && id > 0) return id;
                }
            } catch {
                // continue
            }
            const id = Number(unit.id ?? unit.heroId);
            return Number.isFinite(id) && id > 0 ? id : null;
        }

        function extractPetId(pet) {
            if (pet == null) return 0;
            if (typeof pet === 'number' || typeof pet === 'string') {
                const id = Number(pet);
                return id >= 6000 && id < 7000 ? id : 0;
            }
            try {
                if (typeof pet.G === 'function') {
                    const id = Number(pet.G());
                    if (id >= 6000 && id < 7000) return id;
                }
            } catch {
                // continue
            }
            try {
                const desc = typeof pet.Jb === 'function' ? pet.Jb()
                    : (typeof pet.Ge === 'function' ? pet.Ge() : null);
                if (desc && typeof desc.G === 'function') {
                    const id = Number(desc.G());
                    if (id >= 6000 && id < 7000) return id;
                }
                if (desc && desc.id != null) {
                    const id = Number(desc.id);
                    if (id >= 6000 && id < 7000) return id;
                }
            } catch {
                // continue
            }
            const id = Number(pet.id ?? pet.petId ?? pet.pet);
            return id >= 6000 && id < 7000 ? id : 0;
        }

        function extractBannerId(team) {
            if (!team) return 0;
            try {
                const banner = typeof team.Wy === 'function' ? team.Wy()
                    : callSemantic(team, 'get_banner');
                if (banner != null && (typeof banner === 'number' || typeof banner === 'string')) {
                    return Number(banner) || 0;
                }
                if (banner && typeof banner === 'object') {
                    const id = Number(banner.id ?? banner.bannerId);
                    if (Number.isFinite(id) && id > 0) return id;
                }
            } catch {
                // continue
            }
            const raw = Number(team.pE);
            return Number.isFinite(raw) && raw > 0 ? raw : 0;
        }

        function isTitanUnitId(id) {
            const n = Number(id);
            return Number.isFinite(n) && n >= TITAN_ID_MIN && n < TITAN_ID_MAX + 1000;
        }

        function unitsArrayFromBattleTeam(team) {
            if (!team) return [];
            try {
                const viaTitans = callSemantic(team, 'get_titans');
                if (Array.isArray(viaTitans) && viaTitans.length) return viaTitans;
            } catch {
                // continue
            }
            try {
                const viaHeroes = callSemantic(team, 'get_heroes');
                if (Array.isArray(viaHeroes) && viaHeroes.length) return viaHeroes;
            } catch {
                // continue
            }
            try {
                if (typeof team.O2b === 'function') {
                    const ids = team.O2b() || [];
                    if (Array.isArray(ids) && ids.length) return ids;
                }
            } catch {
                // continue
            }
            try {
                const units = typeof team.Wi === 'function' ? team.Wi()
                    : (callSemantic(team, 'get_units') || team.nC);
                if (Array.isArray(units) && units.length) return units;
            } catch {
                // continue
            }
            try {
                for (const value of Object.values(team)) {
                    if (!Array.isArray(value) || value.length < 4) continue;
                    const heroish = value.filter((entry) => {
                        const id = callUnitId(entry);
                        return id > 0 && id < 6000;
                    });
                    if (heroish.length >= 4) return value;
                    const titanish = value.filter((entry) => isTitanUnitId(callUnitId(entry)));
                    if (titanish.length >= 4) return value;
                }
            } catch {
                // continue
            }
            return [];
        }

        function extractHeroesFromBattleTeam(team) {
            const units = unitsArrayFromBattleTeam(team);
            if (!units.length) return [];
            if (typeof units[0] === 'number' || typeof units[0] === 'string') {
                return units.map(Number).filter((id) => id > 0 && id < 6000);
            }
            return units.map(callUnitId).filter((id) => id > 0 && id < 6000);
        }

        function extractTitansFromBattleTeam(team) {
            const units = unitsArrayFromBattleTeam(team);
            if (!units.length) return [];
            if (typeof units[0] === 'number' || typeof units[0] === 'string') {
                return units.map(Number).filter(isTitanUnitId);
            }
            return units.map(callUnitId).filter(isTitanUnitId);
        }

        function titanIdFromEntry(entry) {
            if (entry == null) return 0;
            const direct = Number(entry.id ?? entry._id ?? entry.titanId);
            if (isTitanUnitId(direct)) return direct;
            try {
                const titan = callSemantic(entry, 'get_titan')
                    || callSemantic(entry, 'get_titanEntry')
                    || null;
                const nested = Number(
                    titan?._id ?? titan?.id
                    ?? callSemantic(titan, 'get_id')
                    ?? callSemantic(callSemantic(titan, 'get_titan'), 'get_id')
                );
                if (isTitanUnitId(nested)) return nested;
                const desc = callSemantic(titan, 'get_titan');
                const fromDesc = Number(desc?._id ?? desc?.id);
                if (isTitanUnitId(fromDesc)) return fromDesc;
            } catch {
                // continue
            }
            return 0;
        }

        /**
         * ToE gather stores PlayerTitanArenaEnemy, not a hero BattleTeam.
         * Slot order lives on TitanEntryValueObject arrays; rawData.titans is an id map.
         */
        function extractTitansFromTitanArenaEnemy(enemy) {
            if (!enemy || typeof enemy !== 'object') return [];
            try {
                for (const value of Object.values(enemy)) {
                    if (!Array.isArray(value) || value.length < 5) continue;
                    const ids = value.map(titanIdFromEntry).filter(isTitanUnitId);
                    if (ids.length >= 5) return ids.slice(0, 5);
                }
            } catch {
                // continue
            }
            try {
                const raw = callSemantic(enemy, 'get_rawData') || enemy.rawData || null;
                const map = raw?.titans;
                if (map && typeof map === 'object') {
                    const ids = Object.values(map)
                        .map((unit) => Number(unit?.id ?? unit))
                        .filter(isTitanUnitId);
                    if (ids.length >= 5) return ids.slice(0, 5);
                }
            } catch {
                // continue
            }
            return [];
        }

        function pickDefenceTeamFromEnemy(enemy) {
            if (!enemy || typeof enemy !== 'object') return null;
            const teamCandidates = [];
            const pushTeam = (candidate) => {
                if (candidate && typeof candidate === 'object') teamCandidates.push(candidate);
            };
            for (const semantic of [
                'get_teams',
                'get_defenceTeams',
                'get_defenseTeams',
                'get_team',
                'get_defenceTeam',
                'get_defenseTeam',
                'get_enemyTeam',
            ]) {
                try {
                    const value = callSemantic(enemy, semantic);
                    if (Array.isArray(value)) value.forEach(pushTeam);
                    else pushTeam(value);
                } catch {
                    // continue
                }
            }
            if (Array.isArray(enemy.ex)) enemy.ex.forEach(pushTeam);
            try {
                for (const value of Object.values(enemy)) {
                    if (classNameOf(value) === BATTLE_TEAM_CLASS) pushTeam(value);
                    if (Array.isArray(value)) {
                        value.filter((entry) => classNameOf(entry) === BATTLE_TEAM_CLASS).forEach(pushTeam);
                    }
                }
            } catch {
                // continue
            }
            for (const team of teamCandidates) {
                if (extractHeroesFromBattleTeam(team).length === 5) return team;
                if (extractTitansFromBattleTeam(team).length === 5) return team;
            }
            return null;
        }

        function resolveGatherEnemyObject(mediator) {
            if (!mediator) return null;
            let enemy = null;
            try {
                enemy = callSemantic(mediator, 'get_enemy');
            } catch {
                enemy = null;
            }
            if (!enemy) enemy = mediator.fj || null;
            if (!enemy) {
                for (const semantic of ['get_defender', 'get_opponent', 'get_target', 'get_enemyTeam']) {
                    try {
                        const value = callSemantic(mediator, semantic);
                        if (value && typeof value === 'object') {
                            enemy = value;
                            break;
                        }
                    } catch {
                        // continue
                    }
                }
            }
            if (!enemy) {
                forEachObjectValue(mediator, (value) => {
                    if (enemy || !value || typeof value !== 'object' || Array.isArray(value)) return;
                    if (pickDefenceTeamFromEnemy(value)) enemy = value;
                });
            }
            return enemy;
        }

        function normalizeFavorMap(raw) {
            const favor = {};
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return favor;
            for (const [key, value] of Object.entries(raw)) {
                const heroId = Number(key);
                const petId = Number(
                    value && typeof value === 'object'
                        ? (value.favorPetId ?? value.petId ?? value.id ?? value.pet)
                        : value
                );
                if (heroId > 0 && heroId < 6000 && petId >= 6000 && petId < 7000) {
                    favor[String(heroId)] = petId;
                }
            }
            return favor;
        }

        function extractFavorPetFromUnit(unit) {
            if (unit == null) return 0;
            if (typeof unit === 'number' || typeof unit === 'string') return 0;
            const direct = Number(
                unit.favorPetId ?? unit.favor_pet_id ?? unit.patronPetId ?? unit.favorPet
            );
            if (Number.isFinite(direct) && direct >= 6000 && direct < 7000) return direct;
            try {
                const via = callSemantic(unit, 'get_favorPetId')
                    ?? callSemantic(unit, 'get_favorPet')
                    ?? callSemantic(unit, 'get_patronPetId')
                    ?? callSemantic(unit, 'get_patron')
                    ?? callSemantic(unit, 'get_favor');
                const fromSemantic = extractPetId(via);
                if (fromSemantic) return fromSemantic;
            } catch {
                // continue
            }
            // HeroWars unit wrappers often stash stats on Ge()/get_hero descriptions.
            try {
                const desc = typeof unit.Ge === 'function'
                    ? unit.Ge()
                    : (callSemantic(unit, 'get_hero')
                        || callSemantic(unit, 'get_unit')
                        || callSemantic(unit, 'get_data')
                        || null);
                if (desc && typeof desc === 'object') {
                    const nested = Number(
                        desc.favorPetId ?? desc.favor_pet_id ?? desc.patronPetId ?? desc.favorPet
                    );
                    if (Number.isFinite(nested) && nested >= 6000 && nested < 7000) return nested;
                    const viaDesc = callSemantic(desc, 'get_favorPetId')
                        || callSemantic(desc, 'get_favorPet')
                        || callSemantic(desc, 'get_patronPetId');
                    const fromDesc = extractPetId(viaDesc);
                    if (fromDesc) return fromDesc;
                }
            } catch {
                // continue
            }
            // Last resort: any own property whose name looks like favor/patron.
            try {
                for (const key of Object.keys(unit)) {
                    if (!/favor|patron/i.test(key)) continue;
                    const petId = extractPetId(unit[key]);
                    if (petId) return petId;
                }
            } catch {
                // continue
            }
            return 0;
        }

        function extractFavorFromUnitList(units) {
            const favor = {};
            const list = Array.isArray(units)
                ? units
                : (units && typeof units === 'object' ? Object.values(units) : []);
            for (const unit of list) {
                if (unit == null) continue;
                if (typeof unit === 'number' || typeof unit === 'string') continue;
                const heroId = Number(unit.id ?? unit.heroId ?? callUnitId(unit));
                if (!Number.isFinite(heroId) || heroId <= 0 || heroId >= 6000) continue;
                const petId = extractFavorPetFromUnit(unit);
                if (petId) favor[String(heroId)] = petId;
            }
            return favor;
        }

        /**
         * Arena gather client objects rarely expose a plain `favor` field.
         * Walk the enemy/team graph for heroId→petId maps and unit.favorPetId records.
         */
        function deepCollectFavorMap(root, heroIds = [], maxDepth = 8) {
            const favor = {};
            const heroSet = new Set((heroIds || []).map(Number).filter((id) => id > 0 && id < 6000));
            if (!root || typeof root !== 'object' || !heroSet.size) return favor;
            const seen = new Set();
            const walk = (value, depth) => {
                if (!value || typeof value !== 'object' || depth > maxDepth) return;
                if (seen.has(value) || seen.size > 2500) return;
                seen.add(value);

                // Plain unit-like record.
                try {
                    const unitId = Number(value.id ?? value.heroId ?? callUnitId(value));
                    if (heroSet.has(unitId)) {
                        const petId = extractFavorPetFromUnit(value);
                        if (petId) favor[String(unitId)] = petId;
                    }
                } catch {
                    // continue
                }

                // Favor map shape: { "12": 6004, ... } or IntMap backing.
                let mapCandidate = value;
                if (classNameOf(value) === INT_MAP_CLASS) {
                    mapCandidate = getIntMapBacking(value) || value;
                }
                if (mapCandidate && typeof mapCandidate === 'object' && !Array.isArray(mapCandidate)) {
                    let hits = 0;
                    const candidate = {};
                    try {
                        for (const [key, raw] of Object.entries(mapCandidate)) {
                            const heroId = Number(key);
                            if (!heroSet.has(heroId)) continue;
                            const petId = Number(
                                raw && typeof raw === 'object'
                                    ? (raw.favorPetId ?? raw.petId ?? raw.id ?? raw.pet)
                                    : raw
                            );
                            if (Number.isFinite(petId) && petId >= 6000 && petId < 7000) {
                                candidate[String(heroId)] = petId;
                                hits += 1;
                            }
                        }
                    } catch {
                        hits = 0;
                    }
                    if (hits > 0) Object.assign(favor, candidate);
                }

                try {
                    for (const child of Object.values(value)) {
                        if (child && typeof child === 'object') walk(child, depth + 1);
                    }
                } catch {
                    // ignore non-enumerable graphs
                }
            };
            walk(root, 0);
            return favor;
        }

        function extractFavorFromBattleTeam(team, heroIds = []) {
            const favor = {};
            if (!team) return favor;
            try {
                const map = callSemantic(team, 'get_favor')
                    || callSemantic(team, 'get_favors')
                    || callSemantic(team, 'get_heroFavor')
                    || callSemantic(team, 'get_patronage')
                    || team.favor
                    || team.favors;
                Object.assign(favor, normalizeFavorMap(map));
            } catch {
                // continue
            }
            try {
                const units = typeof team.Wi === 'function' ? team.Wi()
                    : (callSemantic(team, 'get_units') || team.nC || []);
                Object.assign(favor, extractFavorFromUnitList(units));
            } catch {
                // continue
            }
            if (Object.keys(favor).length < Math.min(2, (heroIds || []).length || 2)) {
                Object.assign(favor, deepCollectFavorMap(team, heroIds.length ? heroIds : Object.keys(favor).map(Number)));
            }
            return favor;
        }

        function heroSetKey(heroIds = []) {
            return (Array.isArray(heroIds) ? heroIds : [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000)
                .slice()
                .sort((a, b) => a - b)
                .join(',');
        }

        function parseArenaFindEnemyEntry(entry) {
            if (!entry || typeof entry !== 'object') return null;
            const heroes = [];
            let pet = 0;
            for (const item of entry.heroes || []) {
                const id = Number(item?.id ?? item);
                if (!Number.isFinite(id)) continue;
                if (id >= 6000 && id < 7000) pet = id;
                else if (id > 0 && id < 6000) heroes.push(id);
            }
            const userId = entry.userId ?? entry.user?.id ?? entry.id;
            if (userId == null || heroes.length !== 5) return null;
            return {
                userId,
                heroes,
                pet: pet || 0,
                name: entry.user?.name || entry.name || null,
                place: entry.place ?? null,
                power: entry.power ?? null,
                entry,
            };
        }

        /**
         * Soft pre-attack check. When gather is already open, do NOT call arenaFindEnemies —
         * that rotates the 3-foe list and often drops the gather target (false "not on list").
         * Trust the open gather userId; optionally soft-check range only.
         */
        async function refreshArenaAttackTarget(enemy, { gatherOpen = false } = {}) {
            const empty = {
                userId: enemy?.userId != null ? Number(enemy.userId) : null,
                onList: false,
                inRange: null,
                matchedBy: null,
                listCount: 0,
            };
            if (!enemy?.userId && !enemy?.heroes?.length) return empty;

            const gatherUserId = Number(enemy.userId);
            if (gatherOpen && Number.isFinite(gatherUserId) && gatherUserId > 0) {
                let inRange = null;
                try {
                    const checkResponse = await Send({
                        calls: [{
                            name: 'arenaCheckTargetRange',
                            args: { ids: [String(gatherUserId)] },
                            context: { actionTs: Date.now() },
                            ident: 'arenaCheckTargetRange',
                        }],
                    });
                    const check = checkResponse.results?.find((r) => r.ident === 'arenaCheckTargetRange')
                        ?.result?.response
                        || checkResponse.results?.[0]?.result?.response
                        || {};
                    if (Object.prototype.hasOwnProperty.call(check, String(gatherUserId))) {
                        inRange = !!check[String(gatherUserId)];
                    }
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] arenaCheckTargetRange (gather) failed:`, error);
                }
                return {
                    userId: gatherUserId,
                    onList: true,
                    inRange,
                    matchedBy: 'gather',
                    listCount: 0,
                };
            }

            const response = await Send({
                calls: [{
                    name: 'arenaFindEnemies',
                    args: {},
                    context: { actionTs: Date.now() },
                    ident: 'arenaFindEnemies',
                }],
            });
            const list = response.results?.find((r) => r.ident === 'arenaFindEnemies')?.result?.response
                || response.results?.[0]?.result?.response
                || [];
            const rows = (Array.isArray(list) ? list : [])
                .map(parseArenaFindEnemyEntry)
                .filter(Boolean);

            const wantId = enemy.userId != null ? String(enemy.userId) : '';
            const wantHeroes = heroSetKey(enemy.heroes);
            const wantPet = Number(enemy.pet) || 0;

            const byId = wantId
                ? rows.find((row) => String(row.userId) === wantId)
                : null;
            const byLineup = wantHeroes
                ? rows.find((row) => (
                    heroSetKey(row.heroes) === wantHeroes
                    && (!wantPet || !row.pet || row.pet === wantPet)
                ))
                : null;
            const matched = byId || byLineup || null;
            if (!matched) {
                return { ...empty, listCount: rows.length };
            }

            let inRange = null;
            try {
                const checkResponse = await Send({
                    calls: [{
                        name: 'arenaCheckTargetRange',
                        args: { ids: [String(matched.userId)] },
                        context: { actionTs: Date.now() },
                        ident: 'arenaCheckTargetRange',
                    }],
                });
                const check = checkResponse.results?.find((r) => r.ident === 'arenaCheckTargetRange')
                    ?.result?.response
                    || checkResponse.results?.[0]?.result?.response
                    || {};
                if (Object.prototype.hasOwnProperty.call(check, String(matched.userId))) {
                    inRange = !!check[String(matched.userId)];
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] arenaCheckTargetRange failed:`, error);
            }

            return {
                userId: Number(matched.userId),
                onList: true,
                inRange,
                matchedBy: byId ? 'userId' : 'lineup',
                listCount: rows.length,
                name: matched.name,
                place: matched.place,
                power: matched.power,
            };
        }

        /** Arena list entries often omit top-level favor — build it from hero favorPetId. */
        function extractFavorFromEnemyEntry(entry) {
            if (!entry || typeof entry !== 'object') return {};
            const fromMap = normalizeFavorMap(
                entry.favor
                || entry.favors
                || entry.defenceFavor
                || entry.defenseFavor
                || entry.team?.favor
                || entry.defence?.favor
                || entry.defense?.favor
            );
            if (Object.keys(fromMap).length) return fromMap;
            const units = entry.heroes
                || entry.heroIds
                || entry.team?.units
                || entry.team?.heroes
                || entry.defenceTeam?.units
                || entry.defence?.units
                || entry.defense?.units
                || entry.units;
            const fromUnits = extractFavorFromUnitList(units);
            if (Object.keys(fromUnits).length) return fromUnits;
            const heroIds = (Array.isArray(units) ? units : Object.values(units || {}))
                .map((unit) => Number(unit?.id ?? unit?.heroId ?? unit))
                .filter((id) => id > 0 && id < 6000);
            return deepCollectFavorMap(entry, heroIds);
        }

        function readEnemyIdentity(enemy) {
            let userId = Number(
                callSemantic(enemy, 'get_id')
                ?? enemy._id
                ?? enemy.userId
                ?? enemy.id
            );
            let raw = null;
            try {
                raw = callSemantic(enemy, 'get_rawData') || null;
            } catch {
                raw = null;
            }
            if (!Number.isFinite(userId) || userId === 0) {
                const rawId = Number(raw?.userId);
                if (Number.isFinite(rawId) && rawId !== 0) userId = rawId;
            }
            if (!Number.isFinite(userId) || userId === 0) {
                const named = callSemantic(enemy, 'get_name') || callSemantic(enemy, 'get_nickname');
                if (typeof named === 'string') {
                    const fromName = Number(String(named).split(/\s+/)[0]);
                    if (Number.isFinite(fromName) && fromName > 0) userId = fromName;
                }
            }
            let isBot = raw?.isBot === true;
            try {
                if (callSemantic(enemy, 'get_isBot') === true) isBot = true;
            } catch {
                // continue
            }
            return { userId, raw, isBot };
        }

        /** Skip localization keys such as LIB_TITAN_ARENA_GRAND_GUARDIAN_SLOT_9_LIGHT. */
        function readableEnemyName(enemy, raw) {
            const candidates = [];
            try {
                const nick = callSemantic(enemy, 'get_nickname');
                if (typeof nick === 'string') candidates.push(nick);
            } catch {
                // continue
            }
            try {
                const named = callSemantic(enemy, 'get_name');
                if (typeof named === 'string') candidates.push(named);
            } catch {
                // continue
            }
            const userData = raw?.userData;
            if (userData) candidates.push(userData.nickname, userData.nick, userData.name);
            if (typeof enemy?.name === 'string') candidates.push(enemy.name);
            for (const value of candidates) {
                if (typeof value !== 'string') continue;
                const trimmed = value.trim();
                if (!trimmed || trimmed.startsWith('LIB_')) continue;
                return trimmed;
            }
            return null;
        }

        function extractFromPlayerArenaEnemy(enemy) {
            if (!enemy || typeof enemy !== 'object') return null;

            // Computer ToE guardians use a negative userId (isBot). Real players stay positive.
            const { userId, raw, isBot } = readEnemyIdentity(enemy);
            const titanLineup = extractTitansFromTitanArenaEnemy(enemy);
            if (titanLineup.length === 5 && Number.isFinite(userId) && userId !== 0) {
                return {
                    mode: 'titanArena',
                    unitKind: 'titan',
                    userId,
                    isBot,
                    name: readableEnemyName(enemy, raw),
                    titans: titanLineup,
                    heroes: [],
                    pet: 0,
                    banner: 0,
                    bannerStones: {},
                    favor: {},
                    comboKey: buildTitanComboKey(titanLineup),
                };
            }

            if (!Number.isFinite(userId) || userId <= 0) return null;

            const team = pickDefenceTeamFromEnemy(enemy);
            const titans = extractTitansFromBattleTeam(team);
            if (titans.length === 5) {
                return {
                    mode: 'titanArena',
                    unitKind: 'titan',
                    userId,
                    isBot,
                    name: readableEnemyName(enemy, raw),
                    titans,
                    heroes: [],
                    pet: 0,
                    banner: 0,
                    bannerStones: {},
                    favor: {},
                    comboKey: buildTitanComboKey(titans),
                };
            }

            const heroes = extractHeroesFromBattleTeam(team);
            if (heroes.length !== 5) return null;

            let pet = 0;
            try {
                const petObj = team && typeof team.Jb === 'function'
                    ? team.Jb()
                    : (callSemantic(team, 'get_pet') || team?.fl);
                pet = extractPetId(petObj);
            } catch {
                pet = 0;
            }

            const banner = extractBannerId(team);
            const bannerStones = extractBannerStonesFromBattleTeam(team);
            let favor = extractFavorFromBattleTeam(team, heroes);
            if (Object.keys(favor).length < 2) {
                // PlayerArenaEnemy may keep patronage on sibling fields, not the BattleTeam.
                Object.assign(favor, deepCollectFavorMap(enemy, heroes));
            }
            return {
                userId,
                heroes,
                pet: pet || 0,
                banner: banner || 0,
                bannerStones,
                favor,
            };
        }

        function extractEnemyFromMediator(mediator) {
            if (!mediator) return null;
            try {
            const enemy = resolveGatherEnemyObject(mediator);
            let fromEnemy = extractFromPlayerArenaEnemy(enemy);

            // Fallback: some builds keep enemy user separately
            if (!fromEnemy) {
                try {
                    const enemyUser = callSemantic(mediator, 'get_enemyUser');
                    const userId = Number(
                        callSemantic(enemyUser, 'get_id')
                        ?? enemyUser?._id
                        ?? enemyUser?.id
                        ?? enemyUser?.userId
                    );
                    if (Number.isFinite(userId) && userId !== 0 && enemy) {
                        fromEnemy = extractFromPlayerArenaEnemy({ ...enemy, _id: userId });
                    }
                } catch {
                    // ignore
                }
            }

            if (fromEnemy && Object.keys(fromEnemy.favor || {}).length < 2) {
                const mediatorFavor = normalizeFavorMap(
                    callSemantic(mediator, 'get_favor')
                    || callSemantic(mediator, 'get_favors')
                    || callSemantic(mediator, 'get_enemyFavor')
                    || callSemantic(mediator, 'get_defenceFavor')
                    || callSemantic(mediator, 'get_defenseFavor')
                );
                const deepFavor = deepCollectFavorMap(mediator, fromEnemy.heroes);
                fromEnemy = {
                    ...fromEnemy,
                    favor: {
                        ...normalizeFavorMap(fromEnemy.favor),
                        ...mediatorFavor,
                        ...deepFavor,
                    },
                };
            }

            return fromEnemy;
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] extractEnemyFromMediator failed:`, error);
                return null;
            }
        }

        function findOpenTeamGatherPopup() {
            for (const className of TEAM_GATHER_POPUP_CLASSES) {
                const popups = getOpenPopupsByClass(className);
                if (popups.length) return popups[0];
            }
            return null;
        }

        function readEnemyFromGather() {
            try {
                const popup = findOpenTeamGatherPopup();
                let mediator = popup
                    ? getMediatorFromPopup(popup, null, TEAM_GATHER_MEDIATOR_PATTERN)
                    : null;
                if (!mediator && typeof findOpenTitanGatherMediator === 'function') {
                    mediator = findOpenTitanGatherMediator();
                }
                if (!mediator) return null;

                let extracted = extractEnemyFromMediator(mediator);
                if (!extracted) {
                    const toeEnemy = typeof resolveToeGatherEnemy === 'function'
                        ? resolveToeGatherEnemy(mediator)
                        : null;
                    if (toeEnemy) {
                        extracted = extractFromPlayerArenaEnemy(toeEnemy);
                    }
                }

                if (!extracted) return { popup, mediator, enemy: null };

                if (isTitanConquestEnemy(extracted)) {
                    return { popup, mediator, enemy: { ...extracted } };
                }

                return {
                    popup,
                    mediator,
                    enemy: {
                        ...extracted,
                        comboKey: buildComboKey(extracted.heroes, extracted.pet, extracted.banner),
                    },
                };
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] readEnemyFromGather failed:`, error);
                return null;
            }
        }

        function closeGather(mediator) {
            if (!mediator) return;
            try {
                if (typeof mediator.close === 'function') {
                    mediator.close();
                    return;
                }
                const closeKey = findSemanticKey(mediator.__class__?.prototype?.__properties__, 'close')
                    || findSemanticKey(mediator.__class__?.__properties__, 'close');
                if (closeKey && typeof mediator[closeKey] === 'function') {
                    mediator[closeKey]();
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] close gather failed:`, error);
            }
        }

        function parseClanDominationEnemyEntry(entry, levelId) {
            if (!entry || typeof entry !== 'object') return null;
            const defense = entry.defense || entry.defence || {};
            const unitsMap = defense.units && typeof defense.units === 'object' ? defense.units : {};
            const heroes = [];
            const titans = [];
            let pet = 0;
            const favor = {};
            const unitList = Object.entries(unitsMap)
                .map(([slot, unit]) => ({ slot: Number(slot), unit }))
                .filter((row) => row.unit != null)
                .sort((a, b) => {
                    if (Number.isFinite(a.slot) && Number.isFinite(b.slot)) return a.slot - b.slot;
                    return 0;
                });
            for (const { unit } of unitList) {
                const id = Number(unit?.id ?? unit);
                if (!Number.isFinite(id)) continue;
                if (id >= TITAN_ID_MIN && id < TITAN_ID_MAX + 1000) {
                    titans.push(id);
                    continue;
                }
                if (id >= 6000 && id < 7000) {
                    pet = id;
                    continue;
                }
                if (id > 0 && id < 6000) {
                    heroes.push(id);
                    const favorPetId = Number(unit?.favorPetId);
                    if (Number.isFinite(favorPetId) && favorPetId > 0) {
                        favor[String(id)] = favorPetId;
                    }
                }
            }

            const bannerObj = defense.banner || {};
            const banner = Number(bannerObj.id ?? defense.bannerId ?? entry.banner) || 0;
            const bannerStones = normalizeBannerStones(bannerObj.slots || defense.bannerStones);
            const userId = entry.userId ?? entry.user?.id ?? null;
            const name = entry.user?.name
                || entry.user?.nickname
                || entry.name
                || entry.nick
                || null;
            if (userId == null) return null;

            if (titans.length === 5) {
                return {
                    mode: 'clanDomination',
                    unitKind: 'titan',
                    userId,
                    levelId: levelId != null ? Number(levelId) : null,
                    name,
                    titans,
                    heroes: [],
                    pet: 0,
                    banner: 0,
                    favor: {},
                    bannerStones: {},
                    power: defense.powerSum != null ? Number(defense.powerSum) : null,
                    defenseState: entry.defenseState || entry.defenceState || null,
                    comboKey: buildTitanComboKey(titans),
                };
            }
            if (heroes.length !== 5) return null;

            return {
                mode: 'clanDomination',
                unitKind: 'hero',
                userId,
                levelId: levelId != null ? Number(levelId) : null,
                name,
                titans: [],
                heroes,
                pet: pet || 0,
                banner: banner || 0,
                favor,
                bannerStones,
                power: defense.powerSum != null ? Number(defense.powerSum) : null,
                defenseState: entry.defenseState || entry.defenceState || null,
                comboKey: buildComboKey(heroes, pet, banner),
            };
        }

        function isTitanConquestEnemy(enemy) {
            return enemy?.unitKind === 'titan'
                || (Array.isArray(enemy?.titans) && enemy.titans.length === 5);
        }

        function hasTitanRivalId(enemy) {
            return enemy?.userId != null
                && enemy.userId !== ''
                && Number(enemy.userId) !== 0;
        }

        function preferClanPvpTitanForPanel() {
            return panelState.mode !== 'titanArena' && panelState.enemy?.mode !== 'titanArena';
        }

        function readClanDominationTarget() {
            const popups = getOpenPopupsByClass(CD_ATTACK_POPUP_CLASS);
            // Map/castle alone is not a selected attack target. Without the attack popup,
            // do not promote the last observed getEnemyTeams (e.g. AOC scan) into a target.
            if (!popups.length) {
                return null;
            }
            const popup = popups[0];
            const mediator = getClanDominationMediatorFromPopup(popup);
            if (!mediator) {
                const observed = getObservedClanDominationEnemy();
                if (observed) {
                    return {
                        popup,
                        mediator: null,
                        levelId: observed.levelId,
                        enemy: observed.enemy,
                        source: 'observed',
                    };
                }
                return { popup, mediator: null, levelId: null };
            }

            let levelId = Number(mediator.mlj);
            if (!Number.isFinite(levelId) || levelId <= 0) {
                levelId = Number(callSemantic(mediator, 'get_levelId'));
            }
            if (!Number.isFinite(levelId) || levelId <= 0) {
                forEachObjectValue(mediator, (value) => {
                    if (Number.isFinite(levelId) && levelId > 0) return;
                    if (typeof value === 'number' && value > 0 && value < 100000 && Number.isInteger(value)) {
                        levelId = value;
                    }
                });
            }
            if (!Number.isFinite(levelId) || levelId <= 0) {
                const observed = getObservedClanDominationEnemy();
                if (observed) {
                    return {
                        popup,
                        mediator,
                        levelId: observed.levelId,
                        enemy: observed.enemy,
                        source: 'observed',
                    };
                }
                return { popup, mediator, levelId: null };
            }
            const cached = getCachedClanDominationEnemy(levelId);
            return {
                popup,
                mediator,
                levelId,
                enemy: cached || null,
                source: 'popup',
            };
        }

        function getCachedClanDominationEnemy(levelId) {
            const key = String(levelId);
            const cached = clanDominationEnemyCache.get(key);
            if (!cached) return null;
            if (Date.now() - cached.at > CD_CACHE_TTL_MS) {
                clanDominationEnemyCache.delete(key);
                return null;
            }
            return cached.enemy;
        }

        async function fetchClanDominationEnemy(levelId) {
            const key = String(levelId);
            if (clanDominationFetchInFlight.has(key)) {
                return clanDominationFetchInFlight.get(key);
            }

            const pending = (async () => {
                const response = await Send({
                    calls: [{
                        name: 'clanDomination_getEnemyTeams',
                        args: { levelId: Number(levelId) },
                        context: { actionTs: Date.now() },
                        ident: 'clanDomination_getEnemyTeams',
                    }],
                });
                if (response?.error) {
                    throw new Error(`${response.error.name || 'Error'}: ${response.error.description || ''}`);
                }
                const list = response.results?.find((r) => r.ident === 'clanDomination_getEnemyTeams')?.result?.response
                    || response.results?.[0]?.result?.response
                    || [];
                const entry = Array.isArray(list) ? list[0] : null;
                const enemy = parseClanDominationEnemyEntry(entry, levelId);
                if (!enemy) {
                    throw new Error('Clan Domination enemy team incomplete');
                }
                rememberClanDominationEnemy(levelId, enemy, entry);
                return enemy;
            })();

            clanDominationFetchInFlight.set(key, pending);
            try {
                return await pending;
            } finally {
                clanDominationFetchInFlight.delete(key);
            }
        }

        function heroName(heroId) {
            return resolveHeroName(heroId, cheats, lib);
        }

        function getLargestCanvasRect() {
            const canvases = [...document.querySelectorAll('canvas')];
            let best = null;
            for (const canvas of canvases) {
                const rect = canvas.getBoundingClientRect();
                const area = rect.width * rect.height;
                if (!best || area > best.area) {
                    best = { area, rect };
                }
            }
            return best?.rect || {
                left: 0,
                top: 0,
                width: window.innerWidth,
                height: window.innerHeight,
                right: window.innerWidth,
                bottom: window.innerHeight,
            };
        }

        function createPanel() {
            document.getElementById(HOST_ID)?.remove();
            const host = document.createElement('div');
            host.id = HOST_ID;
            host.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483646;pointer-events:auto;user-select:none;display:none;';
            const shadow = host.attachShadow({ mode: 'open' });
            shadow.innerHTML = `
                <style>
                    :host { all: initial; }
                    * { box-sizing: border-box; }
                    button {
                        font: inherit;
                        color: inherit;
                        appearance: none;
                        -webkit-appearance: none;
                    }
                    .panel {
                        --gold: #dfbe68;
                        --gold-soft: rgba(223,190,104,.45);
                        --ink: #f6efd8;
                        --muted: rgba(246,239,216,.68);
                        --panel-pad: 12px;
                        --gap: 8px;
                        width: min(360px, 36vw);
                        max-height: min(460px, 72vh);
                        overflow: auto;
                        padding: var(--panel-pad);
                        border: 1px solid rgba(223,190,104,.78);
                        border-radius: 10px;
                        color: var(--ink);
                        font-family: "Segoe UI", Tahoma, sans-serif;
                        background:
                            linear-gradient(180deg, rgba(42,32,20,.98), rgba(18,14,10,.99));
                        box-shadow: 0 10px 28px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,235,174,.12);
                        display: flex;
                        flex-direction: column;
                        gap: 0;
                    }
                    .header {
                        text-align: center;
                        padding-bottom: 10px;
                        margin-bottom: 2px;
                        border-bottom: 1px solid rgba(223,190,104,.28);
                    }
                    .title-row {
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        gap: 8px;
                        flex-wrap: wrap;
                    }
                    .title {
                        margin: 0;
                        font-size: 14px;
                        font-weight: 700;
                        letter-spacing: .06em;
                        text-transform: uppercase;
                        color: #ffe7a8;
                    }
                    #openTitanViewBtn {
                        margin: 0;
                        padding: 4px 8px;
                        font-size: 9px;
                        letter-spacing: .04em;
                        text-transform: uppercase;
                    }
                    .subtitle {
                        margin: 6px 0 0;
                        font-size: 11px;
                        line-height: 1.35;
                        color: var(--muted);
                        word-break: break-word;
                    }
                    .status {
                        margin: 8px 0 0;
                        padding: 6px 8px;
                        border-radius: 6px;
                        background: rgba(255,255,255,.05);
                        font-size: 11px;
                        line-height: 1.35;
                        color: #ffe7a8;
                        text-align: center;
                    }
                    .status:empty { display: none; }
                    .section {
                        margin-top: 10px;
                    }
                    .section-title {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        margin: 0 0 6px;
                        font-size: 10px;
                        font-weight: 700;
                        color: var(--gold);
                        text-transform: uppercase;
                        letter-spacing: .08em;
                    }
                    .section-title .count {
                        font-weight: 600;
                        letter-spacing: .02em;
                        color: var(--muted);
                        text-transform: none;
                    }
                    .list {
                        display: flex;
                        flex-direction: column;
                        gap: 6px;
                    }
                    .row-wrap {
                        display: grid;
                        grid-template-columns: 1fr 48px;
                        align-items: stretch;
                        border: 1px solid var(--gold-soft);
                        border-radius: 8px;
                        background: rgba(255,255,255,.035);
                        overflow: hidden;
                    }
                    .row-wrap:hover {
                        border-color: rgba(255,230,150,.7);
                        background: rgba(223,190,104,.1);
                    }
                    .row-wrap.selected {
                        border-color: rgba(255,230,150,.95);
                        background: rgba(223,190,104,.22);
                        box-shadow: inset 3px 0 0 #ffe7a8;
                    }
                    .row-wrap.sim-saved {
                        border-color: rgba(120,170,230,.7);
                        background: rgba(55,90,140,.18);
                    }
                    .row-wrap.sim-saved.selected {
                        border-color: rgba(160,200,255,.95);
                        background: rgba(55,90,140,.32);
                        box-shadow: inset 3px 0 0 #9ec5ff;
                    }
                    .row {
                        display: flex;
                        flex-direction: column;
                        justify-content: center;
                        gap: 6px;
                        width: 100%;
                        margin: 0;
                        padding: 8px 10px;
                        border: 0;
                        background: transparent;
                        color: inherit;
                        text-align: left;
                        cursor: pointer;
                        min-width: 0;
                    }
                    .row:disabled {
                        opacity: .55;
                        cursor: default;
                    }
                    .row-main {
                        font-size: 12px;
                        font-weight: 600;
                        line-height: 1.3;
                        color: var(--ink);
                        overflow: hidden;
                        display: -webkit-box;
                        -webkit-line-clamp: 2;
                        -webkit-box-orient: vertical;
                    }
                    .row-meta {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        font-size: 11px;
                        color: var(--muted);
                    }
                    .row-rate {
                        flex: 0 0 auto;
                        font-weight: 700;
                        color: #c8f0c0;
                        letter-spacing: .02em;
                    }
                    .sim-badge {
                        display: inline-flex;
                        align-items: center;
                        padding: 2px 7px;
                        border: 1px solid rgba(120,170,230,.7);
                        border-radius: 999px;
                        background: rgba(55,90,140,.45);
                        color: #d6e8ff;
                        font-size: 9px;
                        font-weight: 800;
                        letter-spacing: .06em;
                        text-transform: uppercase;
                    }
                    .sim-badge.gold {
                        border-color: rgba(201,162,39,.85);
                        background: linear-gradient(135deg, rgba(61,46,18,.9), rgba(90,69,24,.9));
                        color: #f6e27a;
                    }
                    .sim-badge.gold.simmax {
                        letter-spacing: .04em;
                        padding: 2px 8px;
                    }
                    .row-wrap.selected .row-rate { color: #e8ffd8; }
                    .simlab-btn {
                        margin: 0;
                        padding: 0 6px;
                        border: 0;
                        border-left: 1px solid rgba(223,190,104,.28);
                        border-radius: 0;
                        background: rgba(55,90,140,.28);
                        color: #d6e8ff;
                        font-size: 10px;
                        font-weight: 700;
                        letter-spacing: .04em;
                        cursor: pointer;
                    }
                    .simlab-btn:hover:not(:disabled) {
                        background: rgba(80,130,200,.48);
                        color: #fff;
                    }
                    .simlab-btn:disabled {
                        opacity: .5;
                        cursor: default;
                    }
                    .empty {
                        margin: 0;
                        padding: 10px;
                        border: 1px dashed rgba(223,190,104,.28);
                        border-radius: 8px;
                        font-size: 11px;
                        color: var(--muted);
                        text-align: center;
                    }
                    .picker-row {
                        display: grid;
                        grid-template-columns: 1fr auto;
                        gap: 8px;
                        align-items: center;
                        width: 100%;
                        margin: 0 0 6px;
                        padding: 8px 10px;
                        border: 1px solid rgba(223,190,104,.28);
                        border-radius: 8px;
                        background: rgba(255,255,255,.04);
                        color: var(--ink);
                        text-align: left;
                        cursor: pointer;
                    }
                    .picker-row:hover {
                        border-color: rgba(223,190,104,.7);
                        background: rgba(223,190,104,.1);
                    }
                    .picker-main {
                        font-size: 11px;
                        line-height: 1.35;
                        word-break: break-word;
                    }
                    .picker-meta {
                        font-size: 10px;
                        color: var(--gold);
                        white-space: nowrap;
                    }
                    .footer {
                        margin-top: 12px;
                        padding-top: 10px;
                        border-top: 1px solid rgba(223,190,104,.28);
                        display: flex;
                        flex-direction: column;
                        gap: 8px;
                    }
                    .selected-card {
                        margin: 0;
                        padding: 8px 10px;
                        border: 1px solid rgba(223,190,104,.35);
                        border-radius: 8px;
                        background: rgba(255,255,255,.04);
                        display: flex;
                        flex-direction: column;
                        gap: 6px;
                    }
                    .selected-card.empty-sel {
                        border-style: dashed;
                        color: var(--muted);
                        font-size: 11px;
                        text-align: center;
                    }
                    .selected-label {
                        font-size: 9px;
                        font-weight: 700;
                        letter-spacing: .08em;
                        text-transform: uppercase;
                        color: var(--gold);
                    }
                    .selected-main {
                        font-size: 11px;
                        font-weight: 600;
                        line-height: 1.3;
                        color: var(--ink);
                    }
                    .footer-actions {
                        display: grid;
                        grid-template-columns: 1fr 72px;
                        gap: 8px;
                        align-items: stretch;
                    }
                    .titan-lab-actions {
                        display: grid;
                        grid-template-columns: 1fr 1fr;
                        gap: 8px;
                    }
                    .titan-lab-actions .train-btn {
                        font-size: 10px;
                        padding: 8px 6px;
                    }
                    .attack-btn {
                        margin: 0;
                        padding: 10px 12px;
                        border: 1px solid rgba(210,80,80,.8);
                        border-radius: 8px;
                        background: linear-gradient(180deg, #b84848, #7a2424);
                        color: #ffe8e8;
                        font-size: 12px;
                        font-weight: 800;
                        letter-spacing: .08em;
                        text-transform: uppercase;
                        cursor: pointer;
                    }
                    .attack-btn:hover:not(:disabled) {
                        border-color: rgba(255,150,150,.95);
                        background: linear-gradient(180deg, #d05555, #8f2e2e);
                    }
                    .attack-btn:disabled {
                        opacity: .45;
                        cursor: default;
                    }
                    .train-btn {
                        margin: 0;
                        padding: 10px 8px;
                        border: 1px solid rgba(223,190,104,.55);
                        border-radius: 8px;
                        background: rgba(120,80,25,.42);
                        color: #ffe7a8;
                        font-size: 11px;
                        font-weight: 700;
                        letter-spacing: .04em;
                        cursor: pointer;
                    }
                    .train-btn:hover:not(:disabled) {
                        border-color: rgba(255,230,150,.9);
                        background: rgba(150,100,35,.58);
                    }
                    .train-btn:disabled {
                        opacity: .5;
                        cursor: default;
                    }
                    .train-hint {
                        margin: 0;
                        font-size: 10px;
                        line-height: 1.3;
                        color: var(--muted);
                        text-align: center;
                    }
                    .train-hint:empty { display: none; }
                    .note {
                        margin: 0;
                        font-size: 9px;
                        letter-spacing: .02em;
                        color: rgba(246,239,216,.5);
                        text-align: center;
                    }
                </style>
                <div class="panel">
                    <div class="header">
                        <div class="title-row">
                            <div class="title" id="panelTitle">Counter Suggest</div>
                            <button type="button" class="train-btn" id="openTitanViewBtn" hidden title="Open Titan Arena training panel (HWDaily defenses)">Titan view</button>
                        </div>
                        <div class="subtitle" id="enemyLabel">Waiting for Arena / Clan Domination attack…</div>
                        <div class="status" id="status"></div>
                    </div>
                    <div class="section" id="pickerSection" hidden>
                        <div class="section-title">Arena top <span class="count" id="pickerCount"></span></div>
                        <div class="list" id="pickerList"></div>
                    </div>
                    <div class="section" id="simSection" hidden>
                        <div class="section-title">SimLab <span class="count" id="simSectionCount">saved · current power</span></div>
                        <div class="list" id="simLabList"></div>
                    </div>
                    <div class="section" id="powerSection">
                        <div class="section-title">My power <span class="count" id="atPowerCount"></span></div>
                        <div class="list" id="atPower"></div>
                    </div>
                    <div class="section" id="maxSection">
                        <div class="section-title">Max power <span class="count" id="maxBeatCount"></span></div>
                        <div class="list" id="maxBeat"></div>
                    </div>
                    <div class="footer" id="attackBar">
                        <div class="selected-card empty-sel" id="selectedCard">Select a lineup</div>
                        <div class="footer-actions" id="trainBox">
                            <button type="button" class="attack-btn" id="attackBtn" disabled>Attack</button>
                            <button type="button" class="train-btn" id="trainBtn" title="Run Arena Training on this defense (demo battles)">Train</button>
                        </div>
                        <div class="titan-lab-actions" id="titanLabBox" hidden>
                            <button type="button" class="train-btn" id="fusionLabBtn" title="Max→max: sweep fusion skills on selected attack team">Fusion lab</button>
                            <button type="button" class="train-btn" id="teamLabBtn" title="Power→max: try each saved attack team with your preset fusions">Team lab</button>
                        </div>
                        <p class="train-hint" id="trainHint"></p>
                        <div class="note" id="panelNote">Select · Attack · Sim / Train</div>
                    </div>
                </div>
            `;
            document.documentElement.appendChild(host);

            const panelTitle = shadow.getElementById('panelTitle');
            const enemyLabel = shadow.getElementById('enemyLabel');
            const statusEl = shadow.getElementById('status');
            const pickerSection = shadow.getElementById('pickerSection');
            const pickerCount = shadow.getElementById('pickerCount');
            const pickerListEl = shadow.getElementById('pickerList');
            const simSection = shadow.getElementById('simSection');
            const simSectionCount = shadow.getElementById('simSectionCount');
            const simLabListEl = shadow.getElementById('simLabList');
            const powerSection = shadow.getElementById('powerSection');
            const powerSectionTitle = powerSection?.querySelector('.section-title');
            const atPowerEl = shadow.getElementById('atPower');
            const atPowerCount = shadow.getElementById('atPowerCount');
            const maxSection = shadow.getElementById('maxSection');
            const maxSectionTitle = maxSection?.querySelector('.section-title');
            const maxBeatEl = shadow.getElementById('maxBeat');
            const maxBeatCount = shadow.getElementById('maxBeatCount');
            const selectedCard = shadow.getElementById('selectedCard');
            const attackBtn = shadow.getElementById('attackBtn');
            const trainHint = shadow.getElementById('trainHint');
            const trainBtn = shadow.getElementById('trainBtn');
            const titanLabBox = shadow.getElementById('titanLabBox');
            const fusionLabBtn = shadow.getElementById('fusionLabBtn');
            const teamLabBtn = shadow.getElementById('teamLabBtn');
            const panelNote = shadow.getElementById('panelNote');
            const attackBar = shadow.getElementById('attackBar');
            const openTitanViewBtn = shadow.getElementById('openTitanViewBtn');

            openTitanViewBtn?.addEventListener('click', () => {
                titanTrainingPageRef?.open?.();
                HWHFuncs.setProgress?.(`${EXTENSION_NAME}: Titan Arena training panel opened`, false);
            });

            attackBtn.addEventListener('click', () => {
                if (isTitanConquestEnemy(panelState.enemy)) {
                    onTitanCounterAttack().catch((error) => {
                        console.error(`[${EXTENSION_NAME}] titan attack failed:`, error);
                        panelState.status = 'error';
                        panelState.message = error?.message || String(error);
                        panelState.attacking = false;
                        render();
                    });
                    return;
                }
                const selected = panelState.selected;
                if (!selected?.match) return;
                onSuggestClick(selected.match, selected.source).catch((error) => {
                    console.error(`[${EXTENSION_NAME}] attack failed:`, error);
                    panelState.status = 'error';
                    panelState.message = error?.message || String(error);
                    panelState.attacking = false;
                    panelState.simming = false;
                    render();
                });
            });

            trainBtn.addEventListener('click', () => {
                onTrainClick().catch((error) => {
                    console.error(`[${EXTENSION_NAME}] Train failed:`, error);
                    panelState.status = 'error';
                    panelState.message = error?.message || String(error);
                    panelState.training = false;
                    stopTrainStatusPolling();
                    render();
                });
            });

            fusionLabBtn?.addEventListener('click', () => {
                onTitanFusionLabClick().catch((error) => {
                    console.error(`[${EXTENSION_NAME}] Titan fusion lab failed:`, error);
                    panelState.status = 'error';
                    panelState.message = error?.message || String(error);
                    panelState.training = false;
                    render();
                });
            });

            teamLabBtn?.addEventListener('click', () => {
                onTitanTeamLabClick().catch((error) => {
                    console.error(`[${EXTENSION_NAME}] Titan team lab failed:`, error);
                    panelState.status = 'error';
                    panelState.message = error?.message || String(error);
                    panelState.training = false;
                    render();
                });
            });

            function place() {
                const rect = getLargestCanvasRect();
                const width = Math.min(340, Math.max(240, rect.width * 0.28));
                const left = Math.min(
                    window.innerWidth - width - 12,
                    Math.max(8, rect.right - width - 16)
                );
                const top = Math.max(8, rect.top + rect.height * 0.18);
                host.style.left = `${left}px`;
                host.style.top = `${top}px`;
                const panel = shadow.querySelector('.panel');
                if (panel) panel.style.width = `${width}px`;
            }

            function lineupNamesHtml(match, overlay = null) {
                const names = Array.isArray(overlay?.heroNames) && overlay.heroNames.length === 5
                    ? overlay.heroNames
                    : (Array.isArray(match?.myHeroNames) && match.myHeroNames.length === 5
                        ? match.myHeroNames
                        : (match?.myHeroIds || match?.heroes || []).map(heroName));
                return escapePanelText(names.join(' · '));
            }

            function winRateText(match, overlay = null) {
                const winRate = overlay?.winRate ?? match?.winRate;
                if (winRate == null || !Number.isFinite(Number(winRate))) return '?%';
                return `${Math.round(Number(winRate))}%`;
            }

            function renderRow(match, source) {
                const wrap = document.createElement('div');
                const key = selectionKey(match, source);
                const isSelected = panelState.selected?.key === key;
                const isSim = source === 'simlab';
                wrap.className = [
                    'row-wrap',
                    isSelected ? 'selected' : '',
                    isSim ? 'sim-saved' : '',
                ].filter(Boolean).join(' ');

                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'row';
                button.disabled = isBusy();
                button.title = isSim
                    ? 'Select this SimLab loadout for Attack'
                    : 'Click to select this lineup';

                const rateSuffix = source === 'max' ? ' max' : '';
                const powerMode = match?.powerMode
                    || (match?.maxUpgrade ? 'max→max' : 'power→max');
                const simBadgeHtml = (isSim && goldSimBadgeHtml(match))
                    || (isSim
                        ? `<span class="sim-badge" title="SimLab ${escapePanelText(powerMode)}">SimLab</span>`
                        : '');
                button.innerHTML = isSim
                    ? `
                        <div class="row-main">${lineupNamesHtml(match)}</div>
                        <div class="row-meta">
                            ${simBadgeHtml}
                            <span class="row-rate">${winRateText(match)}${match?.maxUpgrade ? ' max' : ''}</span>
                        </div>
                    `
                    : `
                        <div class="row-main">${lineupNamesHtml(match)}</div>
                        <div class="row-meta">
                            <span></span>
                            <span class="row-rate">${winRateText(match)}${rateSuffix}</span>
                        </div>
                    `;
                button.addEventListener('click', () => {
                    if (isBusy()) return;
                    selectMatch(match, source);
                });

                wrap.appendChild(button);

                // Sim button only on DB counter rows — SimLab rows are already saved loadouts.
                if (!isSim) {
                    const simBtn = document.createElement('button');
                    simBtn.type = 'button';
                    simBtn.className = 'simlab-btn';
                    simBtn.textContent = 'Sim';
                    simBtn.title = source === 'max'
                        ? 'SimLab max→max: pet → flag → Red+6 slots → favor shuffle'
                        : 'SimLab power→max: pet → flag → Red+6 slots → favor shuffle';
                    simBtn.disabled = isBusy();
                    simBtn.addEventListener('click', (event) => {
                        event.stopPropagation();
                        selectMatch(match, source);
                        onSimLabClick(match, source).catch((error) => {
                            console.error(`[${EXTENSION_NAME}] SimLab failed:`, error);
                            panelState.status = 'error';
                            panelState.message = error?.message || String(error);
                            panelState.simming = false;
                            render();
                        });
                    });
                    wrap.appendChild(simBtn);
                } else {
                    wrap.style.gridTemplateColumns = '1fr';
                }

                return wrap;
            }

            function savedRateForTitans(titanIds) {
                const saved = panelState.titanSavedCounters?.bestByAttack?.[titanLineupKey(titanIds)];
                if (!saved || saved.winRate == null) return null;
                return saved;
            }

            function titanSavedIsMax(row) {
                const mode = String(row?.powerMode || '');
                return mode.startsWith('max') || row?.kind === 'titan-counter-max';
            }

            function titanSavedMeetsTarget(row) {
                return row?.winRate != null && Number(row.winRate) >= 90;
            }

            function counterEntryFromSaved(row, source) {
                return {
                    id: row.teamId || row.attackKey,
                    source,
                    label: row.label || (source === 'max' ? 'Max counter' : 'Saved counter'),
                    titans: row.titans,
                    mechanic: 'clan_pvp_titan',
                    winRate: row.winRate,
                    wins: row.wins,
                    losses: row.losses,
                    note: source === 'max' ? 'max→max' : 'your power',
                    attackMaxUpgrade: source === 'max',
                };
            }

            function myTitanCounterEntries() {
                return (panelState.titanSavedCounters?.mine || [])
                    .filter((row) => titanSavedMeetsTarget(row) && !titanSavedIsMax(row))
                    .map((row) => counterEntryFromSaved(row, 'mine'));
            }

            function maxTitanCounterEntries() {
                const explicit = panelState.titanSavedCounters?.max;
                const rows = Array.isArray(explicit)
                    ? explicit
                    : (panelState.titanSavedCounters?.mine || []).filter(titanSavedIsMax);
                return rows
                    .filter(titanSavedMeetsTarget)
                    .map((row) => counterEntryFromSaved(row, 'max'));
            }

            function hwdailyTitanCounterEntries(enemy) {
                return hwdailyCountersForEnemy(enemy?.titans).map((preset) => {
                    const saved = savedRateForTitans(preset.titans);
                    return {
                        id: preset.id,
                        source: 'hwdaily',
                        label: preset.label,
                        titans: preset.titans,
                        mechanic: TITAN_DEMO_MECHANIC,
                        winRate: saved?.winRate ?? null,
                        wins: saved?.wins ?? null,
                        losses: saved?.losses ?? null,
                        note: preset.note || (preset.totems || []).join('+'),
                        attackMaxUpgrade: true,
                    };
                });
            }

            function renderTitanCounterRow(entry) {
                const wrap = document.createElement('div');
                const selected = panelState.selectedTitanCounterKey === titanCounterKey(entry);
                wrap.className = ['row-wrap', selected ? 'selected' : ''].filter(Boolean).join(' ');
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'row';
                button.disabled = isBusy();
                button.title = 'Select this titan counter';
                const rate = entry.winRate != null && Number.isFinite(Number(entry.winRate))
                    ? `${Math.round(Number(entry.winRate))}%`
                    : '';
                button.innerHTML = `
                    <div class="row-main">${escapePanelText(formatTitanLineup(entry.titans, (id) => resolveTitanName(id, cheats, lib)))}</div>
                    <div class="row-meta">
                        <span>${escapePanelText(entry.label || '')}${entry.note ? ` · ${escapePanelText(entry.note)}` : ''}</span>
                        <span class="row-rate">${escapePanelText(rate)}</span>
                    </div>
                `;
                button.addEventListener('click', () => {
                    if (isBusy()) return;
                    rememberTitanCounter(entry);
                    render(true);
                });
                const demoBtn = document.createElement('button');
                demoBtn.type = 'button';
                demoBtn.className = 'simlab-btn';
                demoBtn.textContent = 'Demo';
                demoBtn.title = 'Demo this lineup against the open titan defense';
                demoBtn.disabled = isBusy();
                demoBtn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    rememberTitanCounter(entry);
                    runLiveTitanCounterDemo(entry).catch((error) => {
                        console.error(`[${EXTENSION_NAME}] Titan counter demo failed:`, error);
                        panelState.status = 'error';
                        panelState.message = error?.message || String(error);
                        panelState.training = false;
                        render();
                    });
                });
                wrap.appendChild(button);
                wrap.appendChild(demoBtn);
                return wrap;
            }

            function renderMyTitanAttackRow(team) {
                const wrap = document.createElement('div');
                wrap.className = 'row-wrap';
                wrap.style.display = 'grid';
                wrap.style.gridTemplateColumns = '1fr auto';
                const selected = panelState.selectedTitanAttackId === team.id;
                if (selected) wrap.classList.add('selected');
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'row';
                const enemy = panelState.enemy;
                const liveKey = enemy?.userId
                    ? titanDemoResultKey(team.id, `aoc-live-${enemy.userId}`)
                    : null;
                const result = liveKey ? panelState.titanDemoResults[liveKey] : null;
                const rateHtml = result
                    ? `<span class="row-rate">${result.winRate.toFixed(0)}% vs bridge</span>`
                    : '';
                btn.innerHTML = `
                    <div class="row-main">${escapePanelText(team.label)}</div>
                    <div class="row-meta">${escapePanelText(formatTitanLineup(team.titans, (id) => resolveTitanName(id, cheats, lib)))} · ${escapePanelText(team.mechanic)}</div>
                    ${rateHtml}
                `;
                btn.title = 'Select attack team for titan demos';
                btn.disabled = isBusy();
                btn.addEventListener('click', () => {
                    panelState.selectedTitanAttackId = team.id;
                    render(true);
                });
                wrap.appendChild(btn);
                if (enemy?.titans?.length === 5) {
                    const demoBtn = document.createElement('button');
                    demoBtn.type = 'button';
                    demoBtn.className = 'simlab-btn';
                    demoBtn.textContent = 'Demo';
                    demoBtn.title = `Demo ${team.label} vs live AoC defense`;
                    demoBtn.disabled = isBusy();
                    demoBtn.addEventListener('click', (event) => {
                        event.stopPropagation();
                        panelState.selectedTitanAttackId = team.id;
                        onTrainClick().catch((error) => {
                            console.error(`[${EXTENSION_NAME}] Titan attack demo failed:`, error);
                            panelState.status = 'error';
                            panelState.message = error?.message || String(error);
                            render();
                        });
                    });
                    wrap.appendChild(demoBtn);
                } else {
                    wrap.style.gridTemplateColumns = '1fr';
                }
                return wrap;
            }

            function renderTitanPresetRow(preset) {
                const wrap = document.createElement('div');
                wrap.className = 'row-wrap';
                wrap.style.display = 'grid';
                wrap.style.gridTemplateColumns = '1fr auto';
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'row';
                const atk = resolveTitanAttackForPanel();
                const result = panelState.titanDemoResults[titanDemoResultKey(atk?.id, preset.id)];
                const rateHtml = result
                    ? `<span class="row-rate">${result.winRate.toFixed(0)}%</span>`
                    : '';
                btn.innerHTML = `
                    <div class="row-main">${escapePanelText(preset.label)}</div>
                    <div class="row-meta">${escapePanelText(formatTitanLineup(preset.titans, (id) => resolveTitanName(id, cheats, lib)))}${preset.note ? ` · ${escapePanelText(preset.note)}` : ''}</div>
                    ${rateHtml}
                `;
                btn.disabled = isBusy();
                const demoBtn = document.createElement('button');
                demoBtn.type = 'button';
                demoBtn.className = 'simlab-btn';
                demoBtn.textContent = 'Demo';
                demoBtn.title = atk
                    ? `Titan demo (${atk.label}) vs HWDaily defense`
                    : 'Titan demo vs this HWDaily defense';
                demoBtn.disabled = isBusy() || !atk;
                demoBtn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    runTitanDemoFromPanel(preset).catch((error) => {
                        console.error(`[${EXTENSION_NAME}] Titan preset demo failed:`, error);
                        panelState.status = 'error';
                        panelState.message = error?.message || String(error);
                        render();
                    });
                });
                wrap.appendChild(btn);
                wrap.appendChild(demoBtn);
                return wrap;
            }

            function render(force = false) {
                place();
                host.style.display = panelState.visible ? 'block' : 'none';
                if (!panelState.visible) {
                    lastRenderSignature = 'hidden';
                    return;
                }

                const enemy = panelState.enemy;
                const isCd = panelState.mode === 'clanDomination' || enemy?.mode === 'clanDomination';
                const isTitanEnemy = isTitanConquestEnemy(enemy);
                const pickerOpponents = Array.isArray(panelState.pickerOpponents)
                    ? panelState.pickerOpponents
                    : [];
                const showPicker = !enemy && (panelState.status === 'pick'
                    || panelState.status === 'loading'
                    || pickerOpponents.length > 0
                    || panelState.pinned);
                const atPower = normalizeCounterList(panelState.counters?.atPower);
                const maxBeat = normalizeCounterList(panelState.counters?.maxBeat);
                const simOptions = Array.isArray(panelState.simOptions) ? panelState.simOptions : [];
                const simMatches = simOptions
                    .map(simOptionAsMatch)
                    .filter(Boolean)
                    .slice(0, SIMLAB_LIST_LIMIT);

                // Resolve selection before painting rows so highlight is correct.
                if (!isTitanEnemy) {
                    const listed = [
                        ...simMatches.map((m) => selectionKey(m, 'simlab')),
                        ...atPower.slice(0, COUNTER_LIST_LIMIT).map((m) => selectionKey(m, 'power')),
                        ...maxBeat.slice(0, COUNTER_LIST_LIMIT).map((m) => selectionKey(m, 'max')),
                    ];
                    if (panelState.selected && !listed.includes(panelState.selected.key)) {
                        clearSelection();
                    }
                    if (!panelState.selected) {
                        let autoMatch = null;
                        let autoSource = null;
                        if (simMatches[0]) {
                            autoMatch = simMatches[0];
                            autoSource = 'simlab';
                        } else if (atPower[0]) {
                            autoMatch = atPower[0];
                            autoSource = 'power';
                        } else if (maxBeat[0]) {
                            autoMatch = maxBeat[0];
                            autoSource = 'max';
                        }
                        if (autoMatch && autoSource) {
                            panelState.selected = {
                                match: autoMatch,
                                source: autoSource,
                                key: selectionKey(autoMatch, autoSource),
                            };
                            bindSimBestFromHistory(panelState.selected.key, autoMatch, autoSource);
                        }
                    } else if (panelState.selected) {
                        bindSimBestFromHistory(
                            panelState.selected.key,
                            panelState.selected.match,
                            panelState.selected.source
                        );
                    }
                } else if (panelState.selected || panelState.simBest) {
                    panelState.selected = null;
                    panelState.simBest = null;
                }

                const signature = [
                    panelState.mode,
                    panelState.status,
                    panelState.pinned ? 1 : 0,
                    panelState.message || '',
                    enemy?.comboKey || '',
                    enemy?.userId || '',
                    enemy?.levelId ?? '',
                    panelState.selected?.key || '',
                    panelState.simBest?.key || '',
                    panelState.simBest?.winRate ?? '',
                    pickerOpponents.map((o) => o.userId).join(';'),
                    simOptions.map((o) => `${o.simId}:${o.winRate}`).join(';'),
                    panelState.attacking ? 1 : 0,
                    panelState.simming ? 1 : 0,
                    panelState.training ? 1 : 0,
                    isTitanEnemy ? 1 : 0,
                    panelState.selectedTitanAttackId || '',
                    (panelState.titanAttackTeams || []).map((t) => t.id).join(','),
                    panelState.titanLabBest?.fusion?.winRate ?? '',
                    panelState.titanLabBest?.team?.winRate ?? '',
                    panelState.titanCounterBest?.winRate ?? '',
                    Object.entries(panelState.titanDemoResults || {}).map(([k, v]) => `${k}:${v?.winRate}`).join(';'),
                    panelState.selectedTitanCounterKey || '',
                    (panelState.titanSavedCounters?.mine || []).map((row) => `${row.attackKey}:${row.winRate}`).join(';'),
                    (panelState.titanSavedCounters?.max || []).map((row) => `${row.attackKey}:${row.winRate}`).join(';'),
                    atPower.map((m) => selectionKey(m, 'power')).join(';'),
                    maxBeat.map((m) => selectionKey(m, 'max')).join(';'),
                ].join('|');
                if (!force && signature === lastRenderSignature) return;
                lastRenderSignature = signature;

                panelTitle.textContent = isTitanEnemy
                    ? 'Counter · AoC Titans'
                    : (isCd ? 'Counter · Domination' : 'Counter Suggest');
                panelNote.textContent = showPicker && !enemy
                    ? 'Pick a defense · or open Arena gather / CD attack'
                    : (isTitanEnemy ? 'My counters · Max counters · 90%+' : 'Select · Attack · Sim / Train');
                enemyLabel.textContent = enemy
                    ? (isTitanEnemy
                        ? `vs ${enemy.name || enemy.userId}${enemy.levelId != null ? ` @${enemy.levelId}` : ''} · ${enemy.titans.map((id) => resolveTitanName(id, cheats, lib)).join(', ')}`
                        : `vs ${enemy.name || enemy.userId}${enemy.levelId != null ? ` @${enemy.levelId}` : ''} · ${enemy.heroes.map(heroName).join(', ')}`)
                    : (isCd
                        ? 'Loading Clan Domination enemy…'
                        : (showPicker
                            ? 'No live target — pick a top-arena defense below'
                            : 'Enemy lineup not readable yet'));

                statusEl.textContent = panelState.message || (
                    panelState.status === 'loading' ? 'Checking database…'
                        : panelState.status === 'pick' ? 'Pick an opponent'
                            : panelState.status === 'attacking' ? 'Attacking…'
                                : panelState.status === 'simming' ? 'SimLab running…'
                                    : panelState.status === 'training'
                                        ? (isTitanEnemy ? 'Titan demo running…' : 'Training this defense…')
                                        : panelState.status === 'bridge_error' ? 'Bridge/DB unavailable'
                                            : ''
                );

                pickerListEl.innerHTML = '';
                if (showPicker) {
                    pickerSection.hidden = false;
                    pickerCount.textContent = pickerOpponents.length
                        ? `${pickerOpponents.length}`
                        : (panelState.status === 'loading' ? '…' : '');
                    if (!pickerOpponents.length) {
                        const empty = document.createElement('div');
                        empty.className = 'empty';
                        empty.textContent = panelState.status === 'loading'
                            ? 'Loading arena top opponents…'
                            : (panelState.message || 'No opponents loaded');
                        pickerListEl.appendChild(empty);
                    } else {
                        for (const opp of pickerOpponents) {
                            const btn = document.createElement('button');
                            btn.type = 'button';
                            btn.className = 'picker-row';
                            const lineup = (opp.heroNames || (opp.heroes || []).map(heroName)).join(', ');
                            const petBit = opp.pet ? ` +${heroName(opp.pet)}` : '';
                            btn.innerHTML = `
                                <div class="picker-main">${escapePanelText(`${opp.name || opp.userId}${petBit}`)}<br>${escapePanelText(lineup)}</div>
                                <div class="picker-meta">#${escapePanelText(String(opp.place ?? opp.index ?? '?'))}</div>
                            `;
                            btn.title = `Load counters for ${opp.name || opp.userId}`;
                            btn.addEventListener('click', () => selectPickerOpponent(opp));
                            pickerListEl.appendChild(btn);
                        }
                    }
                } else {
                    pickerSection.hidden = true;
                }

                const showCounterSections = !!enemy;
                powerSection.hidden = !showCounterSections;
                maxSection.hidden = !showCounterSections || (!isTitanEnemy);
                attackBar.hidden = !showCounterSections;

                simLabListEl.innerHTML = '';
                if (showCounterSections && !isTitanEnemy && simMatches.length) {
                    simSection.hidden = false;
                    simSectionCount.textContent = `${simMatches.length} saved`;
                    for (const match of simMatches) {
                        simLabListEl.appendChild(renderRow(match, 'simlab'));
                    }
                } else {
                    simSection.hidden = true;
                }

                maxBeatEl.innerHTML = '';
                if (isTitanEnemy && maxSectionTitle) {
                    const maxCounters = maxTitanCounterEntries();
                    maxSectionTitle.innerHTML = `Max counters <span class="count" id="maxBeatCount">${maxCounters.length}</span>`;
                    if (!maxCounters.length) {
                        const empty = document.createElement('div');
                        empty.className = 'empty';
                        empty.textContent = panelState.status === 'loading'
                            ? 'Loading max counters…'
                            : 'No 90%+ max counters yet';
                        maxBeatEl.appendChild(empty);
                    } else {
                        for (const entry of maxCounters) {
                            maxBeatEl.appendChild(renderTitanCounterRow(entry));
                        }
                    }
                } else {
                    maxBeatCount.textContent = maxBeat.length ? `${Math.min(maxBeat.length, COUNTER_LIST_LIMIT)}` : '';
                    if (showCounterSections && !maxBeat.length) {
                        const empty = document.createElement('div');
                        empty.className = 'empty';
                        empty.textContent = panelState.status === 'bridge_error'
                            ? 'Bridge/DB unavailable'
                            : 'No max-upgrade counter found';
                        maxBeatEl.appendChild(empty);
                    } else if (showCounterSections) {
                        for (const match of maxBeat.slice(0, COUNTER_LIST_LIMIT)) {
                            maxBeatEl.appendChild(renderRow(match, 'max'));
                        }
                    }
                }

                atPowerEl.innerHTML = '';
                if (isTitanEnemy && powerSectionTitle) {
                    const mine = myTitanCounterEntries();
                    powerSectionTitle.innerHTML = `My counters <span class="count" id="atPowerCount">${mine.length}</span>`;
                    if (!mine.length) {
                        const empty = document.createElement('div');
                        empty.className = 'empty';
                        empty.textContent = panelState.status === 'loading'
                            ? 'Loading your counters…'
                            : 'No 90%+ counters at your power yet';
                        atPowerEl.appendChild(empty);
                    } else {
                        for (const entry of mine) {
                            atPowerEl.appendChild(renderTitanCounterRow(entry));
                        }
                    }
                } else {
                    if (powerSectionTitle) {
                        powerSectionTitle.innerHTML = `My power <span class="count" id="atPowerCount"></span>`;
                    }
                    const liveAtPowerCount = shadow.getElementById('atPowerCount');
                    if (liveAtPowerCount) {
                        liveAtPowerCount.textContent = atPower.length
                            ? `${Math.min(atPower.length, COUNTER_LIST_LIMIT)}`
                            : '';
                    }
                    if (showCounterSections && !atPower.length) {
                        const empty = document.createElement('div');
                        empty.className = 'empty';
                        empty.textContent = panelState.status === 'bridge_error'
                            ? 'Bridge/DB unavailable'
                            : 'No at-power wins found';
                        atPowerEl.appendChild(empty);
                    } else if (showCounterSections) {
                        for (const match of atPower.slice(0, COUNTER_LIST_LIMIT)) {
                            atPowerEl.appendChild(renderRow(match, 'power'));
                        }
                    }
                }

                const selected = panelState.selected;
                const titanCombo = isTitanEnemy ? resolveSelectedTitanCombo() : null;
                const canAttack = isTitanEnemy
                    ? !!(titanCombo && enemy?.userId && !isBusy())
                    : !!(selected?.match && enemy?.userId && !isBusy());
                if (selected?.match) {
                    const simBest = panelState.simBest?.key === selected.key ? panelState.simBest : null;
                    const isSimSel = selected.source === 'simlab';
                    const goldSelHtml = isSimSel ? goldSimBadgeHtml(selected.match) : null;
                    const goldMaxSel = isSimSel && isGoldSimMax(selected.match);
                    const sourceLabel = selected.source === 'max'
                        ? 'Max power'
                        : (goldMaxSel
                            ? 'Gold SimMax'
                            : (goldSelHtml ? 'Gold SimLab' : (isSimSel ? 'SimLab' : 'My power')));
                    const selBadgeHtml = goldSelHtml
                        || (isSimSel ? '<span class="sim-badge">SimLab</span>' : '<span></span>');
                    selectedCard.className = 'selected-card';
                    selectedCard.innerHTML = `
                        <div class="selected-label">${escapePanelText(sourceLabel)}</div>
                        <div class="selected-main">${lineupNamesHtml(selected.match, simBest)}</div>
                        <div class="row-meta">
                            ${selBadgeHtml}
                            <span class="row-rate">${winRateText(selected.match, simBest)}${selected.source === 'max' ? ' max' : ''}</span>
                        </div>
                    `;
                    attackBtn.textContent = panelState.attacking ? 'Attacking…' : 'Attack';
                } else if (isTitanEnemy) {
                    const atkPick = titanCombo || resolveTitanAttackForPanel();
                    const liveId = `aoc-live-${enemy.userId}`;
                    const live = atkPick
                        ? panelState.titanDemoResults[titanDemoResultKey(atkPick.id, liveId)]
                        : null;
                    selectedCard.className = 'selected-card';
                    const fusionBest = panelState.titanLabBest?.fusion;
                    const teamBest = panelState.titanLabBest?.team;
                    const counterBest = panelState.titanCounterBest;
                    const labBits = [
                        counterBest ? `Best ${counterBest.winRate.toFixed(0)}% ${counterBest.label || ''}` : '',
                        fusionBest ? `Fusion ${fusionBest.winRate.toFixed(0)}%` : '',
                        teamBest ? `Teams ${teamBest.winRate.toFixed(0)}% (${teamBest.teamLabel || ''})` : '',
                    ].filter(Boolean).join(' · ');
                    selectedCard.innerHTML = atkPick
                        ? (live
                            ? `<div class="selected-label">${escapePanelText(atkPick.label)}</div><div class="selected-main">${live.winRate.toFixed(0)}% demo · ${live.wins}W/${live.losses}L${labBits ? ` · ${escapePanelText(labBits)}` : ''}</div>`
                            : `<div class="selected-label">${escapePanelText(atkPick.label)}</div><div class="selected-main">${escapePanelText(formatTitanLineup(atkPick.titans, (id) => resolveTitanName(id, cheats, lib)))}${labBits ? ` · ${escapePanelText(labBits)}` : ''}</div>`)
                        : '<div class="selected-label">AoC titans</div><div class="selected-main">Set Guild War / CoW / ToE team in-game</div>';
                    attackBtn.textContent = 'Attack';
                } else {
                    selectedCard.className = 'selected-card empty-sel';
                    selectedCard.textContent = 'Select a lineup';
                    attackBtn.textContent = 'Attack';
                }
                attackBtn.disabled = !canAttack;

                const atkPick = isTitanEnemy ? resolveTitanAttackForPanel() : null;
                const canTrain = isTitanEnemy
                    ? !!(hasTitanRivalId(enemy) && Array.isArray(enemy.titans) && enemy.titans.length === 5)
                    : !!(enemy?.userId && Array.isArray(enemy.heroes) && enemy.heroes.length === 5);
                if (panelState.training) {
                    trainHint.textContent = isTitanEnemy ? 'Titan demo…' : 'Training…';
                } else if (!canTrain) {
                    trainHint.textContent = isTitanEnemy
                        ? (atkPick
                            ? 'Optional: pick attack team above · Train also tests meta presets'
                            : 'Set a 5-titan ToE / Guild War / CoW team in-game (meta presets always tested)')
                        : '';
                } else if (isTitanEnemy) {
                    trainHint.textContent = `Train: max→max until ${CONSTANTS.DEFAULT_TARGET_WIN_RATE}%, then your power vs max until ${CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE}%`;
                } else if (needsTrainingData()) {
                    trainHint.textContent = panelState.counters?.reason === 'opponent_not_found'
                        ? 'No DB data — Train to gather'
                        : 'No stored beat — Train recommended';
                } else {
                    trainHint.textContent = '';
                }
                trainBtn.textContent = panelState.training
                    ? '…'
                    : (isTitanEnemy ? 'Train' : 'Train');
                trainBtn.title = isTitanEnemy
                    ? `Max vs max first (${CONSTANTS.DEFAULT_TARGET_WIN_RATE}%+), then your power vs max (${CONSTANTS.DEFAULT_USER_TEAM_TARGET_WIN_RATE}%+). Miss the power bar and the next max lineup is tested.`
                    : 'Run Arena Training on this defense (demo battles)';
                trainBtn.disabled = !canTrain || panelState.training || (isBusy() && !panelState.training);
                if (titanLabBox) titanLabBox.hidden = !isTitanEnemy || !showCounterSections;
                if (fusionLabBtn) {
                    fusionLabBtn.disabled = !canTrain || panelState.training || (isBusy() && !panelState.training);
                    fusionLabBtn.textContent = panelState.training ? '…' : 'Fusion lab';
                }
                if (teamLabBtn) {
                    teamLabBtn.disabled = !canTrain || panelState.training || (isBusy() && !panelState.training);
                    teamLabBtn.textContent = panelState.training ? '…' : 'Team lab';
                }
                if (openTitanViewBtn) {
                    openTitanViewBtn.hidden = !isTitanEnemy || !showCounterSections;
                }
            }

            return { render, place, destroy() { host.remove(); } };
        }

        async function resolveCurrentTesterUserId() {
            try {
                const response = await Send({
                    calls: [{ name: 'userGetInfo', args: {}, ident: 'userGetInfo' }],
                });
                const userInfo = response.results?.find((r) => r.ident === 'userGetInfo')?.result?.response || {};
                const userId = userInfo?.userId ?? userInfo?.id ?? null;
                return {
                    userId: userId != null ? String(userId) : null,
                    userInfo,
                };
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] userGetInfo failed:`, error);
                return { userId: null, userInfo: {} };
            }
        }

        async function fetchTeamSupport() {
            const response = await Send({
                calls: [
                    { name: 'teamGetAll', args: {}, ident: 'teamGetAll' },
                    { name: 'teamGetFavor', args: {}, ident: 'teamGetFavor' },
                    { name: 'team_getBanners', args: {}, ident: 'team_getBanners' },
                    { name: 'heroGetAll', args: {}, ident: 'heroGetAll' },
                    { name: 'userGetInfo', args: {}, ident: 'userGetInfo' },
                ],
            });
            const get = (ident) => response.results?.find((r) => r.ident === ident)?.result?.response || {};
            const rawHeroes = get('heroGetAll');
            const heroes = Array.isArray(rawHeroes) ? rawHeroes : Object.values(rawHeroes || {});
            return {
                teams: get('teamGetAll'),
                favor: get('teamGetFavor'),
                teamBanners: get('team_getBanners'),
                heroes,
                userInfo: get('userGetInfo'),
            };
        }

        function petPowerFromHeroes(heroes, petId) {
            const id = Number(petId);
            const row = (Array.isArray(heroes) ? heroes : []).find((hero) => Number(hero?.id) === id);
            return Number(row?.power || row?.sumPower || 0);
        }

        function listOwnedPetRecords(heroes = []) {
            return (Array.isArray(heroes) ? heroes : [])
                .filter((hero) => {
                    const id = Number(hero?.id);
                    return Number.isFinite(id) && id >= 6000 && id < 7000;
                })
                .sort((a, b) => Number(b?.power || b?.sumPower || 0) - Number(a?.power || a?.sumPower || 0));
        }

        function listOwnedPets(heroes = [], preferredPet = null, favorMaps = {}, limit = SIMLAB_MAX_PETS) {
            const owned = listOwnedPetRecords(heroes).map((hero) => Number(hero.id));
            const ordered = [];
            const seen = new Set();
            const push = (id) => {
                const pet = Number(id);
                if (!Number.isFinite(pet) || pet < 6000 || pet >= 7000 || seen.has(pet)) return;
                seen.add(pet);
                ordered.push(pet);
            };
            push(preferredPet);
            // Favor map values are also owned pets even if heroGetAll shape is odd.
            for (const map of Object.values(favorMaps || {})) {
                if (!map || typeof map !== 'object') continue;
                for (const petId of Object.values(map)) push(petId);
            }
            for (const id of owned) push(id);
            if (!ordered.length) push(CONSTANTS.DEFAULT_PET_ID);

            if (!(limit > 0) || ordered.length <= limit) return ordered;

            const preferred = Number(preferredPet);
            const rest = ordered
                .filter((id) => id !== preferred)
                .sort((a, b) => petPowerFromHeroes(heroes, b) - petPowerFromHeroes(heroes, a));
            const capped = [];
            if (Number.isFinite(preferred) && preferred >= 6000) capped.push(preferred);
            for (const id of rest) {
                if (capped.length >= limit) break;
                capped.push(id);
            }
            return capped;
        }

        function favorHeroIdsForPet(petLibEntry) {
            if (!petLibEntry) return [];
            const raw = petLibEntry.favorHeroes;
            if (Array.isArray(raw)) {
                return raw.map(Number).filter((id) => id > 0 && id < 6000);
            }
            if (raw && typeof raw === 'object') {
                return Object.values(raw).map(Number).filter((id) => id > 0 && id < 6000);
            }
            return [];
        }

        function canPetFavorHero(petId, heroId, petLib = {}) {
            const entry = petLib[petId] || petLib[String(petId)];
            const heroes = favorHeroIdsForPet(entry);
            // Missing lib entry: allow (game may still accept); empty favorHeroes means universal.
            if (!entry) return true;
            if (!heroes.length) return true;
            return heroes.includes(Number(heroId));
        }

        /**
         * Build hero→favor-pet map from owned pets that can favor each hero.
         * Prefers current arena/CD favor when still owned + compatible; otherwise strongest unused pet.
         * `heroOrder` / `preservePetOrder` enable shuffle variants for SimLab.
         */
        function buildSimLabFavor(heroIds, ownedPetIds, {
            heroes = [],
            existingFavor = {},
            petLib = null,
            heroOrder = null,
            preservePetOrder = false,
            skipExisting = false,
        } = {}) {
            const libPets = petLib || (typeof lib?.getData === 'function' ? (lib.getData('pet') || {}) : {});
            const favor = {};
            const used = new Set();
            const heroList = (Array.isArray(heroOrder) && heroOrder.length
                ? heroOrder
                : heroIds
            ).map(Number).filter((id) => id > 0 && id < 6000);

            let petsRanked = [...new Set((ownedPetIds || []).map(Number).filter((id) => id >= 6000 && id < 7000))];
            if (!preservePetOrder) {
                petsRanked.sort((a, b) => petPowerFromHeroes(heroes, b) - petPowerFromHeroes(heroes, a));
            }

            for (const heroId of heroList) {
                const key = String(heroId);
                if (!skipExisting) {
                    const existing = Number(existingFavor[key] ?? existingFavor[heroId]);
                    if (Number.isFinite(existing) && existing >= 6000
                        && petsRanked.includes(existing)
                        && !used.has(existing)
                        && canPetFavorHero(existing, heroId, libPets)) {
                        favor[key] = existing;
                        used.add(existing);
                        continue;
                    }
                }
                const match = petsRanked.find((petId) => (
                    !used.has(petId) && canPetFavorHero(petId, heroId, libPets)
                ));
                if (match) {
                    favor[key] = match;
                    used.add(match);
                }
            }
            return favor;
        }

        /** Distinct favor maps via hero-order / pet-order shuffles (compatible pets only). */
        function buildSimLabFavorVariants(heroIds, ownedPetIds, opts = {}, limit = SIMLAB_FAVOR_VARIANT_LIMIT) {
            const heroes = (Array.isArray(heroIds) ? heroIds : [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000);
            const petsPower = [...new Set((ownedPetIds || []).map(Number).filter((id) => id >= 6000 && id < 7000))]
                .sort((a, b) => (
                    petPowerFromHeroes(opts.heroes || [], b) - petPowerFromHeroes(opts.heroes || [], a)
                ));
            const variants = [];
            const seen = new Set();
            const favorKey = (favor) => heroes.map((id) => `${id}:${favor[String(id)] || 0}`).join('|');
            const push = (favor) => {
                if (!favor || typeof favor !== 'object') return;
                if (Object.keys(favor).length < Math.min(heroes.length, 1)) return;
                const key = favorKey(favor);
                if (seen.has(key)) return;
                seen.add(key);
                variants.push(favor);
            };

            push(buildSimLabFavor(heroes, petsPower, opts));
            push(buildSimLabFavor(heroes, petsPower, { ...opts, skipExisting: true }));

            for (let rot = 1; rot < heroes.length && variants.length < limit; rot++) {
                const order = heroes.slice(rot).concat(heroes.slice(0, rot));
                push(buildSimLabFavor(heroes, petsPower, {
                    ...opts,
                    heroOrder: order,
                    skipExisting: true,
                }));
            }

            for (let rot = 1; rot < petsPower.length && variants.length < limit; rot++) {
                const petOrder = petsPower.slice(rot).concat(petsPower.slice(0, rot));
                push(buildSimLabFavor(heroes, petOrder, {
                    ...opts,
                    preservePetOrder: true,
                    skipExisting: true,
                }));
            }

            push(buildSimLabFavor(heroes, [...petsPower].reverse(), {
                ...opts,
                preservePetOrder: true,
                skipExisting: true,
            }));

            return variants.slice(0, Math.max(1, limit));
        }

        function shuffleInPlace(list) {
            const arr = Array.isArray(list) ? list : [];
            for (let i = arr.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                const tmp = arr[i];
                arr[i] = arr[j];
                arr[j] = tmp;
            }
            return arr;
        }

        function listPetsThatCanFavorHero(heroId, petLib = {}) {
            const pets = [];
            for (const key of Object.keys(petLib || {})) {
                const petId = Number(key);
                if (!(petId >= 6000 && petId < 7000)) continue;
                if (canPetFavorHero(petId, heroId, petLib)) pets.push(petId);
            }
            return pets;
        }

        /**
         * Random max-defence patronage: unique pets, only when canPetFavorHero allows.
         * Used when gather/list omit favorPetId so SimLab still models patronage.
         */
        function buildRandomDefenceFavor(heroIds, petLib = null, existingFavor = {}) {
            const libPets = petLib || (typeof lib?.getData === 'function' ? (lib.getData('pet') || {}) : {});
            const favor = normalizeFavorMap(existingFavor);
            const used = new Set(Object.values(favor).map(Number).filter((id) => id >= 6000));
            const heroes = shuffleInPlace(
                (Array.isArray(heroIds) ? heroIds : [])
                    .map(Number)
                    .filter((id) => id > 0 && id < 6000)
            );

            for (const heroId of heroes) {
                const key = String(heroId);
                if (favor[key] != null) continue;
                const candidates = shuffleInPlace(
                    listPetsThatCanFavorHero(heroId, libPets).filter((id) => !used.has(id))
                );
                if (!candidates.length) continue;
                favor[key] = candidates[0];
                used.add(candidates[0]);
            }
            return favor;
        }

        /** Red+6 pattern IDs: 12, 24, 36, … (one per pattern type). */
        function listRedPlus6PatternIds() {
            const ids = [];
            for (let type = 1; type <= SIMLAB_PATTERN_TYPE_COUNT; type++) {
                ids.push(type * 12);
            }
            return ids;
        }

        /** Push a pattern id to Red+6 of its type: 1–12→12, 13–24→24, … */
        function maxBannerStoneId(id) {
            const n = Number(id);
            if (!Number.isFinite(n) || n <= 0) return null;
            return Math.ceil(n / 12) * 12;
        }

        /** Max each filled defender slot to Red+6 while keeping type + slot index. */
        function maxOutBannerStones(slots) {
            const normalized = normalizeBannerStones(slots);
            const out = {};
            for (const [key, value] of Object.entries(normalized)) {
                const maxed = maxBannerStoneId(value);
                if (maxed != null) out[key] = maxed;
            }
            return out;
        }

        function combinationsOf(items, k) {
            const list = Array.isArray(items) ? items : [];
            const out = [];
            if (k <= 0 || list.length < k) return out;
            const picked = [];
            const walk = (start) => {
                if (picked.length === k) {
                    out.push(picked.slice());
                    return;
                }
                for (let i = start; i < list.length; i++) {
                    picked.push(list[i]);
                    walk(i + 1);
                    picked.pop();
                }
            };
            walk(0);
            return out;
        }

        /** Unordered Red+6 triples → slot map {1,2,3}. Order does not matter. */
        function listRedPlus6SlotCombos(limit = SIMLAB_MAX_SLOT_COMBOS) {
            const ids = listRedPlus6PatternIds();
            let triples = combinationsOf(ids, 3);
            if (limit > 0 && triples.length > limit) {
                triples = triples.slice(0, limit);
            }
            return triples.map((triple) => ({
                1: triple[0],
                2: triple[1],
                3: triple[2],
            }));
        }

        function listOwnedBannerLoadouts(userInfo, preferredBanner = null) {
            const loadouts = [];
            const seen = new Set();
            const push = (bannerId, stones) => {
                const banner = Number(bannerId);
                if (!Number.isFinite(banner) || banner <= 0 || seen.has(banner)) return;
                seen.add(banner);
                let bannerStones = normalizeBannerStones(stones);
                if (!hasBannerStones(bannerStones)) {
                    bannerStones = resolveAttackBannerStonesFromClient(banner);
                }
                if (!hasBannerStones(bannerStones) && userInfo) {
                    bannerStones = resolveAttackBannerStones(userInfo, banner);
                }
                loadouts.push({ banner, bannerStones });
            };

            push(preferredBanner, null);

            const banners = Array.isArray(userInfo?.banners) ? userInfo.banners : [];
            for (const entry of banners) {
                if (entry == null) continue;
                if (typeof entry === 'number' || typeof entry === 'string') {
                    push(entry, null);
                    continue;
                }
                if (typeof entry === 'object') {
                    push(entry.id ?? entry.bannerId ?? entry.banner, entry.slots || entry.bannerStones);
                }
            }

            if (userInfo?.banner != null) {
                if (typeof userInfo.banner === 'object') {
                    push(userInfo.banner.id ?? userInfo.banner.bannerId, userInfo.banner.slots);
                } else if (Array.isArray(userInfo.banner)) {
                    userInfo.banner.forEach((id) => push(id, null));
                } else {
                    push(userInfo.banner, null);
                }
            }

            try {
                const data = findPlayerBannerData();
                const map = data
                    ? Object.values(data).find((value) => classNameOf(value) === INT_MAP_CLASS)
                    : null;
                const backing = getIntMapBacking(map);
                if (backing) {
                    for (const [key, entry] of Object.entries(backing)) {
                        push(key, slotsFromPlayerBannerEntry(entry));
                    }
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] listOwnedBannerLoadouts client scan failed:`, error);
            }

            return loadouts;
        }

        /**
         * SimLab flag candidates.
         * max→max (`allFlags`): every war flag 1…SIMLAB_BANNER_ID_MAX.
         * power→max: owned flags only.
         * Owned loadouts keep their slots; filled-in flags reuse fallbackStones.
         */
        function listSimLabBannerLoadouts(
            userInfo,
            preferredBanner = null,
            fallbackStones = {},
            { allFlags = false } = {}
        ) {
            const owned = listOwnedBannerLoadouts(userInfo, preferredBanner);
            if (!allFlags) return owned;

            const byId = new Map(owned.map((entry) => [Number(entry.banner), entry]));
            const stonesFallback = hasBannerStones(fallbackStones)
                ? normalizeBannerStones(fallbackStones)
                : (owned.find((entry) => hasBannerStones(entry.bannerStones))?.bannerStones || {});
            const loadouts = [];
            for (let id = 1; id <= SIMLAB_BANNER_ID_MAX; id++) {
                const existing = byId.get(id);
                if (existing) {
                    loadouts.push(existing);
                    continue;
                }
                loadouts.push({
                    banner: id,
                    bannerStones: { ...stonesFallback },
                });
            }
            return loadouts;
        }

        function resolveBannerIdFromTeamBanners(teamBanners, mode = 'arena') {
            if (!teamBanners || typeof teamBanners !== 'object') return null;
            const keys = mode === 'clanDomination'
                ? ['clan_pvp_hero', 'arena', 'clan_domination_def', 'clan_global_pvp']
                : ['arena', 'clan_pvp_hero'];
            for (const key of keys) {
                const value = teamBanners[key];
                if (value == null) continue;
                if (typeof value === 'number' || typeof value === 'string') {
                    const id = Number(value);
                    if (Number.isFinite(id) && id > 0) return id;
                }
                if (Array.isArray(value)) {
                    const id = Number(value[0]);
                    if (Number.isFinite(id) && id > 0) return id;
                }
            }
            return null;
        }

        function resolveBanner(userInfo, teamBanners = null, mode = 'arena') {
            const fromTeams = resolveBannerIdFromTeamBanners(teamBanners, mode);
            if (fromTeams != null) return fromTeams;
            if (userInfo?.banner != null) {
                return Array.isArray(userInfo.banner) ? Number(userInfo.banner[0]) || 1 : Number(userInfo.banner) || 1;
            }
            return 1;
        }

        function resolveAttackBannerStones(userInfo, bannerId) {
            if (userInfo && typeof userInfo === 'object') {
                if (hasBannerStones(userInfo.bannerStones)) {
                    return normalizeBannerStones(userInfo.bannerStones);
                }
                const banners = Array.isArray(userInfo.banners) ? userInfo.banners : null;
                if (banners?.[0]?.slots) {
                    const fromList = normalizeBannerStones(banners[0].slots);
                    if (hasBannerStones(fromList)) return fromList;
                }
                if (userInfo.banner && typeof userInfo.banner === 'object' && userInfo.banner.slots) {
                    const fromBanner = normalizeBannerStones(userInfo.banner.slots);
                    if (hasBannerStones(fromBanner)) return fromBanner;
                }
            }
            return resolveAttackBannerStonesFromClient(bannerId);
        }

        /**
         * Walk a battle replay side (defenders/attackers) for heroId → favorPetId.
         * arenaFindEnemies / gather BattleTeam omit patronage; real fights store it here.
         */
        function extractFavorFromBattleReplaySide(side) {
            const favor = {};
            const heroes = [];
            if (!side || typeof side !== 'object') return { favor, heroes };

            const seen = new Set();
            const walk = (value, depth) => {
                if (!value || typeof value !== 'object' || depth > 12) return;
                if (seen.has(value) || seen.size > 2000) return;
                seen.add(value);

                const type = value.type != null ? String(value.type) : '';
                const id = Number(value.id ?? value.heroId);
                if (
                    (type === 'hero' || (type === '' && id > 0 && id < 6000 && value.favorPetId !== undefined))
                    && Number.isFinite(id)
                    && id > 0
                    && id < 6000
                ) {
                    heroes.push(id);
                    const petId = Number(value.favorPetId);
                    if (Number.isFinite(petId) && petId >= 6000 && petId < 7000) {
                        favor[String(id)] = petId;
                    }
                }

                const children = Array.isArray(value) ? value : Object.values(value);
                for (const child of children) walk(child, depth + 1);
            };
            walk(side, 0);
            return { favor, heroes: [...new Set(heroes)] };
        }

        function scoreHeroOverlap(candidateHeroIds, targetHeroIds) {
            const target = new Set((targetHeroIds || []).map(Number).filter((id) => id > 0 && id < 6000));
            if (!target.size) return 0;
            let hits = 0;
            for (const id of candidateHeroIds || []) {
                if (target.has(Number(id))) hits += 1;
            }
            return hits;
        }

        /**
         * Arena list/gather never include enemy favorPetId. Recover patronage from our
         * recent arena (then grand) battle replays where we attacked this opponent.
         */
        async function fetchEnemyFavorFromBattleLog(enemyUserId, heroIds = [], myUserId = null) {
            if (enemyUserId == null) return {};
            const target = String(enemyUserId);
            const me = myUserId != null ? String(myUserId) : null;
            const wantedHeroes = (heroIds || []).map(Number).filter((id) => id > 0 && id < 6000);

            const collectFromType = async (battleType) => {
                try {
                    const response = await Send({
                        calls: [{
                            name: 'battleGetByType',
                            args: { type: battleType, limit: 50, offset: 0 },
                            context: { actionTs: Date.now() },
                            ident: 'battleGetByType',
                        }],
                    });
                    if (response?.error) return [];
                    const body = response.results?.find((r) => r.ident === 'battleGetByType')?.result?.response
                        || response.results?.[0]?.result?.response
                        || {};
                    const replays = Array.isArray(body?.replays)
                        ? body.replays
                        : Object.values(body?.replays || {});
                    const candidates = [];
                    for (const replay of replays) {
                        if (!replay || typeof replay !== 'object') continue;
                        const userId = replay.userId != null ? String(replay.userId) : '';
                        const typeId = replay.typeId != null ? String(replay.typeId) : '';
                        // Our attack on them: userId=us, typeId=enemy → defenders are their arena defense.
                        const weAttacked = (me && userId === me && typeId === target)
                            || (!me && typeId === target && userId !== target);
                        if (!weAttacked) continue;

                        const extracted = extractFavorFromBattleReplaySide(replay.defenders);
                        if (!Object.keys(extracted.favor).length) continue;
                        const overlap = scoreHeroOverlap(extracted.heroes, wantedHeroes);
                        candidates.push({
                            favor: extracted.favor,
                            overlap,
                            favorCount: Object.keys(extracted.favor).length,
                            startTime: Number(replay.startTime) || 0,
                        });
                    }
                    return candidates;
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] battleGetByType(${battleType}) favor lookup failed:`, error);
                    return [];
                }
            };

            const candidates = [
                ...(await collectFromType('arena')),
                ...(await collectFromType('grand')),
            ];
            if (!candidates.length) return {};

            candidates.sort((a, b) => {
                if (b.overlap !== a.overlap) return b.overlap - a.overlap;
                if (b.favorCount !== a.favorCount) return b.favorCount - a.favorCount;
                return b.startTime - a.startTime;
            });

            const best = candidates[0];
            if (wantedHeroes.length && best.overlap < Math.min(3, wantedHeroes.length)) {
                console.warn(
                    `[${EXTENSION_NAME}] battle-log favor for ${target} weak lineup match`
                    + ` (${best.overlap}/${wantedHeroes.length}) — using newest attack anyway`
                );
            }
            console.log(`[${EXTENSION_NAME}] battle-log defence favor for ${target}:`, best.favor, {
                overlap: best.overlap,
                favorCount: best.favorCount,
            });
            return best.favor;
        }

        async function fetchEnemyDefenceExtras(enemyUserId, options = {}) {
            const empty = { favor: {}, bannerStones: {}, banner: null, name: null, place: null, power: null };
            if (enemyUserId == null) return empty;
            const heroIds = Array.isArray(options.heroIds) ? options.heroIds : [];
            const myUserId = options.myUserId != null ? String(options.myUserId) : null;
            let extras = { ...empty };
            try {
                const response = await Send({
                    calls: [{
                        name: 'arenaFindEnemies',
                        args: {},
                        context: { actionTs: Date.now() },
                        ident: 'arenaFindEnemies',
                    }],
                });
                const list = response.results?.find((r) => r.ident === 'arenaFindEnemies')?.result?.response
                    || response.results?.[0]?.result?.response
                    || [];
                const target = String(enemyUserId);
                const entry = (Array.isArray(list) ? list : []).find((row) => {
                    const id = row?.userId ?? row?.user?.id ?? row?.id;
                    return id != null && String(id) === target;
                });
                if (entry) {
                    const bannerEntry = Array.isArray(entry.banners) ? entry.banners[0] : null;
                    const banner = bannerEntry?.id != null
                        ? Number(bannerEntry.id)
                        : (entry.banner != null ? Number(entry.banner) : null);
                    extras = {
                        favor: extractFavorFromEnemyEntry(entry),
                        bannerStones: normalizeBannerStones(bannerEntry?.slots || entry.bannerStones),
                        banner: Number.isFinite(banner) && banner > 0 ? banner : null,
                        name: entry.user?.name || entry.name || null,
                        place: entry.place ?? null,
                        power: entry.power ?? null,
                    };
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] arenaFindEnemies for SimLab failed:`, error);
            }

            // arenaFindEnemies heroes are id/level/color/star only — recover favor from fight logs.
            if (!Object.keys(extras.favor || {}).length) {
                extras.favor = await fetchEnemyFavorFromBattleLog(enemyUserId, heroIds, myUserId);
            }
            return extras;
        }

        async function fetchCounters(comboKey, testerUserId) {
            const params = new URLSearchParams({
                comboKey,
                minWinRate: String(MIN_WIN_RATE),
                maxAgeDays: String(MAX_AGE_DAYS),
            });
            if (testerUserId) params.set('testerUserId', String(testerUserId));

            const res = await fetch(`${BRIDGE_URL}/training/counters?${params}`);
            if (!res.ok) {
                throw new Error(`Bridge HTTP ${res.status}`);
            }
            const data = await res.json();
            if (!data?.ok && data?.reason === 'missing_combo_key') {
                throw new Error('Missing combo key');
            }
            return data;
        }

        /** Prior SimLab loadouts for this defense combo (current power, may be multiple). */
        async function fetchSimLabOptionsForCombo(comboKey, testerUserId) {
            if (!comboKey) return [];
            const params = new URLSearchParams({
                comboKey,
                maxAgeDays: String(MAX_AGE_DAYS),
                limit: String(SIMLAB_LIST_LIMIT),
            });
            if (testerUserId) params.set('testerUserId', String(testerUserId));
            try {
                const res = await fetch(`${BRIDGE_URL}/training/simlab?${params}`);
                if (!res.ok) return [];
                const data = await res.json();
                if (!data?.ok) return [];
                const list = Array.isArray(data.options) && data.options.length
                    ? data.options
                    : (data.best ? [data.best] : []);
                return list;
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] SimLab history lookup failed:`, error);
                return [];
            }
        }

        /**
         * Real arenaAttack battles carry defender favorPetId (list/gather do not).
         * Pull patronage + optional pet/banner from the first battle in the response.
         */
        function extractDefenceFromArenaAttackResponse(responseBody) {
            const battles = Array.isArray(responseBody?.battles)
                ? responseBody.battles
                : (responseBody?.battle ? [responseBody.battle] : []);
            const battle = battles[0] || null;
            if (!battle) {
                return { favor: {}, heroes: [], pet: 0, banner: 0, bannerStones: {} };
            }

            const fromDefenders = extractFavorFromBattleReplaySide(battle.defenders);
            let pet = 0;
            const seen = new Set();
            const walkPet = (value, depth) => {
                if (!value || typeof value !== 'object' || depth > 10 || pet) return;
                if (seen.has(value) || seen.size > 1500) return;
                seen.add(value);
                const id = Number(value.id);
                if (value.type === 'pet' && id >= 6000 && id < 7000) {
                    pet = id;
                    return;
                }
                const children = Array.isArray(value) ? value : Object.values(value);
                for (const child of children) walkPet(child, depth + 1);
            };
            walkPet(battle.defenders, 0);

            const bannerObj = battle.effects?.defendersBanner
                || battle.defendersBanner
                || battle.effects?.defenderBanner
                || null;
            const banner = Number(bannerObj?.id) || 0;
            const bannerStones = normalizeBannerStones(bannerObj?.slots || {});

            return {
                favor: fromDefenders.favor || {},
                heroes: fromDefenders.heroes || [],
                pet: pet || 0,
                banner,
                bannerStones,
            };
        }

        function titanElementFromId(titanId) {
            const id = Number(titanId);
            if (id >= 4050) return 'distortion';
            if (id >= 4040) return 'light';
            if (id >= 4030) return 'dark';
            if (id >= 4020) return 'earth';
            if (id >= 4010) return 'fire';
            return 'water';
        }

        function titanLineupKey(titanIds) {
            return (Array.isArray(titanIds) ? titanIds : [])
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN && id < TITAN_ID_MAX + 1000)
                .sort((a, b) => a - b)
                .join(',');
        }

        function hwdailyCountersForEnemy(enemyTitans) {
            const counts = {};
            for (const id of enemyTitans || []) {
                const element = titanElementFromId(id);
                counts[element] = (counts[element] || 0) + 1;
            }
            const dominant = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
            const answer = {
                water: 'earth',
                fire: 'water',
                earth: 'fire',
                dark: 'light',
                light: 'dark',
                distortion: 'water',
            }[dominant];
            const scored = HWDAILY_TITAN_COUNTER_LIST.map((preset, index) => {
                const totems = (preset.totems || []).map((totem) => String(totem).toLowerCase());
                const titanHits = (preset.titans || [])
                    .filter((id) => answer && titanElementFromId(id) === answer).length;
                const totemHits = answer ? totems.filter((totem) => totem === answer).length : 0;
                return { preset, index, score: totemHits * 3 + titanHits };
            });
            scored.sort((a, b) => b.score - a.score || a.index - b.index);
            return scored.slice(0, TITAN_HWDLIST_LIMIT).map((row) => row.preset);
        }

        async function fetchTitanSavedCounters(enemy) {
            if (!enemy?.comboKey) return { mine: [], max: [], bestByAttack: {} };
            const { userId } = await resolveCurrentTesterUserId();
            const params = new URLSearchParams({ comboKey: enemy.comboKey });
            if (userId) params.set('testerUserId', String(userId));
            const res = await fetch(`${BRIDGE_URL}/training/titan/counters?${params}`);
            if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
            const data = await res.json();
            if (!data?.ok) throw new Error(data?.reason || 'Titan counters unavailable');
            return {
                mine: Array.isArray(data.mine) ? data.mine : [],
                max: Array.isArray(data.max) ? data.max : [],
                bestByAttack: data.bestByAttack && typeof data.bestByAttack === 'object'
                    ? data.bestByAttack
                    : {},
            };
        }

        async function loadCountersForEnemy(enemy) {
            if (!enemy?.comboKey) return;
            if (isTitanConquestEnemy(enemy)) {
                lastComboKey = enemy.comboKey;
                panelState.status = 'loading';
                panelState.message = 'Loading titan counters…';
                panelState.counters = { atPower: [], maxBeat: [] };
                panelState.simOptions = [];
                clearSelection();
                panelController?.render();
                try {
                    const [attackContext, saved] = await Promise.all([
                        training.loadOwnedTitans({ preferClanPvpTitan: preferClanPvpTitanForPanel() }),
                        fetchTitanSavedCounters(enemy).catch((error) => {
                            console.warn(`[${EXTENSION_NAME}] titan counter fetch failed:`, error);
                            return { mine: [], max: [], bestByAttack: {} };
                        }),
                    ]);
                    if (lastComboKey !== enemy.comboKey) return;
                    panelState.titanAttackContext = attackContext;
                    panelState.titanAttackTeams = attackContext?.attackTeams || [];
                    panelState.titanSavedCounters = saved;
                    ensureDefaultTitanAttackSelection();
                    const mineCount = (saved.mine || []).filter((row) => (
                        row?.winRate != null && Number(row.winRate) >= 90
                        && !String(row.powerMode || '').startsWith('max')
                    )).length;
                    const maxCount = (saved.max || []).filter((row) => (
                        row?.winRate != null && Number(row.winRate) >= 90
                    )).length;
                    panelState.status = 'ready';
                    panelState.message = `My counters ${mineCount} · Max counters ${maxCount}`;
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] titan team load failed:`, error);
                    panelState.titanAttackTeams = [];
                    panelState.titanAttackContext = null;
                    panelState.titanSavedCounters = { mine: [], max: [], bestByAttack: {} };
                    panelState.status = 'error';
                    panelState.message = error?.message || String(error);
                }
                panelController?.render();
                return;
            }
            const requestKey = enemy.comboKey;
            if (fetchInFlight && lastComboKey === requestKey) return fetchInFlight;

            lastComboKey = requestKey;
            lastFetchAt = Date.now();
            panelState.status = 'loading';
            panelState.message = 'Checking database…';
            clearSimHistory();
            clearSelection();
            panelController?.render();

            fetchInFlight = (async () => {
                try {
                    const { userId } = await resolveCurrentTesterUserId();
                    const [counters, simRawList] = await Promise.all([
                        fetchCounters(enemy.comboKey, userId),
                        fetchSimLabOptionsForCombo(enemy.comboKey, userId),
                    ]);
                    if (lastComboKey !== requestKey) return;
                    panelState.counters = counters;
                    panelState.simOptions = (Array.isArray(simRawList) ? simRawList : [])
                        .map((row) => simLabBestToLoadout(row))
                        .filter(Boolean);
                    panelState.status = 'ready';
                    const simBits = panelState.simOptions.length
                        ? ` · SimLab ${panelState.simOptions.length}`
                        : '';
                    panelState.message = counters.opponentName
                        ? `DB: ${counters.opponentName}${simBits}`
                        : (counters.reason === 'opponent_not_found'
                            ? (panelState.simOptions.length
                                ? `SimLab history${simBits}`
                                : 'No training data for this defense')
                            : (simBits ? simBits.replace(/^ · /, '') : ''));
                    console.log(`[${EXTENSION_NAME}] counters + SimLab options`, {
                        comboKey: enemy.comboKey,
                        atPower: normalizeCounterList(counters?.atPower).length,
                        maxBeat: normalizeCounterList(counters?.maxBeat).length,
                        simOptions: panelState.simOptions,
                    });
                } catch (error) {
                    if (lastComboKey !== requestKey) return;
                    console.warn(`[${EXTENSION_NAME}] counters fetch failed:`, error);
                    panelState.counters = { atPower: [], maxBeat: [] };
                    panelState.simOptions = [];
                    panelState.status = 'bridge_error';
                    panelState.message = 'Bridge/DB unavailable';
                } finally {
                    fetchInFlight = null;
                    panelController?.render();
                }
            })();

            return fetchInFlight;
        }

        function stopTrainStatusPolling() {
            if (trainStatusTimer) {
                clearInterval(trainStatusTimer);
                trainStatusTimer = null;
            }
        }

        function startTrainStatusPolling() {
            stopTrainStatusPolling();
            trainStatusTimer = setInterval(() => {
                if (!panelState.training) {
                    stopTrainStatusPolling();
                    return;
                }
                try {
                    const status = training?.getStatus?.();
                    if (status?.message) {
                        panelState.message = `Train: ${status.message}`;
                        panelController?.render();
                    }
                } catch {
                    // ignore status poll errors
                }
            }, 800);
        }

        async function buildOpponentOverrideForTraining(enemy) {
            let favor = normalizeFavorMap(enemy.favor);
            let banner = Number(enemy.banner) || 1;
            let bannerStones = hasBannerStones(enemy.bannerStones)
                ? normalizeBannerStones(enemy.bannerStones)
                : {};
            let name = enemy.name || null;
            let place = enemy.place ?? null;
            let power = enemy.power ?? null;
            const isCd = enemy.mode === 'clanDomination' || panelState.mode === 'clanDomination';

            if (!isCd) {
                const { userId: myUserId } = await resolveCurrentTesterUserId();
                const extras = await fetchEnemyDefenceExtras(enemy.userId, {
                    heroIds: enemy.heroes || [],
                    myUserId,
                });
                favor = {
                    ...favor,
                    ...normalizeFavorMap(extras.favor),
                };
                if (extras.banner) banner = extras.banner;
                if (hasBannerStones(extras.bannerStones)) {
                    bannerStones = normalizeBannerStones(extras.bannerStones);
                }
                name = extras.name || name;
                place = extras.place ?? place;
                power = extras.power ?? power;
            }

            return {
                userId: enemy.userId,
                user: { name: name || String(enemy.userId) },
                heroes: (enemy.heroes || []).map(Number).filter((id) => id > 0 && id < 6000),
                pet: Number(enemy.pet) || 0,
                banner,
                favor,
                bannerStones,
                place,
                power,
                source: isCd ? 'counter-suggest-clanDomination' : 'counter-suggest-gather',
            };
        }

        function buildTitanDefenseEntryFromEnemy(enemy) {
            const bot = enemy?.isBot === true || Number(enemy?.userId) < 0;
            const name = enemy?.name && !String(enemy.name).startsWith('LIB_')
                ? String(enemy.name).trim()
                : '';
            return {
                id: `aoc-live-${enemy.userId}`,
                userId: enemy?.userId != null ? String(enemy.userId) : null,
                label: name || (bot ? 'Computer' : `AoC @${enemy.userId}`),
                titans: enemy.titans,
                note: name,
                totems: [],
            };
        }

        async function onTitanFusionLabClick() {
            if (panelState.training || isBusy()) return;
            const enemy = panelState.enemy;
            if (!isTitanConquestEnemy(enemy)) throw new Error('Not an AoC titan target');
            const attackPick = resolveTitanAttackForPanel();
            if (!attackPick) throw new Error('Select an attack team first');
            if (typeof training?.runTitanFusionLab !== 'function') {
                throw new Error('Titan fusion lab API missing');
            }
            panelState.training = true;
            panelState.status = 'training';
            panelState.message = 'Fusion lab max→max…';
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: titan fusion lab…`, true);
            try {
                const payload = await training.runTitanFusionLab(buildTitanDefenseEntryFromEnemy(enemy), {
                    attackContext: panelState.titanAttackContext,
                    attackTitans: attackPick.titans,
                    attackTeamId: attackPick.id,
                    mechanic: attackPick.mechanic,
                    preferClanPvpTitan: true,
                });
                panelState.titanLabBest = { ...panelState.titanLabBest, fusion: payload.best };
                const best = payload.best;
                panelState.message = best
                    ? `Fusion lab: ${best.winRate.toFixed(0)}% · ${best.fusionLabel || 'best combo'} (${payload.combosTested} tested)`
                    : `Fusion lab: no combos (${payload.combosTested} tested)`;
                panelState.status = 'done';
                console.log(`[${EXTENSION_NAME}] Titan fusion lab:`, payload);
            } finally {
                panelState.training = false;
                panelController?.render();
            }
        }

        async function onTitanTeamLabClick() {
            if (panelState.training || isBusy()) return;
            const enemy = panelState.enemy;
            if (!isTitanConquestEnemy(enemy)) throw new Error('Not an AoC titan target');
            if (typeof training?.runTitanTeamLab !== 'function') {
                throw new Error('Titan team lab API missing');
            }
            panelState.training = true;
            panelState.status = 'training';
            panelState.message = 'Team lab power→max…';
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: titan team lab…`, true);
            try {
                const payload = await training.runTitanTeamLab(buildTitanDefenseEntryFromEnemy(enemy), {
                    attackContext: panelState.titanAttackContext,
                    attackTeams: panelState.titanAttackTeams,
                    preferClanPvpTitan: true,
                });
                panelState.titanLabBest = { ...panelState.titanLabBest, team: payload.best };
                const best = payload.best;
                panelState.message = best
                    ? `Team lab: ${best.winRate.toFixed(0)}% · ${best.teamLabel} (${payload.teamsTested} teams)`
                    : `Team lab: no teams (${payload.teamsTested} tested)`;
                panelState.status = 'done';
                console.log(`[${EXTENSION_NAME}] Titan team lab:`, payload);
            } finally {
                panelState.training = false;
                panelController?.render();
            }
        }

        async function runLiveTitanCounterDemo(entry) {
            if (panelState.training || isBusy()) return;
            const enemy = panelState.enemy;
            if (!isTitanConquestEnemy(enemy) || enemy.titans?.length !== 5) {
                throw new Error('Open a titan gather defense first');
            }
            if (!Array.isArray(entry?.titans) || entry.titans.length !== 5) {
                throw new Error('Counter needs 5 titans');
            }
            if (typeof training?.runTitanDemoVsDefense !== 'function') {
                throw new Error('Titan demo training API missing');
            }
            const defenseEntry = buildTitanDefenseEntryFromEnemy(enemy);
            panelState.training = true;
            panelState.status = 'training';
            panelState.message = `Demo: ${entry.label || 'counter'} vs ${enemy.name || enemy.userId}…`;
            panelController?.render();
            try {
                const result = await training.runTitanDemoVsDefense(defenseEntry, {
                    preferClanPvpTitan: true,
                    attackContext: panelState.titanAttackContext,
                    attackTitans: entry.titans,
                    attackTeamId: entry.id,
                    attackLabel: entry.label,
                    mechanic: entry.mechanic || TITAN_DEMO_MECHANIC,
                    attackMaxUpgrade: entry.attackMaxUpgrade === true,
                    simulationsPerCombo: DEFAULT_TITAN_DEMO_SIMULATIONS,
                });
                const key = titanDemoResultKey(entry.id, defenseEntry.id);
                panelState.titanDemoResults[key] = result;
                panelState.message = `${entry.label || 'Counter'}: ${result.winRate.toFixed(0)}% (${result.wins}W/${result.losses}L)`;
                panelState.status = 'done';
                try {
                    panelState.titanSavedCounters = await fetchTitanSavedCounters(enemy);
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] titan counter refresh failed:`, error);
                }
                return result;
            } finally {
                panelState.training = false;
                panelController?.render(true);
            }
        }

        async function runTitanDemoFromPanel(defenseEntry, options = {}) {
            if (panelState.training) return;
            if (isBusy()) return;
            if (typeof training?.runTitanDemoVsDefense !== 'function') {
                throw new Error('Titan demo training API missing');
            }

            panelState.training = true;
            panelState.status = 'training';
            panelState.message = `Titan demo: ${defenseEntry.label || defenseEntry.id}…`;
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: titan demo…`, true);

            try {
                const attackPick = resolveTitanAttackForPanel();
                if (!attackPick) {
                    throw new Error('Set Guild War, CoW, or Titan Arena team (5 titans) in-game first');
                }
                const result = await training.runTitanDemoVsDefense(defenseEntry, {
                    preferClanPvpTitan: true,
                    attackContext: panelState.titanAttackContext,
                    attackTitans: attackPick.titans,
                    attackTeamId: attackPick.id,
                    mechanic: attackPick.mechanic,
                    simulationsPerCombo: options.simulationsPerCombo || DEFAULT_TITAN_DEMO_SIMULATIONS,
                    ...options,
                });
                const defenseKey = defenseEntry.id || `aoc-live-${panelState.enemy?.userId || 'unknown'}`;
                const key = titanDemoResultKey(attackPick.id, defenseKey);
                panelState.titanDemoResults[key] = result;
                panelState.message = `${defenseEntry.label || key}: ${result.winRate.toFixed(0)}% (${result.wins}W/${result.losses}L)`;
                panelState.status = 'done';
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: titan demo ${result.winRate.toFixed(0)}% vs ${defenseEntry.label || key}`,
                    true
                );
                console.log(`[${EXTENSION_NAME}] Titan demo result:`, result);
                return result;
            } finally {
                panelState.training = false;
                panelController?.render();
            }
        }

        async function onTitanCounterTrainClick() {
            if (panelState.training) return;
            if (isBusy()) {
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: finish or stop SimLab / Attack before Train`,
                    false
                );
                return;
            }
            const enemy = panelState.enemy;
            if (!isTitanConquestEnemy(enemy)) throw new Error('Not an AoC titan target');
            if (!Array.isArray(enemy.titans) || enemy.titans.length !== 5) {
                throw new Error('AoC titan defense incomplete');
            }
            if (!hasTitanRivalId(enemy)) {
                throw new Error('ToE rival id missing — reopen the titan gather popup');
            }
            if (typeof training?.runTitanCounterSuggestTrain !== 'function') {
                throw new Error('Titan counter train API missing');
            }
            training?.resetStopRequest?.();
            if (!panelState.titanAttackTeams?.length || !panelState.titanAttackContext) {
                const attackContext = await training.loadOwnedTitans({
                    preferClanPvpTitan: preferClanPvpTitanForPanel(),
                });
                panelState.titanAttackContext = attackContext;
                panelState.titanAttackTeams = attackContext?.attackTeams || [];
                ensureDefaultTitanAttackSelection();
            }
            const attackPick = resolveTitanAttackForPanel();
            panelState.training = true;
            panelState.status = 'training';
            panelState.message = `Titan train: max→max, then your power vs max (${TITAN_COUNTER_TRAIN_SIMS} sims)…`;
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: titan counter train…`, true);
            try {
                const payload = await training.runTitanCounterSuggestTrain(
                    buildTitanDefenseEntryFromEnemy(enemy),
                    {
                        attackContext: panelState.titanAttackContext,
                        attackTeamId: attackPick?.id,
                        preferClanPvpTitan: preferClanPvpTitanForPanel(),
                        onProgress: (ev) => {
                            const rate = Number(ev.winRate);
                            const rateText = Number.isFinite(rate)
                                ? ` → ${rate.toFixed(0)}% (${ev.wins}W/${ev.losses}L)`
                                : '';
                            if (ev.phase === 'max-running') {
                                panelState.message = `Max→max ${ev.index}/${ev.total}: ${ev.label}…`;
                            } else if (ev.phase === 'max-cached') {
                                panelState.message = `Cached max ${Number(ev.winRate).toFixed(0)}% · your power ${ev.index}/${ev.total}: ${ev.label}…`;
                            } else if (ev.phase === 'max-done') {
                                panelState.message = `Max→max ${ev.index}/${ev.total}: ${ev.label}${rateText}`;
                            } else if (ev.phase === 'power-running') {
                                panelState.message = `Your power vs max ${ev.index}/${ev.total}: ${ev.label}…`;
                            } else if (ev.phase === 'power-done') {
                                panelState.message = `Your power vs max ${ev.index}/${ev.total}: ${ev.label}${rateText}`;
                            } else {
                                panelState.message = `Train ${ev.index}/${ev.total}: ${ev.label}${rateText}`;
                            }
                            panelController?.render();
                        },
                    }
                );
                panelState.titanCounterBest = payload.best;
                const best = payload.best;
                panelState.message = payload.userTargetMet && best
                    ? `Your power ${best.winRate.toFixed(0)}% · ${best.label} (max ${Number(best.maxWinRate ?? payload.bestMax?.winRate ?? 0).toFixed(0)}%)`
                    : (best
                        ? `Stopped: best ${best.phase === 'power' ? 'power' : 'max'} ${best.winRate.toFixed(0)}% · ${best.label} · ${payload.stoppedReason}`
                        : `No titan counter tested (${payload.stoppedReason || 'empty'})`);
                panelState.status = 'done';
                if (best?.candidateId && best.kind === 'team') {
                    panelState.selectedTitanAttackId = best.candidateId;
                }
                try {
                    panelState.titanSavedCounters = await fetchTitanSavedCounters(enemy);
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] titan counter refresh failed:`, error);
                }
                console.log(`[${EXTENSION_NAME}] Titan counter train:`, payload);
            } finally {
                panelState.training = false;
                panelController?.render();
            }
        }

        async function onTrainClick() {
            if (panelState.training) return;
            if (isBusy()) {
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: finish or stop SimLab / Attack before Train`,
                    false
                );
                return;
            }
            const enemy = panelState.enemy;

            if (isTitanConquestEnemy(enemy)) {
                await onTitanCounterTrainClick();
                return;
            }

            if (!enemy?.userId) throw new Error('Enemy userId missing');

            if (!Array.isArray(enemy.heroes) || enemy.heroes.length !== 5) {
                throw new Error('Enemy lineup incomplete');
            }

            if (typeof training?.run !== 'function') {
                throw new Error('Arena Training API missing — cannot train');
            }

            panelState.training = true;
            panelState.status = 'training';
            panelState.message = 'Train: starting Arena Training…';
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: training defense…`, true);
            startTrainStatusPolling();

            try {
                const opponentOverride = await buildOpponentOverrideForTraining(enemy);
                if (opponentOverride.heroes.length !== 5) {
                    throw new Error('Enemy needs 5 heroes to train');
                }

                console.log(`[${EXTENSION_NAME}] Train start`, {
                    userId: opponentOverride.userId,
                    heroes: opponentOverride.heroes,
                    pet: opponentOverride.pet,
                    banner: opponentOverride.banner,
                    source: opponentOverride.source,
                });

                const summary = await training.run({
                    label: opponentOverride.source,
                    opponentOverride,
                    opponentUserId: opponentOverride.userId,
                    saveToBridge: true,
                    skipCachedOpponents: false,
                    searchUntilTarget: true,
                    includeUserTeamTest: true,
                });

                console.log(`[${EXTENSION_NAME}] Train finished:`, summary);
                panelState.message = 'Train finished — refreshing counters…';
                panelController?.render();
                await loadCountersForEnemy(enemy);
                if (needsTrainingData()) {
                    panelState.message = 'Train finished — still no beatable counter stored';
                } else if (!panelState.message) {
                    panelState.message = 'Train finished';
                }
                panelState.status = 'ready';
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: training finished`,
                    false
                );
            } finally {
                panelState.training = false;
                stopTrainStatusPolling();
                panelController?.render();
            }
        }

        async function onSimLabClick(match, source, options = {}) {
            if (isBusy() && !options.forceWhileBusy) return;
            const enemy = panelState.enemy;
            if (!enemy?.userId) throw new Error('Enemy userId missing');

            if (typeof training?.simulateMatchup !== 'function') {
                throw new Error('Arena Training API missing — cannot SimLab');
            }

            const heroes = (match?.myHeroIds || []).map(Number).filter((id) => id > 0 && id < 6000);
            const basePet = Number(match?.myPet);
            if (heroes.length !== 5) throw new Error('Suggested lineup needs 5 heroes');
            if (!Number.isFinite(basePet) || basePet < 6000) throw new Error('Suggested lineup needs a pet');

            // power row → account ATK vs max DEF; max row → max ATK vs max DEF
            const attackMaxUpgrade = source === 'max';
            const powerLabel = attackMaxUpgrade ? 'max→max' : 'power→max';
            const simLabGroupId = `simlab_group_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const defenceOverride = options.defenceOverride && typeof options.defenceOverride === 'object'
                ? options.defenceOverride
                : null;
            training?.resetStopRequest?.();
            panelState.simming = true;
            panelState.attacking = false;
            panelState.status = 'simming';
            panelState.visible = true;
            panelState.message = options.reason
                ? `SimLab ${powerLabel} (${options.reason}): pet sweep…`
                : `SimLab ${powerLabel}: pet sweep…`;
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: SimLab ${powerLabel}…`, true);

            try {
                const support = await fetchTeamSupport();
                const isCd = enemy.mode === 'clanDomination' || panelState.mode === 'clanDomination';
                const favorMaps = support.favor && typeof support.favor === 'object' ? support.favor : {};
                const existingFavor = favorMaps.arena || favorMaps.clan_pvp_hero || {};
                const pets = listOwnedPets(support.heroes, basePet, favorMaps, SIMLAB_MAX_PETS);
                const petLib = typeof lib?.getData === 'function' ? (lib.getData('pet') || {}) : {};
                const baseBanner = resolveBanner(
                    support.userInfo,
                    support.teamBanners,
                    isCd ? 'clanDomination' : 'arena'
                );
                const baseBannerStones = resolveAttackBannerStones(support.userInfo, baseBanner);

                let defenceFavor = normalizeFavorMap(enemy.favor);
                let defenceBanner = enemy.banner || 1;
                let defenceBannerStones = hasBannerStones(enemy.bannerStones)
                    ? normalizeBannerStones(enemy.bannerStones)
                    : {};
                let defenceName = null;
                let defencePlace = null;
                let defencePower = enemy.power ?? null;

                // Attack-response override wins — real defender favorPetId from arenaAttack.
                if (defenceOverride) {
                    defenceFavor = {
                        ...defenceFavor,
                        ...normalizeFavorMap(defenceOverride.favor),
                    };
                    if (defenceOverride.banner) defenceBanner = Number(defenceOverride.banner) || defenceBanner;
                    if (hasBannerStones(defenceOverride.bannerStones)) {
                        defenceBannerStones = normalizeBannerStones(defenceOverride.bannerStones);
                    }
                    if (defenceOverride.pet) {
                        // keep enemy.pet unless override provides one
                    }
                    defenceName = defenceOverride.name || defenceName;
                    defencePlace = defenceOverride.place ?? defencePlace;
                    defencePower = defenceOverride.power ?? defencePower;
                } else if (!isCd) {
                    const myUserId = support.userInfo?.userId ?? support.userInfo?.id ?? null;
                    const defenceExtras = await fetchEnemyDefenceExtras(enemy.userId, {
                        heroIds: enemy.heroes || [],
                        myUserId,
                    });
                    // Prefer arenaFindEnemies / battle-log favors; keep gather favors as fallback.
                    defenceFavor = {
                        ...defenceFavor,
                        ...normalizeFavorMap(defenceExtras.favor),
                    };
                    if (defenceExtras.banner) defenceBanner = defenceExtras.banner;
                    if (hasBannerStones(defenceExtras.bannerStones)) {
                        defenceBannerStones = normalizeBannerStones(defenceExtras.bannerStones);
                    }
                    defenceName = defenceExtras.name;
                    defencePlace = defenceExtras.place;
                    defencePower = defenceExtras.power ?? defencePower;
                }

                const defencePet = Number(defenceOverride?.pet) > 0
                    ? Number(defenceOverride.pet)
                    : (Number(enemy.pet) || 0);

                const defenceHeroIds = (enemy.heroes || [])
                    .map(Number)
                    .filter((id) => id > 0 && id < 6000);
                const knownFavorCount = Object.keys(defenceFavor).length;
                // Max DEF demos always apply patronage — fill missing favors with compatible random pets.
                if (knownFavorCount < defenceHeroIds.length) {
                    defenceFavor = buildRandomDefenceFavor(defenceHeroIds, petLib, defenceFavor);
                    console.log(`[${EXTENSION_NAME}] SimLab defence favor filled randomly:`, defenceFavor, {
                        knownBefore: knownFavorCount,
                        filled: Object.keys(defenceFavor).length,
                        fromAttack: !!defenceOverride,
                    });
                } else {
                    console.log(`[${EXTENSION_NAME}] SimLab defence favor:`, defenceFavor, {
                        fromAttack: !!defenceOverride,
                    });
                }

                if (Object.keys(defenceFavor).length && panelState.enemy) {
                    panelState.enemy = {
                        ...panelState.enemy,
                        favor: defenceFavor,
                        banner: defenceBanner,
                        bannerStones: defenceBannerStones,
                        pet: defencePet || panelState.enemy.pet,
                    };
                }
                if (!Object.keys(defenceFavor).length) {
                    console.warn(
                        `[${EXTENSION_NAME}] SimLab defence favor still empty for enemy ${enemy.userId}`
                        + ' — pet lib had no compatible favor pets for these heroes'
                    );
                }

                // Max DEF: push each filled flag slot to Red+6 of its type (1–12→12, …).
                if (hasBannerStones(defenceBannerStones)) {
                    const beforeSlots = { ...defenceBannerStones };
                    defenceBannerStones = maxOutBannerStones(defenceBannerStones);
                    console.log(`[${EXTENSION_NAME}] SimLab defence slots maxed to Red+6:`, {
                        before: beforeSlots,
                        after: defenceBannerStones,
                    });
                    if (panelState.enemy) {
                        panelState.enemy = {
                            ...panelState.enemy,
                            bannerStones: defenceBannerStones,
                        };
                    }
                }

                if (!hasBannerStones(baseBannerStones)) {
                    console.warn(`[${EXTENSION_NAME}] SimLab attack bannerStones empty for banner ${baseBanner}`);
                }
                if (!hasBannerStones(defenceBannerStones)) {
                    console.warn(`[${EXTENSION_NAME}] SimLab defence bannerStones empty for enemy ${enemy.userId}`);
                }

                const opponentTeam = {
                    userId: enemy.userId,
                    name: defenceName,
                    heroes: enemy.heroes,
                    pet: defencePet || enemy.pet,
                    banner: defenceBanner,
                    favor: defenceFavor,
                    bannerStones: defenceBannerStones,
                    place: defencePlace,
                    power: defencePower,
                    source: isCd
                        ? 'simlab-clanDomination'
                        : (defenceOverride ? 'simlab-after-attack' : 'simlab-gather'),
                };

                const runOne = async (pet, banner, bannerStones, favorMap, phaseLabel) => {
                    if (trainingStopRequested()) {
                        return null;
                    }
                    const petName = petLabel(pet);
                    const favorCount = favorMap && typeof favorMap === 'object'
                        ? Object.keys(favorMap).length
                        : 0;
                    panelState.message = `SimLab ${powerLabel} ${phaseLabel}: ${petName} · B${banner} · favor ${favorCount}`;
                    panelController?.render();
                    HWHFuncs.setProgress?.(
                        `${EXTENSION_NAME}: SimLab ${powerLabel} ${phaseLabel} · ${petName}`,
                        true
                    );
                    const summary = await training.simulateMatchup({
                        label: isCd
                            ? (attackMaxUpgrade ? 'simlab-counter-cd-max' : 'simlab-counter-cd')
                            : (attackMaxUpgrade ? 'simlab-counter-max' : 'simlab-counter'),
                        maxUpgrade: attackMaxUpgrade,
                        simulationsPerCombo: SIMLAB_SIMULATIONS,
                        saveToBridge: true,
                        simLabGroupId,
                        simLabPhase: phaseLabel,
                        myTeam: {
                            heroes,
                            pet,
                            banner,
                            favor: favorMap || {},
                            bannerStones: bannerStones || {},
                            heroNames: match?.myHeroNames,
                        },
                        opponentTeam,
                    });
                    const winRate = Number(summary?.winRate) || 0;
                    return {
                        pet,
                        banner,
                        bannerStones: bannerStones || {},
                        favor: favorMap || {},
                        wins: Number(summary?.wins) || 0,
                        losses: Number(summary?.losses) || 0,
                        winRate,
                        summary,
                        phaseLabel,
                        maxUpgrade: attackMaxUpgrade,
                    };
                };

                let best = null;
                const consider = (result) => {
                    if (!result) return;
                    if (!best || result.winRate > best.winRate) best = result;
                };

                // 1) Pet sweep (empty favor, base flag/slots) → highest win-rate pet
                console.log(`[${EXTENSION_NAME}] SimLab ${powerLabel} pet sweep`, {
                    pets,
                    basePet,
                    ownedPetRows: listOwnedPetRecords(support.heroes).length,
                });
                let bestPet = basePet;
                let bestPetResult = null;
                for (let i = 0; i < pets.length; i++) {
                    if (trainingStopRequested()) break;
                    const pet = pets[i];
                    const result = await runOne(
                        pet,
                        baseBanner,
                        baseBannerStones,
                        {},
                        `pet ${i + 1}/${pets.length}`
                    );
                    consider(result);
                    if (!bestPetResult || result.winRate > bestPetResult.winRate) {
                        bestPetResult = result;
                        bestPet = pet;
                    }
                }

                // 2) Flag sweep with locked best pet (still no favor).
                // max→max: all 11 war flags; power→max: owned only.
                const banners = listSimLabBannerLoadouts(
                    support.userInfo,
                    baseBanner,
                    baseBannerStones,
                    { allFlags: attackMaxUpgrade }
                );
                const flagsToRun = banners.filter(
                    (loadout) => Number(loadout.banner) !== Number(baseBanner)
                );
                console.log(`[${EXTENSION_NAME}] SimLab ${powerLabel} flag sweep`, {
                    count: banners.length,
                    allFlags: attackMaxUpgrade,
                    banners: banners.map((b) => b.banner),
                    skipBase: baseBanner,
                    remaining: flagsToRun.length,
                    pet: bestPet,
                });
                let bestBanner = Number(bestPetResult?.banner) || baseBanner;
                let bestBannerStones = bestPetResult?.bannerStones || baseBannerStones;
                let bestFlagWinRate = Number(bestPetResult?.winRate) || -1;
                for (let i = 0; i < flagsToRun.length; i++) {
                    if (trainingStopRequested()) break;
                    const loadout = flagsToRun[i];
                    // Pet phase already covered base flag + bestPet.
                    const result = await runOne(
                        bestPet,
                        loadout.banner,
                        loadout.bannerStones,
                        {},
                        `flag ${i + 1}/${flagsToRun.length}`
                    );
                    consider(result);
                    if (result.winRate > bestFlagWinRate) {
                        bestFlagWinRate = result.winRate;
                        bestBanner = loadout.banner;
                        bestBannerStones = loadout.bannerStones || {};
                    }
                }

                // 3) Flag-slot sweep: only Red+6 patterns (12,24,36,…); unordered 3-slot combos
                const slotCombos = listRedPlus6SlotCombos(SIMLAB_MAX_SLOT_COMBOS);
                console.log(`[${EXTENSION_NAME}] SimLab ${powerLabel} Red+6 slot sweep`, {
                    combos: slotCombos.length,
                    pet: bestPet,
                    banner: bestBanner,
                });
                let bestSlotStones = bestBannerStones;
                for (let i = 0; i < slotCombos.length; i++) {
                    if (trainingStopRequested()) break;
                    const stones = slotCombos[i];
                    const result = await runOne(
                        bestPet,
                        bestBanner,
                        stones,
                        {},
                        `slot ${i + 1}/${slotCombos.length}`
                    );
                    consider(result);
                    if (result.winRate >= (best?.winRate || 0)) {
                        bestSlotStones = stones;
                    }
                }
                if (best) {
                    bestSlotStones = best.bannerStones || bestSlotStones;
                    bestBanner = Number(best.banner) || bestBanner;
                    bestPet = Number(best.pet) || bestPet;
                }

                // 4) Favor fill + shuffle (compatible pets only) → pick highest
                const favorOpts = {
                    heroes: support.heroes,
                    existingFavor,
                    petLib,
                };
                let favorVariants = buildSimLabFavorVariants(
                    heroes,
                    pets,
                    favorOpts,
                    SIMLAB_FAVOR_VARIANT_LIMIT
                );
                if (!favorVariants.length) {
                    favorVariants = [buildSimLabFavor(heroes, pets, favorOpts)];
                }
                console.log(`[${EXTENSION_NAME}] SimLab ${powerLabel} favor shuffle`, {
                    variants: favorVariants.length,
                    pet: bestPet,
                    banner: bestBanner,
                    stones: bestSlotStones,
                });
                for (let i = 0; i < favorVariants.length; i++) {
                    if (trainingStopRequested()) break;
                    const favorMap = favorVariants[i] || {};
                    const result = await runOne(
                        bestPet,
                        bestBanner,
                        bestSlotStones,
                        favorMap,
                        `favor ${i + 1}/${favorVariants.length}`
                    );
                    consider(result);
                }

                if (!best) {
                    if (trainingStopRequested()) {
                        panelState.message = 'SimLab stopped';
                        panelState.status = 'ready';
                        HWHFuncs.setProgress?.(`${EXTENSION_NAME}: SimLab stopped`, false);
                        return;
                    }
                    throw new Error('SimLab produced no results');
                }

                const names = Array.isArray(match?.myHeroNames) && match.myHeroNames.length === 5
                    ? match.myHeroNames
                    : heroes.map(heroName);
                const goldSimLab = isGoldSimLabDefense({
                    favor: defenceFavor,
                    banner: defenceBanner,
                    bannerStones: defenceBannerStones,
                    heroIds: enemy.heroes || [],
                });
                const freshOption = {
                    simId: simLabGroupId || `local_${Date.now()}`,
                    heroes,
                    pet: best.pet,
                    banner: best.banner,
                    bannerStones: best.bannerStones,
                    favor: best.favor,
                    winRate: best.winRate,
                    wins: best.wins,
                    losses: best.losses,
                    heroNames: names,
                    maxUpgrade: attackMaxUpgrade,
                    fromHistory: true,
                    goldSimLab,
                    powerMode: powerLabel,
                };
                // Put the fresh result first and drop older same lineup + power mode.
                panelState.simOptions = [
                    freshOption,
                    ...panelState.simOptions.filter((opt) => !(
                        sameHeroSet(opt.heroes, heroes)
                        && Number(opt.pet) === Number(best.pet)
                        && Number(opt.banner || 0) === Number(best.banner || 0)
                        && !!opt.maxUpgrade === !!attackMaxUpgrade
                    )),
                ].slice(0, SIMLAB_LIST_LIMIT);
                const simMatch = simOptionAsMatch(freshOption);
                panelState.selected = {
                    match: simMatch,
                    source: 'simlab',
                    key: selectionKey(simMatch, 'simlab'),
                };
                panelState.simBest = {
                    key: panelState.selected.key,
                    simId: freshOption.simId,
                    heroes,
                    pet: best.pet,
                    banner: best.banner,
                    bannerStones: best.bannerStones,
                    favor: best.favor,
                    winRate: best.winRate,
                    wins: best.wins,
                    losses: best.losses,
                    heroNames: names,
                    fromHistory: true,
                    goldSimLab,
                    maxUpgrade: attackMaxUpgrade,
                    powerMode: powerLabel,
                };

                const assignedFavors = Object.keys(best.favor || {}).length;
                const hitGold = goldSimLab && best.winRate >= GOLD_SIMLAB_WIN_RATE;
                const hitGoldSimMax = hitGold && attackMaxUpgrade;
                const hitTarget = best.winRate >= SIMLAB_TARGET_WIN_RATE;
                const slotBit = hasBannerStones(best.bannerStones)
                    ? ` · slots ${Object.values(best.bannerStones).join('/')}`
                    : '';
                const goldTag = hitGoldSimMax ? 'Gold SimMax' : (hitGold ? 'Gold SimLab' : null);
                const msg = goldTag
                    ? `${goldTag} ${best.wins}W/${best.losses}L (${best.winRate.toFixed(0)}%) · ${petLabel(best.pet)} · B${best.banner}${slotBit} · favor ${assignedFavors}`
                    : (hitTarget
                        ? `SimLab ${powerLabel} OK ${best.wins}W/${best.losses}L (${best.winRate.toFixed(0)}%) · ${petLabel(best.pet)} · B${best.banner}${slotBit} · favor ${assignedFavors}`
                        : `SimLab ${powerLabel} best ${best.wins}W/${best.losses}L (${best.winRate.toFixed(0)}%) · ${petLabel(best.pet)} · B${best.banner}${slotBit} · favor ${assignedFavors} (<${SIMLAB_TARGET_WIN_RATE}%)`);
                panelState.message = msg;
                panelState.status = 'ready';
                HWHFuncs.setProgress?.(`${EXTENSION_NAME}: ${msg}`, false);
                console.log(`[${EXTENSION_NAME}] SimLab finished:`, {
                    source,
                    powerLabel,
                    attackMaxUpgrade,
                    simLabGroupId,
                    petsTried: pets,
                    flagsTried: banners.length,
                    slotCombos: slotCombos.length,
                    favorVariants: favorVariants.length,
                    target: SIMLAB_TARGET_WIN_RATE,
                    best,
                });
            } finally {
                panelState.simming = false;
                panelController?.render();
            }
        }

        function simLabBestToLoadout(best, fallbackMatch = null) {
            if (!best || typeof best !== 'object') return null;
            // Account-power Attack uses current-power SimLab only; max→max stays view/Train.
            if (best.maxUpgrade === true) return null;
            const heroes = (best.myHeroIds || best.heroes || fallbackMatch?.myHeroIds || [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000);
            const pet = Number(best.myPet ?? best.pet ?? fallbackMatch?.myPet);
            if (heroes.length !== 5 || !Number.isFinite(pet) || pet < 6000) return null;
            const simId = best.simId
                || best.groupId
                || best.sessionId
                || fallbackMatch?.simId
                || `${heroes.join(',')}|${pet}|${Number(best.myBanner ?? best.banner) || 0}`;
            const goldSimLab = best.goldSimLab === true
                || isGoldSimLabDefense({
                    favor: best.opponentFavor || {},
                    banner: best.opponentBanner,
                    bannerStones: best.opponentBannerStones || {},
                    heroIds: best.opponentHeroIds || [],
                });
            return {
                simId: String(simId),
                heroes,
                pet,
                banner: Number(best.myBanner ?? best.banner) || 0,
                bannerStones: best.myBannerStones || best.bannerStones || {},
                favor: best.myFavor || best.favor || {},
                winRate: Number(best.winRate) || 0,
                wins: Number(best.wins) || 0,
                losses: Number(best.losses) || 0,
                heroNames: best.myHeroNames || best.heroNames || fallbackMatch?.myHeroNames,
                maxUpgrade: false,
                fromHistory: true,
                goldSimLab,
                powerMode: best.powerMode || 'power→max',
            };
        }

        function normalizeUint32Seed(value) {
            const seed = Number(value);
            if (!Number.isFinite(seed)) return null;
            return seed < 0 ? seed + 4294967296 : seed;
        }

        const TOE_ATTACKER_INPUT = ['auto', 0, 0, 'auto', 0, 0];

        function toeProgressVersion(battle, wave) {
            if (wave?.v != null) return wave.v;
            try {
                const typeKey = String(battle?.type || 'titan_arena');
                const cfg = lib?.data?.battleConfig?.[typeKey]?.config
                    || (typeof lib?.getData === 'function' ? lib.getData('battleConfig')?.[typeKey]?.config : null);
                const fromLib = cfg?.battleVersion ?? cfg?.version;
                if (fromLib != null) return Number(fromLib);
            } catch (_) { /* ignore */ }
            return 305;
        }

        function absorbToeReseed(session, resp) {
            if (!resp) return;
            const seed = normalizeUint32Seed(resp.seed);
            if (seed != null && !session.rs.includes(seed)) session.rs.push(seed);
            if (resp.issueProof) {
                const nextIndex = Number(resp.issueProof.reseedIndex);
                const prevIndex = Number(session.proof?.reseedIndex);
                if (!session.proof || !Number.isFinite(prevIndex) || !Number.isFinite(nextIndex) || nextIndex >= prevIndex) {
                    session.proof = structuredClone(resp.issueProof);
                    if (session.proof.rejectedCount == null) session.proof.rejectedCount = 0;
                }
            }
            session.sawReseed = true;
        }

        function installToeSeedCapture(session) {
            const originalSend = XMLHttpRequest.prototype.send;
            function ahToeReseedXhrSend(body) {
                let saw = false;
                try {
                    const text = typeof body === 'string' ? body : null;
                    const parsed = text ? JSON.parse(text) : null;
                    saw = (parsed?.calls || []).some((call) => call?.name === 'battleSeed_next');
                } catch (_) { /* ignore */ }
                if (saw) {
                    session.sawReseed = true;
                    const xhr = this;
                    const previous = xhr.onreadystatechange;
                    xhr.onreadystatechange = function ahToeReseedStateChange() {
                        if (xhr.readyState === 4) {
                            try {
                                let response = xhr.response;
                                if (typeof response === 'string') response = JSON.parse(response);
                                for (const row of response?.results || []) {
                                    absorbToeReseed(session, row?.result?.response);
                                }
                            } catch (error) {
                                console.warn(`[${EXTENSION_NAME}] ToE reseed capture failed:`, error);
                            }
                        }
                        if (typeof previous === 'function') return previous.apply(this, arguments);
                    };
                }
                return originalSend.apply(this, arguments);
            }
            XMLHttpRequest.prototype.send = ahToeReseedXhrSend;
            return () => {
                if (XMLHttpRequest.prototype.send === ahToeReseedXhrSend) {
                    XMLHttpRequest.prototype.send = originalSend;
                }
            };
        }

        let toeBattleSeedSendDepth = 0;
        let toeBattleSeedSendOriginal = null;
        const toeBattleSeedCaptureSessions = new Set();

        function absorbToeBattleSeedApiResult(session, apiResult) {
            if (!session || !apiResult?.results) return;
            for (const row of apiResult.results) {
                const resp = row?.result?.response;
                if (!resp) continue;
                if (!resp.issueProof && resp.seed == null) continue;
                const seed = normalizeUint32Seed(resp.seed);
                if (seed != null) {
                    session.rs.push(seed);
                }
                if (resp.issueProof) {
                    session.lastProof = structuredClone(resp.issueProof);
                    session.proof = session.lastProof;
                    session.sawReseed = true;
                }
            }
        }

        function installBattleSeedCapture(session) {
            const unsubs = [];
            toeBattleSeedCaptureSessions.add(session);
            unsubs.push(() => toeBattleSeedCaptureSessions.delete(session));

            const Events = window.HWHFuncs?.Events || window.Events || null;
            if (Events?.on) {
                const onSend = async (_xhr, call) => {
                    if (call?.name === 'battleSeed_next') session.sawReseed = true;
                };
                const onResponse = async (_xhr, call) => {
                    if (call?.name !== 'battleSeed_next') return;
                    const resp = call.result?.response;
                    if (!resp) return;
                    absorbToeBattleSeedApiResult(session, { results: [{ result: { response: resp } }] });
                    if (toeLiveReseedReady(session)) {
                        try { window.__ahToeNotifyLiveReseed?.(); } catch (_) { /* ignore */ }
                    }
                };
                Events.on('checkChangeSend', onSend);
                Events.on('checkChangeResponse', onResponse);
                unsubs.push(() => {
                    Events.off('checkChangeSend', onSend);
                    Events.off('checkChangeResponse', onResponse);
                });
            }

            const SendFn = typeof window.Send === 'function' ? window.Send : (typeof Send === 'function' ? Send : null);
            if (SendFn) {
                if (toeBattleSeedSendDepth === 0) {
                    toeBattleSeedSendOriginal = SendFn;
                    window.Send = async function toeBattleSeedSendWrap(json, pr) {
                        let sawBattleSeedNext = false;
                        try {
                            const body = typeof json === 'string' ? JSON.parse(json) : json;
                            const calls = body?.calls;
                            if (Array.isArray(calls)) {
                                for (const call of calls) {
                                    if (call?.name === 'battleSeed_next') {
                                        sawBattleSeedNext = true;
                                        for (const s of toeBattleSeedCaptureSessions) s.sawReseed = true;
                                    }
                                }
                            }
                        } catch (_) { /* ignore */ }
                        const result = await toeBattleSeedSendOriginal.call(this, json, pr);
                        if (sawBattleSeedNext || [...toeBattleSeedCaptureSessions].some((s) => s.sawReseed)) {
                            for (const s of toeBattleSeedCaptureSessions) {
                                absorbToeBattleSeedApiResult(s, result);
                                if (toeLiveReseedReady(s)) {
                                    try { window.__ahToeNotifyLiveReseed?.(); } catch (_) { /* ignore */ }
                                }
                            }
                        }
                        return result;
                    };
                }
                toeBattleSeedSendDepth += 1;
                unsubs.push(() => {
                    toeBattleSeedSendDepth = Math.max(0, toeBattleSeedSendDepth - 1);
                    if (toeBattleSeedSendDepth === 0 && toeBattleSeedSendOriginal) {
                        window.Send = toeBattleSeedSendOriginal;
                        toeBattleSeedSendOriginal = null;
                    }
                });
            }

            return () => unsubs.forEach((fn) => fn());
        }

        function shapeToeProgressWave(wave, battle, session) {
            const shaped = { ...wave };
            const startSeed = normalizeUint32Seed(battle?.seed ?? shaped.seed);
            if (startSeed != null) shaped.seed = startSeed;
            shaped.v = toeProgressVersion(battle, shaped);
            shaped.b = shaped.b ?? 0;
            const calcRs = Array.isArray(shaped.rs) ? shaped.rs.map((seed) => normalizeUint32Seed(seed) ?? seed) : [];
            const sessionRs = session?.rs?.map((seed) => normalizeUint32Seed(seed) ?? seed) ?? [];
            const rs = calcRs.length ? calcRs : sessionRs;
            if (rs.length) shaped.rs = rs;
            const proof = shaped.proof || session?.lastProof || session?.proof;
            if (proof) {
                shaped.proof = structuredClone(proof);
                if (shaped.proof.rejectedCount == null) shaped.proof.rejectedCount = 0;
            }
            const atk = shaped.attackers && typeof shaped.attackers === 'object' ? { ...shaped.attackers } : {};
            // Reference: fixtures/titan-arena-live-auto-v305.json — submit must use full auto input.
            atk.input = [...TOE_ATTACKER_INPUT];
            atk.heroes = atk.heroes && typeof atk.heroes === 'object' && !Array.isArray(atk.heroes) ? atk.heroes : {};
            shaped.attackers = atk;
            const def = shaped.defenders && typeof shaped.defenders === 'object' ? { ...shaped.defenders } : {};
            def.input = Array.isArray(def.input) ? def.input : [];
            const defHeroes = def.heroes;
            const defEmpty = defHeroes == null
                || (Array.isArray(defHeroes) && defHeroes.length === 0)
                || (typeof defHeroes === 'object' && !Array.isArray(defHeroes) && Object.keys(defHeroes).length === 0);
            def.heroes = defEmpty ? {} : defHeroes;
            shaped.defenders = def;
            return {
                v: shaped.v,
                b: shaped.b,
                seed: shaped.seed,
                attackers: { input: shaped.attackers.input, heroes: shaped.attackers.heroes },
                defenders: { input: shaped.defenders.input, heroes: shaped.defenders.heroes },
                ...(shaped.rs?.length ? { rs: shaped.rs } : {}),
                ...(shaped.proof ? { proof: shaped.proof } : {}),
            };
        }

        /** Map titanArenaStartBattle payload to a valid BattleConfigStorage key (verified against runtime __properties__). */
        function resolveToeBattleConfigKey(battleData) {
            const hint = battleData?.effects?.battleConfig ?? battleData?.type ?? 'titan_arena';
            return getTitanBattleType(hint);
        }

        async function calcTitanArenaBattle(battle) {
            const battleType = resolveToeBattleConfigKey(battle);
            const needsProof = !!battle?.effects?.ultReseed;
            const session = { rs: [], lastProof: null, proof: null, sawReseed: false };
            const uninstall = needsProof ? installBattleSeedCapture(session) : () => {};
            try {
                let calc = null;
                if (typeof window.Calc === 'function') {
                    try {
                        calc = await new Promise((resolve, reject) => {
                            const timer = setTimeout(() => reject(new Error('Calc timed out')), 120000);
                            window.Calc(structuredClone(battle))
                                .then((result) => {
                                    clearTimeout(timer);
                                    resolve(result);
                                })
                                .catch((error) => {
                                    clearTimeout(timer);
                                    reject(error);
                                });
                        });
                    } catch (error) {
                        console.warn(
                            `[${EXTENSION_NAME}] ToE window.Calc failed — BattleCalc(${battleType})`,
                            error?.message || error,
                        );
                        calc = null;
                    }
                }
                if (!calc?.result || !Array.isArray(calc?.progress)) {
                    const calcFn = window.BattleCalc || cheats.BattleCalc;
                    calc = await new Promise((resolve, reject) => {
                        const timer = setTimeout(() => reject(new Error('BattleCalc timed out')), 120000);
                        try {
                            calcFn(battle, battleType, (result) => {
                                clearTimeout(timer);
                                resolve(result);
                            });
                        } catch (error) {
                            clearTimeout(timer);
                            reject(error);
                        }
                    });
                }
                const progress = Array.isArray(calc?.progress) ? calc.progress.slice() : [];
                if (progress[0]) progress[0] = shapeToeProgressWave(progress[0], battle, session);
                const wave = progress[0];
                if (needsProof && !(wave?.rs?.length && wave?.proof)) {
                    throw new Error(
                        session.sawReseed
                            ? 'ToE reseed was seen but the server proof is incomplete, so the fight was not submitted'
                            : 'ToE BattleCalc did not collect the server reseed proof, so the fight was not submitted'
                    );
                }
                return { ...calc, progress };
            } finally {
                uninstall();
            }
        }

        function readToeEndRecord(response) {
            const body = response?.results?.[0]?.result?.response ?? response?.results?.[0]?.result ?? null;
            if (!body || typeof body !== 'object') return null;
            const score = body.attackScoreEarned ?? body.attackScore ?? body.scoreEarned ?? null;
            if (score == null && !body.replay && !body.reward) return null;
            return { body, score };
        }

        function findPrototypeMethod(obj, predicate) {
            let proto = obj?.__class__?.prototype ?? obj;
            const seen = new Set();
            while (proto && !seen.has(proto)) {
                seen.add(proto);
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function') continue;
                    if (predicate(key, fn)) return fn;
                }
                proto = Object.getPrototypeOf(proto);
            }
            return null;
        }

        function findPrototypeMethodWithKey(obj, predicate) {
            let proto = obj?.__class__?.prototype ?? obj;
            const seen = new Set();
            while (proto && !seen.has(proto)) {
                seen.add(proto);
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function') continue;
                    if (predicate(key, fn)) return { key, fn, proto };
                }
                proto = Object.getPrototypeOf(proto);
            }
            return null;
        }

        /** TitanArenaBattleSequence end-command handler (was Cib; 2233568+ builds use ejb). */
        function resolveToeFinishHandler(Sequence) {
            const proto = Sequence?.prototype;
            if (!proto) return null;
            if (typeof proto.Cib === 'function') {
                return { key: 'Cib', fn: proto.Cib, proto };
            }
            if (typeof proto.ejb === 'function') {
                return { key: 'ejb', fn: proto.ejb, proto };
            }
            const match = findPrototypeMethodWithKey(proto, (_key, fn) => {
                if (fn.length !== 1) return false;
                const src = Function.prototype.toString.call(fn);
                if (src.includes('.YI()') && (src.includes('.fl.YRn') || src.includes('this.mth='))) {
                    return true;
                }
                return src.includes('this.mth=') && src.includes('.YI()') && src.includes('.jai(');
            });
            return match ? { key: match.key, fn: match.fn, proto: match.proto } : null;
        }

        function resolveRpcCallName(call, callsIdent) {
            if (call?.name) return call.name;
            const ident = call?.ident;
            if (!ident || !callsIdent || typeof callsIdent !== 'object') return null;
            for (const name of Object.keys(callsIdent)) {
                if (callsIdent[name] === ident) return name;
            }
            return null;
        }

        function isBattleSeedRpcCall(call, callsIdent) {
            if (!call) return false;
            if (call.name === 'battleSeed_next') return true;
            return !!(callsIdent && call.ident != null && callsIdent.battleSeed_next === call.ident);
        }

        function toeLiveReseedReady(session) {
            if (!session?.ultReseed) return true;
            return session.rs.length >= 1 && !!(session.proof || session.lastProof);
        }

        /** Ult-reseed: hold end until battleSeed_next proof exists (see api-monitor bad auto ends). */
        function shouldHoldToeEndForReseedPace() {
            const session = window.__ahToeLiveReseedSession;
            if (!session?.ultReseed || toeLiveReseedReady(session)) return false;
            // API seed path still advances the sim; only block the end RPC until rs+proof land.
            return true;
        }

        /** Compare to fixtures/titan-arena-live-auto-v305.json (good) vs titan-arena-auto-bad-end-no-reseed.json (bad). */
        function toeDiagnoseEndProgress(wave, ultReseed) {
            const issues = [];
            if (!wave || typeof wave !== 'object') {
                issues.push('progress[0] missing');
                return issues;
            }
            const input = wave.attackers?.input;
            const want = TOE_ATTACKER_INPUT;
            if (!Array.isArray(input) || input.length !== want.length
                || input[0] !== want[0] || input[3] !== want[3]) {
                issues.push(`attackers.input must be ${JSON.stringify(want)}, got ${JSON.stringify(input)}`);
            }
            if (ultReseed) {
                if (!Array.isArray(wave.rs) || !wave.rs.length) {
                    issues.push('progress.rs empty — no battleSeed_next ran before end');
                }
                if (!wave.proof || typeof wave.proof !== 'object') {
                    issues.push('progress.proof missing — need issueProof from battleSeed_next');
                }
            }
            return issues;
        }

        function normalizeToeEndCallArgs(call) {
            const wave = call?.args?.progress?.[0];
            if (!wave || typeof wave !== 'object') return false;
            wave.attackers = wave.attackers && typeof wave.attackers === 'object' ? wave.attackers : {};
            wave.attackers.input = [...TOE_ATTACKER_INPUT];
            if (!wave.attackers.heroes || typeof wave.attackers.heroes !== 'object' || Array.isArray(wave.attackers.heroes)) {
                wave.attackers.heroes = {};
            }
            wave.defenders = wave.defenders && typeof wave.defenders === 'object' ? wave.defenders : {};
            if (!Array.isArray(wave.defenders.input)) wave.defenders.input = [];
            const session = window.__ahToeLiveReseedSession;
            if (session?.rs?.length && (session.proof || session.lastProof)) {
                wave.rs = session.rs.map((seed) => normalizeUint32Seed(seed) ?? seed);
                wave.proof = structuredClone(session.proof || session.lastProof);
                if (wave.proof.rejectedCount == null) wave.proof.rejectedCount = 0;
            }
            wave.v = wave.v ?? toeProgressVersion(null, wave);
            return true;
        }

        function resolveLiveToeBattleUi(thread) {
            if (!thread) return null;
            const uiGetter = findPrototypeMethod(thread, (_key, fn) => {
                if (fn.length !== 0) return false;
                try {
                    const result = fn.call(thread);
                    if (!result || typeof result !== 'object') return false;
                    if (result.Sr || result.hza) return true;
                    const cn = classNameOf(result);
                    return !!(cn && /battle|fight|ui|view|control/i.test(cn));
                } catch (_) {
                    return false;
                }
            });
            if (uiGetter) {
                try {
                    return uiGetter.call(thread);
                } catch (_) { /* ignore */ }
            }
            if (thread.D2 && typeof thread.D2 === 'object') return thread.D2;
            const wave = findLiveToeBattleWave(thread);
            if (wave?.D2 && typeof wave.D2 === 'object') return wave.D2;
            return null;
        }

        function enableAutoOnUiTree(root, depth = 0, seen = new Set()) {
            if (!root || depth > 10 || typeof root !== 'object' || seen.has(root)) return false;
            seen.add(root);
            let enabled = false;
            const toggle = (obj, method) => {
                if (!obj || typeof obj[method] !== 'function') return;
                try {
                    obj[method](true);
                    enabled = true;
                } catch (_) { /* ignore */ }
            };
            toggle(root, 'C$');
            if (root.Sr?.hza) toggle(root.Sr.hza, 'C$');
            if (root.hza) toggle(root.hza, 'C$');
            forEachObjectValue(root, (child) => {
                if (child && typeof child === 'object' && enableAutoOnUiTree(child, depth + 1, seen)) {
                    enabled = true;
                }
            });
            return enabled;
        }

        function dispatchBattleAutoHotkey() {
            const init = { key: 'F5', code: 'F5', keyCode: 116, which: 116, bubbles: true, cancelable: true };
            try {
                window.dispatchEvent(new KeyboardEvent('keydown', init));
                window.dispatchEvent(new KeyboardEvent('keyup', init));
                document.dispatchEvent(new KeyboardEvent('keydown', init));
                document.dispatchEvent(new KeyboardEvent('keyup', init));
                return true;
            } catch (_) {
                return false;
            }
        }

        function clickBattleAutoDom() {
            const roots = [document.querySelector('#game'), document.querySelector('canvas')?.parentElement].filter(Boolean);
            for (const root of roots) {
                const nodes = root.querySelectorAll('button, [role="button"], div, span, a');
                for (const el of nodes) {
                    if (el.closest?.('.scriptMenu, .scriptMenu_div, [class*="scriptMenu"]')) continue;
                    const label = [
                        el.textContent,
                        el.getAttribute('aria-label'),
                        el.getAttribute('title'),
                        el.className,
                    ].filter(Boolean).join(' ').toLowerCase();
                    if (!label || label.length > 80) continue;
                    if (/daily|hero|heroes|fix|train|loop|start|counter|toe|dungeon|script/.test(label)) continue;
                    if ((/\bauto\b/.test(label) || /\bавто\b/.test(label))) {
                        try {
                            el.click();
                            return true;
                        } catch (_) { /* ignore */ }
                    }
                }
            }
            return false;
        }

        /** Turn on in-battle AUTO (fixture: attackers.input auto on end). F5/DOM once per fight — not every drive tick. */
        function enableLiveToeBattleAuto(thread, options = {}) {
            const quiet = options.quiet === true;
            const tried = [];
            thread = primaryToeBattleThread(thread);
            if (!thread) return { ok: false, tried };
            thread.MGd = true;
            tried.push('MGd');
            let ok = false;
            try {
                const legacyUi = typeof thread.Cu === 'function' ? thread.Cu() : null;
                if (legacyUi && enableAutoOnUiTree(legacyUi)) {
                    tried.push('Cu-ui');
                    ok = true;
                }
                const ui = resolveLiveToeBattleUi(thread);
                if (ui && enableAutoOnUiTree(ui)) {
                    tried.push('ui-tree');
                    ok = true;
                }
                const wave = findLiveToeBattleWave(thread);
                if (wave) {
                    wave.MGd = true;
                }
            } catch (error) {
                tried.push(`ui-err:${error?.message || error}`);
            }
            const battleUiReady = toeBattleUiReadyForAuto(thread);
            if (battleUiReady && !window.__ahToeBattleAutoHotkeyUsed) {
                window.__ahToeBattleAutoHotkeyUsed = true;
                if (dispatchBattleAutoHotkey()) {
                    tried.push('F5');
                    ok = true;
                }
                if (clickBattleAutoDom()) {
                    tried.push('dom');
                    ok = true;
                }
            } else if (!battleUiReady) {
                tried.push('ui-not-ready');
            }
            if (!quiet) {
                if (ok && !window.__ahToeBattleAutoLogShown) {
                    window.__ahToeBattleAutoLogShown = true;
                    console.log(`[${EXTENSION_NAME}] ToE battle AUTO enabled (${tried.join(', ')})`);
                } else if (!ok && !window.__ahToeBattleAutoWarnShown) {
                    window.__ahToeBattleAutoWarnShown = true;
                    console.warn(`[${EXTENSION_NAME}] ToE could not confirm battle AUTO (tried: ${tried.join(', ')})`);
                }
            }
            return { ok, tried };
        }

        window.__ahToeEnableLiveBattleAuto = () => enableLiveToeBattleAuto(
            findActiveToeBattleThread() || window.__ahToeLiveThread,
        );

        function submitLiveToeEndBattle(thread) {
            const sequence = window.__ahToeLiveSequence;
            const battleThread = primaryToeBattleThread(thread || window.__ahToeLiveThread);
            if (!window.AH_TOE_LIVE_BATTLE || !sequence || typeof sequence.Fkn !== 'function') return false;
            if (battleThread?.__ahToeFknCalled) return false;
            if (!toeLiveReseedReady(window.__ahToeLiveReseedSession)) return false;
            enableLiveToeBattleAuto(battleThread, { quiet: true });
            console.log(`[${EXTENSION_NAME}] ToE AUTO on — submitting titanArenaEndBattle`);
            try {
                if (battleThread) battleThread.__ahToeFinished = true;
                window.AH_TOE_END_SUBMIT_PENDING = true;
                if (typeof toeEndSentHook === 'function') toeEndSentHook();
                sequence.Fkn(battleThread);
                return true;
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] ToE submit after AUTO failed:`, error);
                return false;
            }
        }

        function runToeSubmitAutoFinishLoop(attempt = 0) {
            const fast = !!window.__ahToeSeedSubmitFast;
            const maxAttempts = fast ? 16 : 180;
            if (!window.AH_TOE_LIVE_BATTLE || attempt > maxAttempts) return;
            const session = window.__ahToeLiveReseedSession;
            if (!toeLiveReseedReady(session)) return;
            const thread = findActiveToeBattleThread();
            enableLiveToeBattleAuto(thread, { quiet: true });
            const wave = thread ? findLiveToeBattleWave(thread) : null;
            try {
                if (wave) {
                    if (typeof wave.oBe === 'function') wave.oBe();
                    else if (typeof wave.EAe === 'function') wave.EAe();
                } else if (thread?.wd && typeof thread.UPk === 'function' && !thread.Bpb && attempt >= 4) {
                    thread.UPk();
                }
            } catch (_) { /* ignore */ }
            const submitAt = fast ? 6 : 40;
            if (thread?.__ahToeFinished || attempt >= submitAt) {
                submitLiveToeEndBattle(thread);
                return;
            }
            setTimeout(() => runToeSubmitAutoFinishLoop(attempt + 1), fast ? 150 : 250);
        }

        function onToeLiveReseedCaptured(session) {
            if (!session || !toeLiveReseedReady(session)) return;
            if (!window.AH_TOE_LIVE_BATTLE) return;
            window.__ahToeLivePaceUntil = 0;
            if (window.__ahToeSubmitAutoFinishStarted) return;
            window.__ahToeSubmitAutoFinishStarted = true;
            const thread = findActiveToeBattleThread();
            const autoOn = enableLiveToeBattleAuto(thread, { quiet: false });
            console.log(
                `[${EXTENSION_NAME}] ToE reseed proof ok (${session.rs.length} seed(s)) — AUTO ${autoOn.ok ? 'on' : 'failed'}, skip + submit`,
                autoOn.tried,
            );
            if (thread) thread.__ahToeFinished = false;
            runToeSubmitAutoFinishLoop(0);
        }

        function rescheduleToeLiveAfterBlockedEnd() {
            const thread = findActiveToeBattleThread();
            if (thread) {
                thread.__ahToeFinished = false;
                thread.__ahToeFknCalled = false;
                thread.__ahToeDriveActive = false;
            }
            const sequence = window.__ahToeLiveSequence;
            if (sequence) {
                sequence.__ahToeCibRan = false;
            }
            scheduleKickLiveToeDrive();
        }

        function toeEndMustWaitForReseedProof(call) {
            const session = window.__ahToeLiveReseedSession;
            if (!session?.ultReseed) return false;
            normalizeToeEndCallArgs(call);
            const wave = call?.args?.progress?.[0];
            return !(wave?.rs?.length && wave?.proof);
        }

        function isToeEndBattleSend(call, callsIdent) {
            if (!call) return false;
            if (call.name === 'titanArenaEndBattle') return true;
            if (resolveRpcCallName(call, callsIdent) === 'titanArenaEndBattle') return true;
            const ident = call.ident != null ? String(call.ident) : '';
            return !!(ident && ident.includes('body')
                && call.args?.rivalId != null
                && Array.isArray(call.args?.progress));
        }

        function isToeEndBattleResponse(call, callsIdent) {
            if (isToeEndBattleSend(call, callsIdent)) return true;
            const body = call?.result?.response;
            if (!body || typeof body !== 'object') return false;
            return body.attackScore != null
                || body.attackScoreEarned != null
                || (body.scoreEarned != null && body.rivalTeam != null);
        }

        function toeOutcomeFromResponseBody(response, call) {
            return toeOutcomeFromResponse(call || { args: {} }, response);
        }

        function resetToeLiveReseedSession() {
            window.__ahToeLiveReseedSession = {
                rs: [],
                proof: null,
                lastProof: null,
                ultReseed: false,
                sawReseed: false,
            };
            return window.__ahToeLiveReseedSession;
        }

        let toeLiveReseedXhrDepth = 0;
        let toeLiveReseedXhrOriginal = null;

        function installToeLiveReseedWatch() {
            const Events = window.HWHFuncs?.Events;
            if (!Events?.on || Events.__ahToeLiveReseedWatch) return;
            Events.on('checkChangeResponse', (_xhr, call, callsIdent) => {
                if (!window.AH_TOE_LIVE_BATTLE) return;
                const session = window.__ahToeLiveReseedSession;
                if (!session) return;
                const rpcName = resolveRpcCallName(call, callsIdent);
                if (rpcName === 'titanArenaStartBattle') {
                    const battle = call.result?.response?.battle;
                    if (battle && typeof battle === 'object') session.startBattle = battle;
                    if (battle?.effects?.ultReseed) {
                        session.ultReseed = true;
                        console.log(`[${EXTENSION_NAME}] ToE ult-reseed — real-time auto until battleSeed_next, then skip + submit`);
                    }
                    return;
                }
                if (!isBattleSeedRpcCall(call, callsIdent)) return;
                const resp = call.result?.response;
                if (!resp) return;
                absorbToeBattleSeedApiResult(session, { results: [{ result: { response: resp } }] });
                onToeLiveReseedCaptured(session);
            });
            Events.on('checkChangeSend', (_xhr, call) => {
                if (!window.AH_TOE_LIVE_BATTLE || call?.name !== 'battleSeed_next') return;
                const session = window.__ahToeLiveReseedSession;
                if (session) session.sawReseed = true;
            });
            if (toeLiveReseedXhrDepth === 0) {
                toeLiveReseedXhrOriginal = XMLHttpRequest.prototype.send;
                XMLHttpRequest.prototype.send = function ahToeLiveReseedXhrSend(body) {
                    let saw = false;
                    try {
                        const text = typeof body === 'string' ? body : null;
                        const parsed = text ? JSON.parse(text) : null;
                        saw = (parsed?.calls || []).some((call) => call?.name === 'battleSeed_next');
                    } catch (_) { /* ignore */ }
                    if (saw && window.AH_TOE_LIVE_BATTLE) {
                        const session = window.__ahToeLiveReseedSession;
                        if (session) session.sawReseed = true;
                        const xhr = this;
                        xhr.addEventListener('load', () => {
                            if (xhr.readyState !== 4 || xhr.status !== 200 || !session) return;
                            try {
                                let raw = xhr.response;
                                if (raw == null && xhr.responseText) raw = xhr.responseText;
                                if (typeof raw === 'string') raw = JSON.parse(raw);
                                absorbToeBattleSeedApiResult(session, raw);
                                onToeLiveReseedCaptured(session);
                            } catch (_) { /* ignore */ }
                        }, { once: true });
                    }
                    return toeLiveReseedXhrOriginal.apply(this, arguments);
                };
            }
            toeLiveReseedXhrDepth += 1;
            Events.__ahToeLiveReseedWatch = true;
        }

        function invokeToeFinishHandler(sequence, command) {
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const handler = resolveToeFinishHandler(Sequence);
            if (!handler?.fn || !sequence) return false;
            handler.fn.call(sequence, command);
            return true;
        }

        function toeTeamIdsMatch(want, got, strictOrder) {
            if (!Array.isArray(want) || !Array.isArray(got) || want.length !== 5 || got.length !== 5) return false;
            if (strictOrder) return want.every((id, i) => id === got[i]);
            const set = new Set(got.map(Number));
            return want.every((id) => set.has(Number(id)));
        }

        function collectTitanUnitsFromGraph(root, titanIds) {
            const roots = uniqueRefs([
                root,
                gameModelInstance()?.player,
                typeof findPlayerTitanData === 'function' ? findPlayerTitanData() : null,
            ].filter(Boolean));
            const units = [];
            for (const id of titanIds) {
                let hit = null;
                const walk = (node, depth, seen) => {
                    if (hit || !node || typeof node !== 'object' || depth > 14 || seen.has(node)) return;
                    seen.add(node);
                    let nid = null;
                    try {
                        nid = Number(
                            node.id ?? node._id
                            ?? (typeof node.G === 'function' ? node.G() : null)
                            ?? titanIdFromEntry(node),
                        );
                    } catch (_) { /* ignore */ }
                    const cn = node.__class__?.j || '';
                    if (nid === Number(id) && (isTitanUnitId(nid) || /Titan/i.test(cn))) {
                        hit = node;
                        return;
                    }
                    forEachObjectValue(node, (child) => walk(child, depth + 1, seen));
                };
                for (const start of roots) {
                    walk(start, 0, new Set());
                    if (hit) break;
                }
                if (!hit) return null;
                units.push(hit);
            }
            return units.length === 5 ? units : null;
        }

        function isBattleTeamSlotEntry(entry) {
            if (entry == null || typeof entry !== 'object') return false;
            if (typeof entry === 'number' || typeof entry === 'string') return false;
            const cn = entry.__class__?.j || '';
            if (cn && /Titan|Hero|Unit|Battle|Army/i.test(cn)) return true;
            if (typeof entry.G === 'function') {
                try {
                    const id = Number(entry.G());
                    if (isTitanUnitId(id)) return true;
                } catch (_) { /* ignore */ }
            }
            if (!cn && entry.id != null && Object.keys(entry).length <= 3) return false;
            try {
                const tid = titanIdFromEntry(entry);
                return isTitanUnitId(tid) && !!cn;
            } catch (_) {
                return false;
            }
        }

        function battleTeamSlotsAreRuntimeSafe(team) {
            const units = unitsArrayFromBattleTeam(team);
            if (units.length < 5) return false;
            return units.slice(0, 5).every(isBattleTeamSlotEntry);
        }

        function toeTeamApplyLooksValid(team, ids) {
            const got = toeTeamTitanIds(team);
            return got.length === 5
                && toeTeamIdsMatch(ids, got, false)
                && battleTeamSlotsAreRuntimeSafe(team);
        }

        function snapshotToeTeamSlots(team) {
            const snap = {};
            for (const key of ['yC', 'tC', 'nC']) {
                if (Array.isArray(team?.[key])) snap[key] = team[key].slice();
            }
            return snap;
        }

        function restoreToeTeamSlots(team, snap) {
            if (!team || !snap) return;
            for (const key of ['yC', 'tC', 'nC']) {
                if (Array.isArray(snap[key])) team[key] = snap[key].slice();
            }
        }

        function applyTitansAsRosterUnits(team, player, ids) {
            const units = collectTitanUnitsFromGraph(player, ids);
            if (!units) return false;
            for (const key of ['yC', 'tC', 'nC']) {
                if (!Array.isArray(team[key])) continue;
                team[key].length = 0;
                for (const unit of units) team[key].push(unit);
                if (toeTeamApplyLooksValid(team, ids)) return true;
                team[key].length = 0;
            }
            return false;
        }

        function applyTitansFromPlayerRoster(team, player, ids) {
            return applyTitansAsRosterUnits(team, player, ids);
        }

        function applyTitansLooseProto(team, player, ids) {
            let proto = team?.__class__?.prototype;
            const seenProtos = new Set();
            const TeamCtor = team?.__class__;
            const payloads = [ids];
            while (proto && !seenProtos.has(proto)) {
                seenProtos.add(proto);
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function' || fn.length !== 2) continue;
                    const src = Function.prototype.toString.call(fn);
                    if (!/titan|Titan/.test(src)) continue;
                    for (const payload of payloads) {
                        const attemptTeam = typeof TeamCtor === 'function' ? new TeamCtor() : team;
                        try {
                            fn.call(attemptTeam, player, payload);
                            if (toeTeamApplyLooksValid(attemptTeam, ids)) {
                                fn.call(team, player, payload);
                                return toeTeamApplyLooksValid(team, ids);
                            }
                        } catch (_) { /* try next */ }
                    }
                }
                proto = Object.getPrototypeOf(proto);
            }
            return false;
        }

        /**
         * Apply Counter Suggest combo to gather BattleTeam, or keep UI lineup when apply hooks fail.
         * @returns {number[]} applied titan ids (order from team slots)
         */
        function ensureToeGatherTeamTitans(team, player, titans, opts = {}) {
            const ids = (Array.isArray(titans) ? titans : [])
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN)
                .slice(0, 5);
            if (ids.length !== 5) throw new Error('ToE attack needs 5 titans');
            const current = toeTeamTitanIds(team);
            if (current.length === 5 && battleTeamSlotsAreRuntimeSafe(team)) {
                if (toeTeamIdsMatch(ids, current, false)) return current;
                if (opts.allowGatherLineupFallback) {
                    console.warn(
                        `[${EXTENSION_NAME}] ToE using team picker lineup (${current.join(', ')}) — combo was (${ids.join(', ')})`,
                    );
                    return current;
                }
            }
            const snap = snapshotToeTeamSlots(team);
            let applyError = null;
            try {
                applyTitansToBattleTeam(team, player, ids);
                if (toeTeamApplyLooksValid(team, ids)) return toeTeamTitanIds(team);
                applyError = new Error('Combo apply did not produce runtime-safe titan units');
            } catch (error) {
                applyError = error;
            }
            restoreToeTeamSlots(team, snap);
            if (battleTeamSlotsAreRuntimeSafe(team)) {
                const onTeam = toeTeamTitanIds(team);
                if (onTeam.length === 5 && opts.allowGatherLineupFallback) {
                    console.warn(
                        `[${EXTENSION_NAME}] ToE could not apply combo — using safe gather team (${onTeam.join(', ')})`,
                        applyError?.message || applyError,
                    );
                    return onTeam;
                }
            }
            throw applyError || new Error('Could not apply the titan combo');
        }

        /** Apply five titan ids to a BattleTeam for live ToE (handles old/new HW minified builds). */
        function applyTitansToBattleTeam(team, player, titans) {
            const ids = (Array.isArray(titans) ? titans : [])
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN)
                .slice(0, 5);
            if (ids.length !== 5) {
                throw new Error('ToE attack needs 5 titans');
            }
            const already = toeTeamTitanIds(team);
            if (already.length === 5 && toeTeamApplyLooksValid(team, ids)) {
                return ids;
            }
            const legacyApply = findPrototypeMethod(team, (_key, fn) => {
                const src = Function.prototype.toString.call(fn);
                return src.includes('this.tC') && src.includes('.Td.ib');
            });
            if (typeof legacyApply === 'function') {
                try {
                    legacyApply.call(team, player, ids);
                    if (toeTeamApplyLooksValid(team, ids)) return ids;
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] legacy BattleTeam apply failed:`, error?.message || error);
                }
            }
            const applyCandidates = [];
            let proto = team?.__class__?.prototype;
            const seenProtos = new Set();
            while (proto && !seenProtos.has(proto)) {
                seenProtos.add(proto);
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function' || fn.length !== 2) continue;
                    const src = Function.prototype.toString.call(fn);
                    const looksLikeTitanFill = (src.includes('this.yC') && /titan/i.test(src))
                        || (src.includes('this.yC.length=0') && src.includes('"titan"==n'));
                    if (!looksLikeTitanFill) continue;
                    const usesIdObjects = src.includes('r.u(e,"id")') || src.includes('r.u(e,\n"id")')
                        || /\.id\b/.test(src);
                    const usesUnitIdList = src.includes('b instanceof Array')
                        && (src.includes('Eg()') || src.includes('Jm(e)'))
                        && !usesIdObjects;
                    if (usesUnitIdList) {
                        applyCandidates.unshift({ fn, mode: 'ids' });
                    } else if (usesIdObjects) {
                        applyCandidates.push({ fn, mode: 'id-objects' });
                    } else {
                        applyCandidates.push({ fn, mode: 'ids' });
                    }
                }
                proto = Object.getPrototypeOf(proto);
            }
            const TeamCtor = team?.__class__;
            for (const candidate of applyCandidates) {
                const attemptTeam = typeof TeamCtor === 'function' ? new TeamCtor() : team;
                const payload = candidate.mode === 'id-objects' ? ids.map((id) => ({ id })) : ids;
                try {
                    candidate.fn.call(attemptTeam, player, payload);
                    if (!toeTeamApplyLooksValid(attemptTeam, ids)) continue;
                    candidate.fn.call(team, player, payload);
                    if (toeTeamApplyLooksValid(team, ids)) return ids;
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] BattleTeam apply candidate failed:`, error?.message || error);
                }
            }
            if (applyTitansFromPlayerRoster(team, player, ids)) return ids;
            if (applyTitansLooseProto(team, player, ids)) return ids;
            const mediator = findOpenTitanGatherMediator();
            const gatherTeam = mediator ? resolveToeGatherAttackTeam(mediator) : null;
            if (gatherTeam && gatherTeam !== team) {
                try {
                    applyTitansToBattleTeam(gatherTeam, player, titans);
                    for (const key of ['yC', 'tC', 'nC']) {
                        if (!Array.isArray(gatherTeam[key]) || gatherTeam[key].length < 5) continue;
                        if (!Array.isArray(team[key])) team[key] = [];
                        team[key].length = 0;
                        for (const entry of gatherTeam[key]) team[key].push(entry);
                        if (toeTeamApplyLooksValid(team, ids)) return ids;
                    }
                } catch (_) { /* fall through */ }
            }
            throw new Error('Could not apply the titan combo');
        }

        const TOE_ENEMY_CLASS = 'game.mechanics.titan_arena.model.PlayerTitanArenaEnemy';
        const TOE_ARENA_DATA_CLASS = 'game.mechanics.titan_arena.model.PlayerTitanArenaData';

        const TOE_GATHER_MEDIATOR_PATTERN = /TitanArenaAttackTeamGatherPopupMediator|TitanArenaEnemyPopupMediator/i;

        function findOpenTitanGatherMediator() {
            const popupClasses = [
                'game.view.popup.team.ArenaAttackTeamGatherPopupWithEnemyTeam',
                ...TEAM_GATHER_POPUP_CLASSES,
            ];
            const seen = new Set();
            const tryPopup = (popup) => {
                if (!popup || seen.has(popup)) return null;
                seen.add(popup);
                return getMediatorFromPopup(
                    popup,
                    'game.mechanics.titan_arena.mediator.TitanArenaAttackTeamGatherPopupMediator',
                    TOE_GATHER_MEDIATOR_PATTERN,
                ) || getMediatorFromPopup(popup, null, TOE_GATHER_MEDIATOR_PATTERN);
            };
            for (const popupClass of popupClasses) {
                for (const popup of getOpenPopupsByClass(popupClass)) {
                    const mediator = tryPopup(popup);
                    if (mediator) return mediator;
                }
            }
            const manager = getPopupManager();
            if (manager) {
                for (const popup of uniqueRefs(
                    safeObjectValues(manager).filter(Array.isArray).flat(),
                )) {
                    const mediator = tryPopup(popup);
                    if (mediator) return mediator;
                }
            }
            return null;
        }

        const TOE_LIVE_BATTLE_THREAD_CLASSES = [
            'game.battle.controller.thread.TitanArenaBattleThread',
            'game.battle.controller.thread.BattleThread',
        ];

        function isToeBattleThreadObject(obj) {
            if (!obj || typeof obj !== 'object') return false;
            const cn = classNameOf(obj);
            return TOE_LIVE_BATTLE_THREAD_CLASSES.includes(cn) || /BattleThread$/i.test(cn || '');
        }

        function isToeBattleScreenOpen() {
            const classes = [
                'game.mediator.gui.popup.battle.GameBattleView',
                'game.mediator.gui.popup.battle.BattleViewScreen',
            ];
            return classes.some((name) => getOpenPopupsByClass(name).length > 0);
        }

        function isToeBattleViewOpen() {
            return isToeBattleScreenOpen()
                || getOpenPopupsByClass('game.view.popup.battle.BattlePreloaderPopup').length > 0;
        }

        function isToeBattleLoadingForToe() {
            return getOpenPopupsByClass('game.view.popup.battle.BattlePreloaderPopup').length > 0
                && !isToeBattleScreenOpen();
        }

        function toeUltReseedFightStillActive(thread) {
            if (isToeBattleLoadingForToe()) return true;
            if (isToeBattleScreenOpen()) return true;
            const wave = thread ? findLiveToeBattleWave(thread) : null;
            return !!wave || (thread && toeThreadReadiness(thread) >= 3);
        }

        function rememberToeRunnableThread(thread) {
            if (!thread || toeThreadReadiness(thread) < 6) return;
            const prev = window.__ahToeRunnableThread;
            if (!prev || toeThreadReadiness(thread) >= toeThreadReadiness(prev)) {
                window.__ahToeRunnableThread = thread;
            }
        }

        function toeBattleUiReadyForAuto(thread) {
            const active = thread || window.__ahToeRunnableThread;
            if (!active) return false;
            if (toeThreadReadiness(active) >= 6) return true;
            return isToeBattleScreenOpen() && !!findLiveToeBattleWave(active);
        }

        function isLikelyBattleTeam(obj) {
            if (!obj || typeof obj !== 'object') return false;
            if (classNameOf(obj) === BATTLE_TEAM_CLASS) return true;
            if (Array.isArray(obj.yC) || Array.isArray(obj.tC) || Array.isArray(obj.nC)) return true;
            try {
                if (Number.isFinite(Number(callSemantic(obj, 'get_length')))) return true;
            } catch (_) { /* ignore */ }
            return teamUnitIds(obj).length > 0;
        }

        function resolveBattleThreadFromViewGetter() {
            const specs = [
                'game.mediator.gui.popup.battle.GameBattleView',
                'game.mediator.gui.popup.battle.BattleViewScreen',
            ];
            for (const viewClass of specs) {
                const Cls = findClass(viewClass);
                if (!Cls?.prototype) continue;
                const getThread = findPrototypeMethod(Cls.prototype, (key, fn) => {
                    if (fn.length !== 0) return false;
                    const src = Function.prototype.toString.call(fn);
                    return /get_thread|getThread|_thread/i.test(key) || (
                        /thread/i.test(src) && src.includes('return') && src.length < 200
                    );
                });
                for (const popup of getOpenPopupsByClass(viewClass)) {
                    const mediator = getMediatorFromPopup(popup, viewClass, /GameBattleView|BattleViewScreen/);
                    const hosts = [mediator, popup].filter(Boolean);
                    for (const host of hosts) {
                        if (getThread) {
                            try {
                                const thread = getThread.call(host);
                                if (isToeBattleThreadObject(thread) || (thread && typeof thread.UPk === 'function')) {
                                    return thread;
                                }
                            } catch (_) { /* ignore */ }
                        }
                        for (const value of safeObjectValues(host)) {
                            if (isToeBattleThreadObject(value)) return value;
                        }
                    }
                }
            }
            return null;
        }

        function toeRivalIdFromEnemy(enemy) {
            if (!enemy || typeof enemy !== 'object') return '';
            try {
                const raw = callSemantic(enemy, 'get_rawData') || enemy.rawData || {};
                const gid = typeof enemy.G === 'function' ? String(enemy.G()) : '';
                const rawId = raw.userId != null ? String(raw.userId) : '';
                return gid || rawId || '';
            } catch (_) {
                return '';
            }
        }

        function toeGatherMatchesRival(mediator, rivalId) {
            if (!mediator) return false;
            const wanted = String(rivalId);
            const enemy = resolveToeGatherEnemy(mediator);
            if (!enemy) return false;
            return toeRivalIdFromEnemy(enemy) === wanted;
        }

        function isToeAttackTeamGatherMediator(mediator) {
            if (!mediator) return false;
            const cn = classNameOf(mediator) || mediator?.__class__?.j || '';
            if (/TitanArenaAttackTeamGatherPopupMediator|AttackTeamGatherPopupMediator/i.test(cn)) {
                return true;
            }
            const toeEnemy = resolveToeGatherEnemy(mediator);
            if (!toeEnemy) return false;
            if (/ArenaAttackTeamGatherPopupMediator|TeamGatherPopupMediator/i.test(cn)) return true;
            return /StateBasedTeamGather|TitanArena.*TeamGather/i.test(cn);
        }

        function invokeToeEnemyPopupAttackAction(mediator) {
            if (!mediator) return false;
            const semantics = [
                'on_attack',
                'attack',
                'startAttack',
                'onAttack',
                'openAttackTeam',
                'showAttackTeamGather',
                'openTeamGather',
                'on_fight',
                'fight',
            ];
            for (const semantic of semantics) {
                try {
                    const fn = callSemantic(mediator, semantic);
                    if (typeof fn === 'function') {
                        fn.call(mediator);
                        return true;
                    }
                } catch (_) { /* ignore */ }
            }
            if (typeof mediator.$me === 'function') {
                try {
                    mediator.$me();
                    return true;
                } catch (_) { /* ignore */ }
            }
            const proto = mediator?.__class__?.prototype;
            if (proto) {
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function' || fn.length > 2) continue;
                    const src = Function.prototype.toString.call(fn);
                    if (!/AttackTeamGather|team_gather|TeamGatherPopup/i.test(src)) continue;
                    try {
                        fn.call(mediator);
                        return true;
                    } catch (_) { /* ignore */ }
                }
            }
            const host = findPopupHostingMediator(mediator);
            if (host?.querySelector) {
                const buttons = host.querySelectorAll('button, [role="button"], .Button');
                for (const btn of buttons) {
                    const label = (btn.textContent || '').trim().toLowerCase();
                    if (label === 'attack' || label.includes('attack')) {
                        btn.click();
                        return true;
                    }
                }
            }
            return false;
        }

        async function ensureToeAttackTeamGatherOpen(mediator, maxMs = 5000) {
            if (isToeAttackTeamGatherMediator(findOpenTitanGatherMediator())) return true;
            invokeToeEnemyPopupAttackAction(mediator);
            const deadline = Date.now() + maxMs;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                const current = findOpenTitanGatherMediator();
                if (isToeAttackTeamGatherMediator(current)) return true;
            }
            return isToeAttackTeamGatherMediator(findOpenTitanGatherMediator());
        }

        function toeUseGatherClientFight(mediator, rivalId) {
            if (!mediator || !toeGatherMatchesRival(mediator, rivalId)) return false;
            return isToeAttackTeamGatherMediator(mediator);
        }

        function clickToeGatherFightButton(mediator) {
            const roots = uniqueRefs([
                findPopupHostingMediator(mediator),
                document.querySelector('.PopUp_Container'),
            ].filter(Boolean));
            for (const root of roots) {
                if (!root || typeof root.querySelectorAll !== 'function') continue;
                for (const el of root.querySelectorAll('button, [role="button"], .Button, .button')) {
                    const label = (el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
                    if (label === 'fight' || label === 'attack' || /^fight\b/.test(label) || /^attack\b/.test(label)) {
                        el.click();
                        return true;
                    }
                }
            }
            return false;
        }

        /**
         * Start ToE using the gather popup's own fight handler (game-built team), not arena.startBattle(enemy, team).
         */
        function startToeBattleFromGatherMediator(mediator, arena) {
            if (!mediator) return false;
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const seqName = Sequence?.name || 'TitanArenaBattleSequence';
            let proto = mediator?.__class__?.prototype;
            const seenProtos = new Set();
            while (proto && !seenProtos.has(proto)) {
                seenProtos.add(proto);
                for (const key of Object.getOwnPropertyNames(proto)) {
                    const fn = proto[key];
                    if (typeof fn !== 'function' || fn.length > 2) continue;
                    const src = Function.prototype.toString.call(fn);
                    const startsSequence = src.includes(seqName) && src.includes('.start()');
                    const startsArenaBattle = /startBattle|knc/.test(src) && /enemy|team|attack/i.test(src);
                    if (!startsSequence && !startsArenaBattle) continue;
                    try {
                        const result = fn.length === 0 ? fn.call(mediator) : fn.call(mediator, null);
                        if (result != null) return result;
                    } catch (error) {
                        console.warn(`[${EXTENSION_NAME}] ToE gather starter ${key} failed:`, error?.message || error);
                    }
                }
                proto = Object.getPrototypeOf(proto);
            }
            for (const semantic of ['on_fight', 'onFight', 'fight', 'startFight', 'on_attack', 'attack', 'startBattle']) {
                try {
                    const fn = callSemantic(mediator, semantic);
                    if (typeof fn !== 'function') continue;
                    const result = fn.call(mediator);
                    if (result != null) return result;
                } catch (_) { /* ignore */ }
            }
            if (isToeAttackTeamGatherMediator(mediator) && typeof mediator.$me === 'function') {
                try {
                    const result = mediator.$me();
                    if (result != null) return result;
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] ToE gather $me fight failed:`, error?.message || error);
                }
            }
            if (clickToeGatherFightButton(mediator)) {
                return true;
            }
            const enemy = resolveToeGatherEnemy(mediator);
            let team = null;
            try {
                team = typeof mediator.mq === 'function' ? mediator.mq() : null;
            } catch (_) { /* ignore */ }
            if (!team) team = resolveToeGatherAttackTeam(mediator);
            if (!enemy || !team || !battleTeamSlotsAreRuntimeSafe(team) || !arena) return false;
            const startBattle = findPrototypeMethod(arena, (_key, fn) => {
                const src = Function.prototype.toString.call(fn);
                return src.includes(seqName) && src.includes('.start()');
            });
            if (typeof startBattle !== 'function') return false;
            console.warn(`[${EXTENSION_NAME}] ToE gather Fight handlers missing — fallback arena.startBattle(mq team)`);
            return startBattle.call(arena, enemy, team);
        }

        function waitForToeBattleRunnable(maxMs = 90000) {
            return new Promise((resolve) => {
                const deadline = Date.now() + maxMs;
                const tick = () => {
                    const viewThread = resolveBattleThreadFromViewGetter();
                    tickAllLiveBattleWorlds();
                    const thread = primaryToeBattleThread(viewThread || window.__ahToeLiveThread);
                    const readiness = thread ? toeThreadReadiness(thread) : 0;
                    const controllers = collectLiveBattleTickTargets().length;
                    const screen = isToeBattleScreenOpen();
                    const loading = isToeBattleLoadingForToe();
                    if (thread && (readiness >= 6 || controllers > 0 || screen)) {
                        rememberToeRunnableThread(thread);
                        resolve({
                            ok: true,
                            reason: readiness >= 6 ? 'wd' : (controllers > 0 ? 'controllers' : 'screen'),
                            thread,
                            readiness,
                            controllers,
                            screen,
                            loading,
                        });
                        return;
                    }
                    if (Date.now() >= deadline) {
                        resolve({
                            ok: false,
                            thread,
                            readiness,
                            screen,
                            preloader: loading,
                            controllers,
                        });
                        return;
                    }
                    setTimeout(tick, 120);
                };
                tick();
            });
        }

        function battleTeamSlotCount(team) {
            if (!team || !isLikelyBattleTeam(team)) return 0;
            try {
                const len = Number(callSemantic(team, 'get_length'));
                if (Number.isFinite(len)) return len;
            } catch (_) { /* ignore */ }
            return teamUnitIds(team).length;
        }

        function resolveToeGatherPlayer(mediator) {
            if (mediator) {
                if (mediator.player) return mediator.player;
                for (const semantic of ['get_player', 'get_owner', 'get_user']) {
                    try {
                        const player = callSemantic(mediator, semantic);
                        if (player) return player;
                    } catch (_) { /* ignore */ }
                }
            }
            const model = gameModelInstance();
            if (model?.player) return model.player;
            return findPlayerTitanArena(model)?.player || null;
        }

        function resolveToeGatherArena(mediator, player) {
            const owner = player || resolveToeGatherPlayer(mediator);
            if (owner) {
                if (owner.dl && classNameOf(owner.dl) === TOE_ARENA_DATA_CLASS) return owner.dl;
                for (const value of safeObjectValues(owner)) {
                    if (value?.__class__?.j === TOE_ARENA_DATA_CLASS) return value;
                }
            }
            const loaded = findPlayerTitanArena(gameModelInstance());
            return loaded?.arena || null;
        }

        function isToeArenaEnemyObject(value) {
            if (!value || typeof value !== 'object') return false;
            if (classNameOf(value) === TOE_ENEMY_CLASS) return true;
            return extractTitansFromTitanArenaEnemy(value).length === 5;
        }

        function resolveToeGatherEnemy(mediator) {
            const fromGather = resolveGatherEnemyObject(mediator);
            if (isToeArenaEnemyObject(fromGather)) return fromGather;
            let found = null;
            forEachObjectValue(mediator, (value) => {
                if (!found && isToeArenaEnemyObject(value)) found = value;
            });
            return found || fromGather;
        }

        function findPopupHostingMediator(mediator) {
            if (!mediator) return null;
            const manager = getPopupManager();
            if (!manager) return null;
            for (const popup of uniqueRefs(safeObjectValues(manager).filter(Array.isArray).flat())) {
                const seen = new Set();
                let hit = false;
                const walk = (obj, depth) => {
                    if (hit || !obj || depth > 12 || typeof obj !== 'object' || seen.has(obj)) return;
                    seen.add(obj);
                    if (obj === mediator) {
                        hit = true;
                        return;
                    }
                    for (const value of safeObjectValues(obj)) walk(value, depth + 1);
                };
                walk(popup, 0);
                if (hit) return popup;
            }
            return null;
        }

        function resolveToeGatherAttackTeam(mediator) {
            if (!mediator) return null;
            if (typeof mediator.mq === 'function') {
                try {
                    const team = mediator.mq();
                    if (isLikelyBattleTeam(team)) return team;
                } catch (_) { /* ignore */ }
            }
            for (const key of Object.getOwnPropertyNames(mediator)) {
                try {
                    const value = mediator[key];
                    if (isLikelyBattleTeam(value)) return value;
                } catch (_) { /* ignore */ }
            }
            for (const semantic of [
                'get_attackTeam',
                'get_team',
                'get_battleTeam',
                'get_attackerTeam',
                'get_ownTeam',
            ]) {
                try {
                    const team = callSemantic(mediator, semantic);
                    if (isLikelyBattleTeam(team)) return team;
                } catch (_) { /* ignore */ }
            }
            const teams = [];
            forEachObjectValue(mediator, (value) => {
                if (isLikelyBattleTeam(value)) teams.push(value);
            });
            if (teams.length === 1) return teams[0];
            if (teams.length > 1) {
                const ranked = teams
                    .map((t) => ({
                        t,
                        count: extractTitansFromBattleTeam(t).length,
                        safe: battleTeamSlotsAreRuntimeSafe(t),
                    }))
                    .sort((a, b) => (Number(b.safe) - Number(a.safe)) || (b.count - a.count));
                return ranked[0]?.t || teams[0];
            }
            const seen = new Set();
            const queue = [mediator, findPopupHostingMediator(mediator)].filter(Boolean);
            while (queue.length) {
                const node = queue.shift();
                if (!node || typeof node !== 'object' || seen.has(node)) continue;
                seen.add(node);
                if (isLikelyBattleTeam(node)) return node;
                for (const value of safeObjectValues(node)) {
                    if (value && typeof value === 'object') queue.push(value);
                }
                if (seen.size > 120) break;
            }
            const popup = findPopupHostingMediator(mediator);
            if (popup) {
                const seenPopup = new Set();
                const queue2 = [popup];
                while (queue2.length) {
                    const node = queue2.shift();
                    if (!node || typeof node !== 'object' || seenPopup.has(node)) continue;
                    seenPopup.add(node);
                    if (isLikelyBattleTeam(node)) return node;
                    for (const value of safeObjectValues(node)) {
                        if (value && typeof value === 'object') queue2.push(value);
                    }
                    if (seenPopup.size > 160) break;
                }
            }
            return null;
        }

        function collectLiveBattleTickTargets() {
            const targets = [];
            const seen = new Set();
            const consider = (obj) => {
                if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
                seen.add(obj);
                if (obj.wd && typeof obj.UPk === 'function' && !obj.Bpb) {
                    targets.push(obj);
                }
            };
            const walk = (root, depth) => {
                if (!root || depth > 14 || typeof root !== 'object') return;
                if (seen.has(root) && depth > 0) return;
                consider(root);
                for (const value of safeObjectValues(root)) {
                    walk(value, depth + 1);
                }
            };
            const roots = [
                gameModelInstance(),
                getPopupManager(),
                window.__ahToeLiveSequence,
                window.__ahToeLiveThread,
            ].filter(Boolean);
            for (const root of roots) walk(root, 0);
            for (const viewClass of [
                'game.mediator.gui.popup.battle.GameBattleView',
                'game.mediator.gui.popup.battle.BattleViewScreen',
            ]) {
                for (const popup of getOpenPopupsByClass(viewClass)) walk(popup, 0);
            }
            return targets;
        }

        function tickAllLiveBattleWorlds() {
            const targets = collectLiveBattleTickTargets();
            let ticked = 0;
            for (const target of targets) {
                try {
                    target.MGd = true;
                    target.UPk();
                    ticked += 1;
                } catch (_) { /* ignore */ }
            }
            return { found: targets.length, ticked };
        }

        function nudgeAllLiveBattleWaves(noFastSkip) {
            if (!noFastSkip) return 0;
            let nudged = 0;
            const seen = new Set();
            const walk = (obj, depth) => {
                if (!obj || depth > 14 || typeof obj !== 'object' || seen.has(obj)) return;
                seen.add(obj);
                if ((typeof obj.oBe === 'function' || typeof obj.EAe === 'function') && (obj.mc?.nd || obj.mc?.pd)) {
                    if (nudgeToeBattleClock(obj, 1 / 60)) nudged += 1;
                }
                forEachObjectValue(obj, (child) => walk(child, depth + 1));
            };
            walk(gameModelInstance(), 0);
            const manager = getPopupManager();
            if (manager) walk(manager, 0);
            return nudged;
        }

        function teamUnitIds(team) {
            const extracted = extractTitansFromBattleTeam(team);
            if (extracted.length >= 5) return extracted.slice(0, 5);
            const units = callSemantic(team, 'get_units');
            const list = Array.isArray(units)
                ? units
                : (Array.isArray(team?.yC) ? team.yC : (Array.isArray(team?.tC) ? team.tC : []));
            const ids = [];
            for (const unit of list) {
                if (unit == null) continue;
                if (typeof unit === 'number' || typeof unit === 'string') {
                    const n = Number(unit);
                    if (n >= TITAN_ID_MIN) ids.push(n);
                    continue;
                }
                const fromEntry = titanIdFromEntry(unit);
                if (fromEntry >= TITAN_ID_MIN) {
                    ids.push(fromEntry);
                    continue;
                }
                const n = Number(typeof unit?.G === 'function' ? unit.G() : (unit.id ?? unit._id));
                if (n >= TITAN_ID_MIN) ids.push(n);
            }
            return ids.slice(0, 5);
        }

        function toeTeamTitanIds(team) {
            const ids = teamUnitIds(team);
            return ids.length === 5 ? ids : extractTitansFromBattleTeam(team).slice(0, 5);
        }

        function toeCommandHasResponse(command) {
            try {
                return command?.result?.Za?.() != null;
            } catch (error) {
                return false;
            }
        }

        // Loss salvage listens on checkChangeSend and Events.emit waits for it.
        // A losing first team then sits there for minutes, the submit timer fires,
        // and the later winning retry is not held so it looks like only retries work.
        function isToeLiveEndBypassActive() {
            return !!(Number(window.AH_TOE_LIVE_BATTLE) > 0 || window.AH_TOE_END_SUBMIT_PENDING);
        }

        function installToeLiveSendBypass() {
            const Events = window.HWHFuncs?.Events;
            if (!Events || typeof Events.emit !== 'function') return;
            if (Events.emit.__ahToeArenaLiveBypassOuter) return;
            let original = Events.emit;
            if (original.__ahToeArenaLiveInner) {
                original = original.__ahToeArenaLiveInner;
            }
            const bound = original.bind(Events);
            const wrapped = async function ahToeArenaLiveEmitOuter(event, ...args) {
                const call = args[1];
                const callsIdent = args[2];
                if (event === 'checkChangeSend' && isToeEndBattleSend(call, callsIdent) && isToeLiveEndBypassActive()) {
                    if (toeEndMustWaitForReseedProof(call)) {
                        console.warn(`[${EXTENSION_NAME}] ToE end blocked — no battleSeed proof on progress (waiting for live reseed)`);
                        rescheduleToeLiveAfterBlockedEnd();
                        return true;
                    }
                    console.log(`[${EXTENSION_NAME}] live ToE end — sending without salvage`);
                    try {
                        toeEndSentHook?.();
                    } catch (hookError) {
                        console.warn(`[${EXTENSION_NAME}] toeEndSentHook failed:`, hookError);
                    }
                    return true;
                }
                return bound(event, ...args);
            };
            wrapped.__ahToeArenaLiveBypass = true;
            wrapped.__ahToeArenaLiveBypassOuter = true;
            wrapped.__ahToeArenaLiveInner = bound;
            wrapped.__ahToeLiveBypass = true;
            Events.emit = wrapped;
        }

        let toeEndXhrWatchDepth = 0;
        let toeEndXhrWatchOriginal = null;

        function installToeEndXhrWatch(onResponse) {
            const originalSend = XMLHttpRequest.prototype.send;
            if (toeEndXhrWatchDepth === 0) {
                toeEndXhrWatchOriginal = originalSend;
                XMLHttpRequest.prototype.send = function ahToeEndXhrSend(body) {
                    let parsed = null;
                    let sawEnd = false;
                    let blockEnd = false;
                    try {
                        const text = typeof body === 'string' ? body : null;
                        parsed = text ? JSON.parse(text) : null;
                        for (const call of parsed?.calls || []) {
                            if (!isToeEndBattleSend(call, null)) continue;
                            sawEnd = true;
                            if (window.AH_TOE_LIVE_BATTLE && toeEndMustWaitForReseedProof(call)) {
                                blockEnd = true;
                                break;
                            }
                            normalizeToeEndCallArgs(call);
                        }
                        if (!blockEnd && sawEnd && parsed) body = JSON.stringify(parsed);
                    } catch (_) { /* ignore */ }
                    if (blockEnd && window.AH_TOE_LIVE_BATTLE) {
                        console.warn(`[${EXTENSION_NAME}] ToE end XHR blocked — waiting for battleSeed_next`);
                        rescheduleToeLiveAfterBlockedEnd();
                        return;
                    }
                    if (sawEnd && window.AH_TOE_LIVE_BATTLE) {
                        const xhr = this;
                        const absorb = () => {
                            if (xhr.readyState !== 4 || xhr.status !== 200) return;
                            try {
                                let raw = xhr.response;
                                if (raw == null && xhr.responseText) raw = xhr.responseText;
                                if (typeof raw === 'string') raw = JSON.parse(raw);
                                for (const row of raw?.results || []) {
                                    const response = row?.result?.response;
                                    if (!response || typeof response !== 'object') continue;
                                    if (response.attackScore == null && response.attackScoreEarned == null && response.scoreEarned == null) {
                                        continue;
                                    }
                                    if (typeof onResponse === 'function') {
                                        onResponse(toeOutcomeFromResponseBody(response, null), row?.error || null);
                                    }
                                }
                            } catch (error) {
                                console.warn(`[${EXTENSION_NAME}] ToE end XHR capture failed:`, error);
                            }
                        };
                        xhr.addEventListener('load', absorb, { once: true });
                    }
                    return toeEndXhrWatchOriginal.call(this, body);
                };
            }
            toeEndXhrWatchDepth += 1;
            return () => {
                toeEndXhrWatchDepth = Math.max(0, toeEndXhrWatchDepth - 1);
                if (toeEndXhrWatchDepth === 0 && toeEndXhrWatchOriginal) {
                    XMLHttpRequest.prototype.send = toeEndXhrWatchOriginal;
                    toeEndXhrWatchOriginal = null;
                }
            };
        }

        let toeEndSentHook = null;
        let toeEndResponseHook = null;

        function mergeToeOutcomes(primary, secondary) {
            const a = primary && typeof primary === 'object' ? primary : null;
            const b = secondary && typeof secondary === 'object' ? secondary : null;
            if (!a && !b) {
                return { ok: false, win: null, stars: null, attackScoreEarned: null, attackScore: null };
            }
            const pick = (left, right) => (left != null && left !== '' ? left : right ?? null);
            const pickBool = (left, right) => (
                typeof left === 'boolean' ? left : (typeof right === 'boolean' ? right : null)
            );
            return {
                ok: !!(a?.ok || b?.ok),
                win: pickBool(a?.win, b?.win),
                stars: pick(a?.stars, b?.stars),
                attackScoreEarned: pick(a?.attackScoreEarned, b?.attackScoreEarned),
                attackScore: pick(a?.attackScore, b?.attackScore),
            };
        }

        function toeOutcomeFromResponse(call, response) {
            const body = response && typeof response === 'object' ? response : null;
            const args = call?.args && typeof call.args === 'object' ? call.args : {};
            const rivalId = args.rivalId ?? args.enemyId ?? args.userId ?? null;
            const sent = args.result && typeof args.result === 'object' ? args.result : args;
            const replayResult = body?.replay?.result ?? body?.result?.replay?.result;
            const nested = rivalId != null
                ? (body?.rivals?.[String(rivalId)] || body?.defenders?.[String(rivalId)] || null)
                : null;
            const win = typeof replayResult?.win === 'boolean'
                ? replayResult.win
                : (typeof sent?.win === 'boolean'
                    ? sent.win
                    : (typeof nested?.win === 'boolean' ? nested.win : null));
            const attackScoreEarned = body?.attackScoreEarned
                ?? nested?.attackScoreEarned
                ?? sent?.attackScoreEarned
                ?? null;
            const attackScore = body?.attackScore
                ?? body?.attackScoreEarned
                ?? body?.scoreEarned
                ?? nested?.attackScore
                ?? nested?.attackScoreEarned
                ?? sent?.attackScore
                ?? sent?.attackScoreEarned
                ?? sent?.scoreEarned
                ?? null;
            return {
                ok: true,
                win,
                stars: replayResult?.stars ?? sent?.stars ?? nested?.stars ?? null,
                attackScoreEarned,
                attackScore,
            };
        }

        function resetLiveToeThread(thread) {
            if (!thread || typeof thread !== 'object') return;
            thread.__ahToeFinished = false;
            thread.__ahToeFknCalled = false;
            thread.__ahToeDriveActive = false;
        }

        function toeThreadReadiness(thread) {
            if (!thread || typeof thread !== 'object') return 0;
            let score = 1;
            if (thread.wd) score += 5;
            if (typeof thread.UPk === 'function') score += 2;
            if (findLiveToeBattleWave(thread)) score += 3;
            if (thread.Bpb) score -= 4;
            return score;
        }

        function collectToeBattleThreadCandidates() {
            const hits = [];
            const seenObj = new Set();
            const walk = (obj, depth) => {
                if (!obj || depth > 9 || typeof obj !== 'object' || seenObj.has(obj)) return;
                seenObj.add(obj);
                if (isToeBattleThreadObject(obj)) hits.push(obj);
                for (const value of safeObjectValues(obj)) walk(value, depth + 1);
            };
            walk(gameModelInstance(), 0);
            walk(window.__ahToeLiveSequence, 0);
            if (window.__ahToeLiveThread && typeof window.__ahToeLiveThread === 'object') {
                hits.push(window.__ahToeLiveThread);
            }
            const uniq = [];
            const seen = new Set();
            for (const t of hits) {
                if (!t || seen.has(t)) continue;
                seen.add(t);
                uniq.push(t);
            }
            return uniq;
        }

        function findToeBattleTickTarget(thread) {
            if (!thread || typeof thread !== 'object') return null;
            if (thread.wd && typeof thread.UPk === 'function' && !thread.Bpb) return thread;
            let target = null;
            const seen = new Set();
            const walk = (obj, depth) => {
                if (target || !obj || depth > 10 || typeof obj !== 'object' || seen.has(obj)) return;
                seen.add(obj);
                if (obj.wd && typeof obj.UPk === 'function' && !obj.Bpb) {
                    target = obj;
                    return;
                }
                forEachObjectValue(obj, (child) => walk(child, depth + 1));
            };
            walk(thread, 0);
            return target;
        }

        function walkForToeBattleThread(root, maxDepth = 9) {
            let found = null;
            const seen = new Set();
            const walk = (obj, depth) => {
                if (found || !obj || depth > maxDepth || typeof obj !== 'object' || seen.has(obj)) return;
                seen.add(obj);
                if (isToeBattleThreadObject(obj)) {
                    found = obj;
                    return;
                }
                for (const value of safeObjectValues(obj)) walk(value, depth + 1);
            };
            walk(root, 0);
            return found;
        }

        function findToeBattleThreadFromOpenView() {
            return resolveBattleThreadFromViewGetter() || (() => {
                const viewClasses = [
                    'game.mediator.gui.popup.battle.GameBattleView',
                    'game.mediator.gui.popup.battle.BattleViewScreen',
                ];
                for (const viewClass of viewClasses) {
                    for (const popup of getOpenPopupsByClass(viewClass)) {
                        const hit = walkForToeBattleThread(popup, 8);
                        if (hit) return hit;
                    }
                }
                return null;
            })();
        }

        function findToeBattleThreadOnSequence() {
            return window.__ahToeLiveSequence
                ? walkForToeBattleThread(window.__ahToeLiveSequence, 9)
                : null;
        }

        function findActiveToeBattleThread() {
            const candidates = [];
            const add = (t) => { if (t && !candidates.includes(t)) candidates.push(t); };
            add(window.__ahToeRunnableThread);
            add(resolveBattleThreadFromViewGetter());
            add(findToeBattleThreadFromOpenView());
            add(findToeBattleThreadOnSequence());
            add(window.__ahToeLiveThread);
            if (isToeBattleScreenOpen()) {
                for (const t of collectToeBattleThreadCandidates()) add(t);
            }
            if (!candidates.length) return null;
            candidates.sort((a, b) => toeThreadReadiness(b) - toeThreadReadiness(a));
            const best = candidates[0];
            if (best) {
                window.__ahToeLiveThread = best;
                rememberToeRunnableThread(best);
            }
            return best;
        }

        function primaryToeBattleThread(fallback) {
            const fbScore = fallback ? toeThreadReadiness(fallback) : 0;
            const run = window.__ahToeRunnableThread;
            const runScore = run ? toeThreadReadiness(run) : 0;
            if (run && runScore >= 6 && runScore >= fbScore) return run;
            if (fallback && fbScore >= 6) {
                rememberToeRunnableThread(fallback);
                return fallback;
            }
            const found = findActiveToeBattleThread();
            if (found && toeThreadReadiness(found) >= fbScore) return found;
            return fallback || found || run || null;
        }

        function resolveToeAttackTeamFromArenaModel(arena, player) {
            if (!arena && !player) return null;
            const roots = [arena, player].filter(Boolean);
            let best = null;
            let bestCount = 0;
            const consider = (value) => {
                if (!isLikelyBattleTeam(value)) return;
                const count = extractTitansFromBattleTeam(value).length;
                if (count > bestCount) {
                    best = value;
                    bestCount = count;
                }
            };
            for (const root of roots) {
                forEachObjectValue(root, consider);
            }
            return bestCount > 0 ? best : null;
        }

        function scheduleKickLiveToeDrive() {
            if (!window.AH_TOE_LIVE_BATTLE) return;
            const kick = (attempt) => {
                if (!window.AH_TOE_LIVE_BATTLE || attempt > 150) return;
                const thread = primaryToeBattleThread(window.__ahToeLiveThread);
                const ready = thread && toeThreadReadiness(thread) >= 6;
                if (thread && ready) {
                    if (attempt >= 80 && !findLiveToeBattleWave(thread)) {
                        console.warn(`[${EXTENSION_NAME}] ToE battle thread has no wave yet — ticking UPk until battleSeed_next`);
                    }
                    beginLiveToeBattleDrive(thread, null, null);
                    if (toeBattleUiReadyForAuto(thread) && !window.__ahToeBattleAutoLogShown) {
                        enableLiveToeBattleAuto(thread, { quiet: false });
                    }
                    return;
                }
                if (thread && !ready && attempt === 0) {
                    beginLiveToeBattleDrive(thread, null, null);
                }
                if (thread && !ready) {
                    setTimeout(() => kick(attempt + 1), 100);
                    return;
                }
                if (attempt >= 140) {
                    console.warn(`[${EXTENSION_NAME}] ToE battle thread not found after ${attempt * 100}ms — is Titan Arena loaded?`);
                }
                setTimeout(() => kick(attempt + 1), 100);
            };
            setTimeout(() => kick(0), 50);
        }

        async function waitForPriorLiveToe(maxWaitMs = 120000) {
            const deadline = Date.now() + maxWaitMs;
            while (Number(window.AH_TOE_LIVE_BATTLE) > 0 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (Number(window.AH_TOE_LIVE_BATTLE) > 0) {
                console.warn(`[${EXTENSION_NAME}] clearing stale AH_TOE_LIVE_BATTLE counter`);
                window.AH_TOE_LIVE_BATTLE = 0;
            }
        }

        function installToeEndResponseWatch() {
            const Events = window.HWHFuncs?.Events;
            if (!Events?.on || Events.__ahToeEndWatch) return;
            Events.on('checkChangeResponse', (_xhr, call, callsIdent) => {
                if (typeof toeEndResponseHook !== 'function') return;
                if (!isToeEndBattleResponse(call, callsIdent)) return;
                const error = call.result?.error;
                if (error) {
                    toeEndResponseHook(null, error);
                    return;
                }
                toeEndResponseHook(toeOutcomeFromResponse(call, call.result?.response || null), null);
            });
            Events.__ahToeEndWatch = true;
        }

        function installToeSequenceLink() {
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const proto = Sequence?.prototype;
            if (!proto || proto.__ahToeSdn) return;
            if (typeof proto.sDn === 'function') {
                const original = proto.sDn;
                proto.sDn = function ahToeSdn(command) {
                    window.__ahToeLiveSequence = this;
                    const result = original.apply(this, arguments);
                    if (window.AH_TOE_LIVE_BATTLE) scheduleKickLiveToeDrive();
                    return result;
                };
                proto.__ahToeSdn = true;
                return;
            }
            if (typeof proto.start === 'function') {
                const originalStart = proto.start;
                proto.start = function ahToeStart() {
                    window.__ahToeLiveSequence = this;
                    const result = originalStart.apply(this, arguments);
                    if (window.AH_TOE_LIVE_BATTLE) scheduleKickLiveToeDrive();
                    return result;
                };
                proto.__ahToeSdn = true;
            }
        }

        // Fkn attaches the finish callback after the end command returns. If that
        // command already finished inside the send, the callback never runs.
        function installToeFknBridge() {
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const proto = Sequence?.prototype;
            if (!proto || proto.__ahToeFkn || typeof proto.Fkn !== 'function') return;
            const originalFkn = proto.Fkn;
            proto.Fkn = function ahToeFkn(battle) {
                if (battle?.__ahToeFknCalled) return;
                if (battle) battle.__ahToeFknCalled = true;
                this.__ahToeCibRan = false;
                if (window.AH_TOE_LIVE_BATTLE) window.AH_TOE_END_SUBMIT_PENDING = true;
                if (typeof toeEndSentHook === 'function') toeEndSentHook();
                const list = findToeCommandList(gameModelInstance());
                const End = findClass('game.mechanics.titan_arena.model.command.CommandTitanArenaEndBattle');
                const listProto = list?.__class__?.prototype;
                let key = null;
                if (listProto && End?.name) {
                    for (const name of Object.getOwnPropertyNames(listProto)) {
                        const fn = listProto[name];
                        if (typeof fn !== 'function') continue;
                        if (Function.prototype.toString.call(fn).includes(`new ${End.name}`)) {
                            key = name;
                            break;
                        }
                    }
                }
                const originalSend = key ? listProto[key] : null;
                let command = null;
                if (originalSend) {
                    listProto[key] = function ahToeCaptureEnd() {
                        command = originalSend.apply(this, arguments);
                        return command;
                    };
                }
                try {
                    const result = originalFkn.apply(this, arguments);
                    if (command && !this.__ahToeCibRan && toeCommandHasResponse(command)) {
                        const sequence = this;
                        const finished = command;
                        setTimeout(() => {
                            if (sequence.__ahToeCibRan) return;
                            console.log(`[${EXTENSION_NAME}] ToE end finished before its callback, delivering it`);
                            try {
                                if (!invokeToeFinishHandler(sequence, finished)) {
                                    console.warn(`[${EXTENSION_NAME}] ToE end delivery skipped — no finish handler`);
                                }
                            } catch (error) {
                                console.warn(`[${EXTENSION_NAME}] ToE end delivery failed:`, error);
                            }
                        }, 0);
                    }
                    return result;
                } finally {
                    if (originalSend) listProto[key] = originalSend;
                }
            };
            proto.__ahToeFkn = true;
        }

        // EAe nudges the battle clock with Ub() while time is still 0. That nudge
        // reads a null view on the first fight and throws, so the loss never submits.
        function installToeSafeSkip() {
            const Wave = findClass('game.battle.controller.thread.Battle');
            const proto = Wave?.prototype;
            if (!proto || proto.__ahToeSafeSkip) return;
            if (typeof proto.EAe === 'function') {
                const original = proto.EAe;
                proto.EAe = function ahToeSafeEAe() {
                    const nd = this.mc?.nd;
                    if (!this.mc || !nd || !this.Psa || !this.wd) return;
                    if (!(Number(nd.time) > 0)) {
                        try { nd.time = 1e-6; } catch (error) { /* view clock is not writable yet */ }
                    }
                    if (!(Number(nd.time) > 0)) return;
                    return original.apply(this, arguments);
                };
                proto.__ahToeSafeSkip = true;
                return;
            }
            if (typeof proto.oBe === 'function') {
                const original = proto.oBe;
                proto.oBe = function ahToeSafeOBe() {
                    const clock = this.mc?.pd || this.mc?.nd;
                    if (!this.mc || !clock || !this.wd) return;
                    if (!(Number(clock.time) > 0)) {
                        try { clock.time = 1e-6; } catch (error) { /* clock not writable yet */ }
                    }
                    if (!(Number(clock.time) > 0)) return;
                    return original.apply(this, arguments);
                };
                proto.__ahToeSafeSkip = true;
            }
        }

        const TOE_DRIVE_VER = 4;
        let toeLiveAttackTail = Promise.resolve();

        function findLiveToeBattleWave(thread) {
            const BattleCls = findClass('game.battle.controller.thread.Battle');
            if (!thread) return null;
            if (thread.FG && (typeof thread.FG.oBe === 'function' || typeof thread.FG.EAe === 'function')) {
                return thread.FG;
            }
            let wave = null;
            const seen = new Set();
            const walk = (obj, depth) => {
                if (wave || !obj || depth > 10 || typeof obj !== 'object' || seen.has(obj)) return;
                seen.add(obj);
                const name = classNameOf(obj);
                const looksLikeWave = (
                    typeof obj.oBe === 'function' || typeof obj.EAe === 'function'
                ) && (obj.mc?.nd || obj.mc?.pd || obj.wd);
                if (looksLikeWave) {
                    wave = obj;
                    return;
                }
                if (name === 'game.battle.controller.thread.Battle' || (BattleCls && obj?.__class__ === BattleCls)) {
                    wave = obj;
                    return;
                }
                forEachObjectValue(obj, (value) => walk(value, depth + 1));
            };
            walk(thread, 0);
            return wave;
        }

        function tickLiveToeBattleSim(thread, options = {}) {
            if (!thread) return { wave: null, acted: false, wd: false };
            const noFastSkip = options.noFastSkip === true;
            let acted = false;
            thread.MGd = true;
            const wave = findLiveToeBattleWave(thread);
            if (wave) {
                wave.MGd = true;
                if (noFastSkip) {
                    if (advanceLiveToeWave(wave, thread)) acted = true;
                } else if (typeof wave.oBe === 'function') {
                    wave.oBe();
                    acted = true;
                } else if (typeof wave.EAe === 'function') {
                    wave.EAe();
                    acted = true;
                }
            }
            const tickTarget = findToeBattleTickTarget(thread);
            if (tickTarget) {
                tickTarget.MGd = true;
                tickTarget.UPk();
                acted = true;
            }
            if (typeof thread.Dm === 'function') {
                try {
                    thread.Dm(1 / 30);
                    acted = true;
                } catch (_) { /* ignore */ }
            }
            let bulk = null;
            if (!acted && noFastSkip) {
                bulk = tickAllLiveBattleWorlds();
                if (bulk.ticked > 0) acted = true;
                if (bulk.ticked > 0) nudgeAllLiveBattleWaves(true);
            }
            return {
                wave,
                acted,
                wd: !!thread.wd || !!tickTarget?.wd || !!(bulk && bulk.ticked > 0),
            };
        }

        function nudgeToeBattleClock(wave, deltaSec = 1 / 30) {
            if (!wave) return false;
            const clock = wave.mc?.pd || wave.mc?.nd;
            if (!clock) return false;
            try {
                const t = Number(clock.time);
                if (!Number.isFinite(t)) return false;
                clock.time = t + deltaSec;
                return true;
            } catch (_) {
                return false;
            }
        }

        function advanceLiveToeWave(wave, thread) {
            if (!wave) return false;
            let ok = false;
            wave.MGd = true;
            if (nudgeToeBattleClock(wave, 1 / 30)) ok = true;
            const clock = wave.mc?.pd || wave.mc?.nd;
            if (clock && !(Number(clock.time) > 0)) {
                try {
                    clock.time = 1e-4;
                    ok = true;
                } catch (_) { /* ignore */ }
            }
            if (typeof wave.Ub === 'function') {
                try {
                    wave.Ub(1 / 60);
                    ok = true;
                } catch (_) { /* ignore */ }
            }
            if (thread && typeof thread.UPk === 'function') {
                try {
                    thread.UPk();
                    ok = true;
                } catch (_) { /* ignore */ }
            }
            return ok;
        }

        function driveLiveToeBattleForward(thread, attempt, state = {}) {
            thread = primaryToeBattleThread(thread || window.__ahToeLiveThread);
            if (!thread || attempt > 600) return;
            if (window.AH_TOE_LIVE_BATTLE) window.__ahToeLiveThread = thread;
            let readiness = toeThreadReadiness(thread);
            if (readiness < 6) {
                const bulk = tickAllLiveBattleWorlds();
                nudgeAllLiveBattleWaves(true);
                const swap = primaryToeBattleThread(thread);
                if (swap && swap !== thread) {
                    thread = swap;
                    rememberToeRunnableThread(thread);
                }
                readiness = toeThreadReadiness(thread);
                if (attempt % 20 === 0) {
                    const waves = nudgeAllLiveBattleWaves(true);
                    console.log(`[${EXTENSION_NAME}] ToE pulsing battle sim`, {
                        attempt,
                        readiness,
                        controllers: bulk,
                        waves,
                        rs: window.__ahToeLiveReseedSession?.rs?.length || 0,
                    });
                }
                if (readiness < 6 && bulk.ticked === 0 && attempt > 120) {
                    setTimeout(() => driveLiveToeBattleForward(thread, attempt + 1, state), 200);
                    return;
                }
                if (readiness < 6 && bulk.ticked === 0) {
                    setTimeout(() => driveLiveToeBattleForward(thread, attempt + 1, state), 100);
                    return;
                }
            }
            const session = window.__ahToeLiveReseedSession;
            const waitReseed = shouldHoldToeEndForReseedPace();
            const submitAuto = !!(window.__ahToeLiveSubmitAuto || window.__ahToeRealtimeAutoOnly);
            const seedFast = !!window.__ahToeSeedSubmitFast;
            const noFastSkip = waitReseed;
            if (thread.__ahToeFinished && noFastSkip) {
                thread.__ahToeFinished = false;
            }
            if (thread.__ahToeFinished && !noFastSkip) return;
            try {
                if (attempt === 0) {
                    enableLiveToeBattleAuto(thread, { quiet: false });
                } else {
                    thread.MGd = true;
                    const waveOnly = findLiveToeBattleWave(thread);
                    if (waveOnly) waveOnly.MGd = true;
                }
                const tick = tickLiveToeBattleSim(thread, { noFastSkip });
                const wave = tick.wave;
                if (noFastSkip) {
                    const battleUiReady = toeBattleUiReadyForAuto(thread);
                    if (battleUiReady && (attempt === 0 || attempt % 20 === 0)) {
                        enableLiveToeBattleAuto(thread, { quiet: attempt !== 0 });
                    }
                    if (attempt % 15 === 0) {
                        const n = session?.rs?.length || 0;
                        console.log(
                            `[${EXTENSION_NAME}] ToE waiting reseed — live sim (no fast-skip), battleSeed_next: ${n}`,
                            {
                                attempt,
                                seedFast,
                                wave: !!wave,
                                wd: !!tick.wd,
                                tick: tick.acted,
                                ready: toeThreadReadiness(thread),
                            },
                        );
                    }
                } else if (wave) {
                    const clock = wave.mc?.pd || wave.mc?.nd;
                    if (Number(clock?.time) > 0 && !state.forwarded) {
                        state.forwarded = true;
                        console.log(`[${EXTENSION_NAME}] ToE battle fast-forward (attempt ${attempt})`);
                    }
                } else if (attempt >= 6) {
                    tickLiveToeBattleSim(thread, { noFastSkip: false });
                }
            } catch (error) {
                if (!state.warned) {
                    state.warned = true;
                    console.warn(`[${EXTENSION_NAME}] ToE auto submit failed:`, error);
                }
            }
            const tickMs = seedFast && noFastSkip ? 80 : (noFastSkip ? 400 : 250);
            setTimeout(() => driveLiveToeBattleForward(thread, attempt + 1, state), tickMs);
        }

        function beginLiveToeBattleDrive(thread, arg, skipKey) {
            if (!window.AH_TOE_LIVE_BATTLE || !thread) return;
            if (thread.__ahToeDriveActive) return;
            thread.__ahToeDriveActive = true;
            window.__ahToeLiveThread = thread;
            resetLiveToeThread(thread);
            thread.__ahToeDriveActive = true;
            thread.MGd = true;
            const state = {};
            setTimeout(() => driveLiveToeBattleForward(thread, 0, state), 50);
        }

        function forceLiveToeEndAfterTimeout() {
            try {
                const sequence = window.__ahToeLiveSequence;
                const thread = findActiveToeBattleThread();
                if (!window.AH_TOE_LIVE_BATTLE || !sequence || !thread || typeof sequence.Fkn !== 'function') {
                    return;
                }
                console.warn(`[${EXTENSION_NAME}] ToE submit timed out — forcing end send`);
                thread.__ahToeFinished = true;
                if (window.AH_TOE_LIVE_BATTLE) window.AH_TOE_END_SUBMIT_PENDING = true;
                sequence.Fkn(thread);
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] ToE forced end failed:`, error);
            }
        }

        function unwrapToeStartFn(fn) {
            let cur = fn;
            const seen = new Set();
            while (cur && typeof cur === 'function' && !seen.has(cur)) {
                seen.add(cur);
                const next = cur.__ahToeOrigStart || cur.__ahToeOriginal;
                if (!next || next === cur) break;
                cur = next;
            }
            return cur;
        }

        function installToeThreadDrive(proto) {
            if (!proto || proto.__ahToeDriveVer === TOE_DRIVE_VER) return;
            const attach = (key) => {
                if (typeof proto[key] !== 'function') return false;
                const store = proto.__ahToeOrigStart || (proto.__ahToeOrigStart = {});
                if (!store[key]) store[key] = unwrapToeStartFn(proto[key]);
                const original = store[key];
                proto[key] = function ahToeLiveStart() {
                    window.__ahToeLiveThread = this;
                    // Do not set gCb/fCb — that skips battle view/world init and leaves wd unset (no battleSeed_next).
                    const result = original.apply(this, arguments);
                    beginLiveToeBattleDrive(this, null, null);
                    return result;
                };
                proto[key].__ahToeOrigStart = original;
                return true;
            };
            let attached = attach('wQ') || attach('vQ') || attach('Dm');
            if (!attached) {
                for (const key of Object.getOwnPropertyNames(proto)) {
                    if (key.startsWith('ahToe') || key === 'constructor') continue;
                    const fn = proto[key];
                    if (typeof fn !== 'function' || fn.length !== 1) continue;
                    const src = Function.prototype.toString.call(fn);
                    if ((src.includes('gCb') || src.includes('fCb') || src.includes('Battle')) && attach(key)) {
                        attached = true;
                        console.log(`[${EXTENSION_NAME}] ToE thread drive hooked on ${key}`);
                        break;
                    }
                }
            }
            if (!attached) {
                console.warn(`[${EXTENSION_NAME}] ToE thread drive hooks missing — scheduleKick will tick the battle thread`);
            }
            proto.__ahToeDriveVer = TOE_DRIVE_VER;
            proto.__ahToeAutoSubmit = true;
        }

        function installToeAutoSubmit() {
            installToeLiveSendBypass();
            installToeLiveReseedWatch();
            installToeSafeSkip();
            installToeFknBridge();
            installToeSequenceLink();
            installToeEndResponseWatch();
            const Thread = findClass('game.battle.controller.thread.TitanArenaBattleThread');
            const proto = Thread?.prototype;
            installToeThreadDrive(proto);
            if (proto && !proto.__ahToeFinishMark && typeof proto.xBj === 'function') {
                const originalXBj = proto.xBj;
                proto.xBj = function ahToeXBj() {
                    this.__ahToeFinished = true;
                    const result = originalXBj.apply(this, arguments);
                    // Elc keeps one callback. If that callback is not the submit,
                    // the fight ends and titanArenaEndBattle is never sent.
                    if (window.AH_TOE_LIVE_BATTLE && !this.__ahToeFknCalled) {
                        if (shouldHoldToeEndForReseedPace()) {
                            console.log(`[${EXTENSION_NAME}] ToE UI finished — pacing for server reseed before submit`);
                            this.__ahToeFinished = false;
                            return result;
                        }
                        enableLiveToeBattleAuto(this, { quiet: true });
                        submitLiveToeEndBattle(this);
                    }
                    return result;
                };
                proto.__ahToeFinishMark = true;
            } else if (proto && !proto.__ahToeFinishMark) {
                const Battle = findClass('game.battle.controller.thread.Battle');
                const finishHook = findPrototypeMethodWithKey(Battle?.prototype, (_k, fn) => {
                    if (fn.length !== 0) return false;
                    const src = Function.prototype.toString.call(fn);
                    return src.includes('this.RF=!0') && src.includes('controller.stop');
                });
                if (finishHook) {
                    const { key, fn: originalFinish, proto: battleProto } = finishHook;
                    battleProto[key] = function ahToeBattleFinishMark() {
                        const result = originalFinish.apply(this, arguments);
                        if (window.AH_TOE_LIVE_BATTLE) {
                            const thread = this.ly || this.thread || null;
                            if (thread && typeof thread === 'object') {
                                thread.__ahToeFinished = true;
                            }
                        }
                        return result;
                    };
                    proto.__ahToeFinishMark = true;
                }
            }

            const RoundEnd = findClass('game.mechanics.titan_arena.mediator.TitanArenaRoundEndPopupMediator');
            const roundProto = RoundEnd?.prototype;
            if (roundProto && !roundProto.__ahToeAutoSkip && typeof roundProto.createPopup === 'function') {
                const originalCreate = roundProto.createPopup;
                roundProto.createPopup = function ahToeAutoRound() {
                    let popup;
                    try {
                        popup = originalCreate.apply(this, arguments);
                    } catch (error) {
                        console.warn(`[${EXTENSION_NAME}] ToE round createPopup failed:`, error);
                        return null;
                    }
                    const mediator = this;
                    setTimeout(() => {
                        try {
                            if (typeof mediator.$me === 'function') mediator.$me();
                        } catch (error) {
                            console.warn(`[${EXTENSION_NAME}] ToE round skip failed:`, error);
                        }
                    }, 0);
                    return popup;
                };
                roundProto.__ahToeAutoSkip = true;
            }
        }

        function startGameTitanArenaBattle(titans) {
            const mediator = findOpenTitanGatherMediator();
            if (!mediator) throw new Error('Open the ToE attack popup first');
            const player = resolveToeGatherPlayer(mediator);
            const enemy = resolveToeGatherEnemy(mediator);
            const team = resolveToeGatherAttackTeam(mediator);
            const arena = resolveToeGatherArena(mediator, player);
            if (!enemy || !team || !arena || !player) {
                const missing = [
                    !player && 'player',
                    !enemy && 'enemy',
                    !team && 'attackTeam',
                    !arena && 'arena',
                ].filter(Boolean).join(', ');
                throw new Error(`ToE battle starter is not available on the open popup (missing ${missing})`);
            }
            const applied = ensureToeGatherTeamTitans(team, player, titans, { allowGatherLineupFallback: false });
            if (applied.some((id, index) => id !== Number(titans[index]))) {
                throw new Error(`Selected combo was not applied (${applied.join(', ')})`);
            }
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const ctorName = Sequence?.name;
            const startBattle = findPrototypeMethod(arena, (_key, fn) => {
                const src = Function.prototype.toString.call(fn);
                return ctorName
                    ? src.includes(`new ${ctorName}(`) && src.includes('.start()')
                    : src.includes('.start()') && src.includes('this.player');
            });
            if (typeof startBattle !== 'function') throw new Error('ToE battle sequence was not found');
            return startBattle.call(arena, enemy, team);
        }

        function gameModelInstance() {
            const GameModel = findClass('game.model.GameModel');
            const key = findSemanticKey(GameModel?.__properties__, 'get_instance');
            if (!key || typeof GameModel[key] !== 'function') return null;
            return GameModel[key]();
        }

        function findPlayerTitanArena(model) {
            const player = model?.player;
            if (!player) return null;
            for (const value of Object.values(player)) {
                if (value?.__class__?.j === 'game.mechanics.titan_arena.model.PlayerTitanArenaData') {
                    return { player, arena: value };
                }
            }
            return null;
        }

        function findToeCommandList(model) {
            const wanted = 'game.mechanics.titan_arena.model.command.TitanArenaCommandList';
            for (const value of Object.values(model?.Ka || {})) {
                if (value?.__class__?.j === wanted) return value;
            }
            return null;
        }

        function commandWhenDone(command, timeoutMs, label) {
            return new Promise((resolve, reject) => {
                if (!command || typeof command.cc !== 'function') {
                    reject(new Error(`${label} did not return a command`));
                    return;
                }
                const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
                try {
                    command.cc(() => {
                        clearTimeout(timer);
                        resolve(command);
                    });
                } catch (error) {
                    clearTimeout(timer);
                    reject(error);
                }
            });
        }

        async function refreshToeRivals() {
            const model = gameModelInstance();
            const list = findToeCommandList(model);
            const GetStatus = findClass('game.mechanics.titan_arena.model.command.CommandTitanArenaGetStatus');
            if (!list || !GetStatus?.name) throw new Error('ToE status command is not available');
            const refresh = findPrototypeMethod(list, (_key, fn) => (
                fn.length === 0 && Function.prototype.toString.call(fn).includes(`new ${GetStatus.name}`)
            ));
            if (typeof refresh !== 'function') throw new Error('ToE status refresh was not found');
            await commandWhenDone(refresh.call(list), 30000, 'ToE status');
            return findPlayerTitanArena(model);
        }

        function findToeRival(arena, rivalId) {
            const rivals = callSemantic(arena, 'get_rivals');
            const wanted = String(rivalId);
            const list = Array.isArray(rivals) ? rivals : [];
            for (const enemy of list) {
                const raw = callSemantic(enemy, 'get_rawData') || {};
                const gid = typeof enemy?.G === 'function' ? String(enemy.G()) : '';
                const rawId = raw.userId != null ? String(raw.userId) : '';
                if (gid === wanted || rawId === wanted) return { enemy, raw };
            }
            return null;
        }

        async function loadToeStatus() {
            const response = await Send({
                calls: [{ name: 'titanArenaGetStatus', args: {}, ident: 'titanArenaGetStatus' }],
            });
            const body = response?.results?.find((row) => row.ident === 'titanArenaGetStatus')?.result?.response
                || response?.results?.[0]?.result?.response;
            if (!body || typeof body !== 'object') throw new Error('ToE status was not returned');
            return body;
        }

        function rivalPayloadFromStatus(status, rivalId) {
            const rivals = status?.rivals;
            if (!rivals || typeof rivals !== 'object') return null;
            const wanted = String(rivalId);
            if (rivals[wanted]) return rivals[wanted];
            const numeric = Number(wanted);
            if (Number.isFinite(numeric) && rivals[numeric]) return rivals[numeric];
            return null;
        }

        function enemyFromStatusPayload(payload) {
            const Enemy = findClass('game.mechanics.titan_arena.model.PlayerTitanArenaEnemy');
            if (typeof Enemy !== 'function') throw new Error('ToE rival class was not found');
            return new Enemy(payload);
        }

        async function resolveToeRival(rivalId) {
            const model = gameModelInstance();
            const loaded = findPlayerTitanArena(model);
            if (!loaded?.arena || !loaded.player) throw new Error('ToE board is not loaded');
            const fromBoard = findToeRival(loaded.arena, rivalId);
            if (fromBoard) return { ...loaded, enemy: fromBoard.enemy, raw: fromBoard.raw };
            // Computer rivals stay off the in-memory board until the ToE popup rebuilds it.
            const payload = rivalPayloadFromStatus(await loadToeStatus(), rivalId);
            if (!payload) throw new Error(`ToE rival ${rivalId} is not on the board`);
            return { ...loaded, enemy: enemyFromStatusPayload(payload), raw: payload };
        }

        /** API seed-submit: status refresh + rival from board or getStatus (no attack popup). */
        async function resolveToeRivalForSeedSubmit(rivalId) {
            const wanted = String(rivalId);
            let model = gameModelInstance();
            let loaded = findPlayerTitanArena(model);
            if (!loaded?.player || !loaded.arena) {
                console.log(`[${EXTENSION_NAME}] ToE seed-submit — titanArenaGetStatus to load arena model`);
                try {
                    await refreshToeRivals();
                } catch (err) {
                    console.warn(`[${EXTENSION_NAME}] ToE status refresh failed:`, err);
                }
                model = gameModelInstance();
                loaded = findPlayerTitanArena(model);
            }
            if (!loaded?.player || !loaded.arena) {
                throw new Error(
                    'ToE client data missing — open Titan Arena on the map once (attack popup not required), then retry',
                );
            }
            const fromBoard = findToeRival(loaded.arena, wanted);
            if (fromBoard) {
                return { player: loaded.player, arena: loaded.arena, enemy: fromBoard.enemy, raw: fromBoard.raw };
            }
            const payload = rivalPayloadFromStatus(await loadToeStatus(), wanted);
            if (!payload) {
                throw new Error(`ToE rival ${wanted} is not in the current tier — refresh Titan Arena`);
            }
            return {
                player: loaded.player,
                arena: loaded.arena,
                enemy: enemyFromStatusPayload(payload),
                raw: payload,
            };
        }

        async function runToeClientFightFromGather(mediator, titans, rivalId, liveOpts = {}) {
            let player = resolveToeGatherPlayer(mediator);
            let enemy = resolveToeGatherEnemy(mediator);
            let arena = resolveToeGatherArena(mediator, player);
            let team = resolveToeGatherAttackTeam(mediator);
            const missing = [];
            if (!player) missing.push('player');
            if (!enemy) missing.push('enemy');
            if (!arena) missing.push('arena');
            if (!team) missing.push('team');
            if (missing.length) {
                const found = await resolveToeRivalForSeedSubmit(rivalId);
                if (!player && found.player) player = found.player;
                if (!arena && found.arena) arena = found.arena;
                if (!enemy && found.enemy) enemy = found.enemy;
                if (!team) {
                    team = resolveToeGatherAttackTeam(mediator);
                }
                if (!team) {
                    team = resolveToeAttackTeamFromArenaModel(arena, player);
                }
                if (!team) {
                    const Team = findClass('game.data.storage.battle.BattleTeam');
                    if (typeof Team !== 'function') {
                        throw new Error('ToE gather popup is incomplete and BattleTeam class was not found');
                    }
                    team = new Team();
                    console.warn(
                        `[${EXTENSION_NAME}] ToE using synthetic BattleTeam — place titans in gather slots if auto stalls`,
                    );
                } else {
                    console.log(`[${EXTENSION_NAME}] ToE gather team resolved after model fill-in`);
                }
                if (missing.length) {
                    console.warn(
                        `[${EXTENSION_NAME}] ToE gather popup partial — filled from arena model (missing: ${missing.join(', ')})`,
                    );
                }
            }
            if (!enemy || !team || !arena || !player) {
                throw new Error(
                    `ToE gather context incomplete (${missing.join(', ') || 'unknown'}) — open Titan Arena and this rival’s attack screen`,
                );
            }
            if (mediator && !toeGatherMatchesRival(mediator, rivalId)) {
                const fromEnemy = toeRivalIdFromEnemy(enemy);
                if (fromEnemy !== String(rivalId)) {
                    throw new Error('ToE gather popup rival does not match the selected target');
                }
            }
            let applied;
            if (team && battleTeamSlotsAreRuntimeSafe(team) && toeTeamTitanIds(team).length === 5) {
                applied = toeTeamTitanIds(team);
                if (!toeTeamIdsMatch(titans.map(Number), applied, false)) {
                    console.warn(
                        `[${EXTENSION_NAME}] ToE using picker team (${applied.join(', ')}) — Counter combo (${titans.join(', ')})`,
                    );
                }
            } else {
                applied = ensureToeGatherTeamTitans(team, player, titans, { allowGatherLineupFallback: true });
                if (!battleTeamSlotsAreRuntimeSafe(team)) {
                    throw new Error(
                        'ToE team slots are invalid — set all 5 titans in the attack team picker, then Attack here',
                    );
                }
            }
            console.log(`[${EXTENSION_NAME}] ToE client fight via gather Fight (game team wiring)`, {
                rivalId: String(rivalId),
                titans: applied,
            });
            const outcome = await runToeSequence(arena, null, null, null, {
                ...liveOpts,
                gatherStart: () => startToeBattleFromGatherMediator(mediator, arena),
            });
            const lineup = formatTitanLineup(applied, (id) => resolveTitanName(id, cheats, lib));
            return {
                ...outcome,
                rivalId: String(rivalId),
                titans: applied,
                lineup,
            };
        }

        async function runToeClientFightFromResolved(found, titans, rivalId, liveOpts = {}) {
            const Team = findClass('game.data.storage.battle.BattleTeam');
            if (typeof Team !== 'function') throw new Error('Battle team class was not found');
            let team = new Team();
            const mediator = findOpenTitanGatherMediator();
            const gatherTeam = mediator ? resolveToeGatherAttackTeam(mediator) : null;
            if (gatherTeam) team = gatherTeam;
            const applied = ensureToeGatherTeamTitans(team, found.player, titans, { allowGatherLineupFallback: true });
            if (!battleTeamSlotsAreRuntimeSafe(team)) {
                throw new Error(
                    'ToE team slots are invalid — set all 5 titans in the attack team picker, then retry',
                );
            }
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const startBattle = findPrototypeMethod(found.arena, (_key, fn) => {
                const src = Function.prototype.toString.call(fn);
                return Sequence?.name
                    ? src.includes(`new ${Sequence.name}(`) && src.includes('.start()')
                    : src.includes('.start()') && src.includes('this.player');
            });
            if (typeof startBattle !== 'function') throw new Error('ToE battle sequence was not found');
            const outcome = await runToeSequence(found.arena, startBattle, found.enemy, team, liveOpts);
            const lineup = formatTitanLineup(applied, (id) => resolveTitanName(id, cheats, lib));
            return {
                ...outcome,
                rivalId: String(rivalId),
                titans: applied,
                lineup,
            };
        }

        function defenseTitansFromEnemy(enemy, raw) {
            const team = typeof enemy?.mq === 'function' ? enemy.mq() : null;
            const fromTeam = teamUnitIds(team);
            if (fromTeam.length === 5) return fromTeam;
            return Object.keys(raw?.titans || {})
                .map(Number)
                .filter((id) => id >= TITAN_ID_MIN)
                .slice(0, 5);
        }

        function readToeBattleOutcome(command) {
            let submitted = null;
            try {
                const battleResult = callSemantic(command, 'get_battleResult')
                    ?? (typeof command?.Bk === 'function' ? command.Bk() : null);
                if (battleResult && typeof battleResult.ag === 'function') {
                    submitted = battleResult.ag();
                } else if (battleResult && typeof battleResult === 'object') {
                    submitted = battleResult;
                }
                if (!submitted && typeof command?.yk === 'function') {
                    submitted = { win: !!command.yk() };
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] ToE result read failed:`, error);
            }
            const ok = typeof command?.YI === 'function'
                ? !!command.YI()
                : (typeof command?.OI === 'function' ? !!command.OI() : false);
            const attackScoreEarned = typeof command?.Qwb === 'function'
                ? command.Qwb()
                : (typeof command?.Rwb === 'function'
                    ? command.Rwb()
                    : (typeof command?.hwb === 'function' ? command.hwb() : null));
            const attackScore = typeof command?.WKe === 'function'
                ? command.WKe()
                : (typeof command?.kKe === 'function' ? command.kKe() : null);
            return {
                ok,
                win: submitted && typeof submitted.win === 'boolean' ? submitted.win : null,
                stars: submitted?.stars ?? null,
                attackScoreEarned,
                attackScore,
            };
        }

        function runToeSequence(arena, startBattle, enemy, team, liveOpts = {}) {
            const Sequence = findClass('game.mechanics.titan_arena.model.TitanArenaBattleSequence');
            const finishHandler = resolveToeFinishHandler(Sequence);
            const canWatchEndResponse = !!window.HWHFuncs?.Events?.on;
            if (!finishHandler && !canWatchEndResponse) {
                return Promise.reject(new Error('ToE battle finish handler was not found'));
            }
            const seedFast = !!liveOpts.seedSubmitFast;
            if (seedFast) window.__ahToeSeedSubmitFast = true;
            window.__ahToeNotifyLiveReseed = () => {
                const s = window.__ahToeLiveReseedSession;
                if (s) onToeLiveReseedCaptured(s);
            };
            installToeLiveSendBypass();
            installToeEndResponseWatch();
            if (window.__ahToeLiveSequence && typeof window.__ahToeLiveSequence === 'object') {
                window.__ahToeLiveSequence.__ahToeCibRan = false;
            }
            window.AH_TOE_END_SUBMIT_PENDING = false;
            window.__ahToeLivePaceUntil = 0;
            window.__ahToeSubmitAutoFinishStarted = false;
            window.__ahToeLiveSubmitAuto = true;
            window.__ahToeBattleAutoHotkeyUsed = false;
            window.__ahToeBattleAutoLogShown = false;
            window.__ahToeBattleAutoWarnShown = false;
            window.__ahToeLiveThread = null;
            window.__ahToeRunnableThread = null;
            resetToeLiveReseedSession();
            if (liveOpts.battleData?.effects?.ultReseed) {
                window.__ahToeLiveReseedSession.ultReseed = true;
            }
            window.AH_TOE_LIVE_BATTLE = (Number(window.AH_TOE_LIVE_BATTLE) || 0) + 1;
            let timeoutPhase = 0;
            let timeoutExtensions = 0;
            const MAX_TIMEOUT_EXTENSIONS = 18;
            let seedSubmitNudge = null;
            let unwatchXhr = () => {};
            let uninstallSeedCapture = () => {};
            uninstallSeedCapture = installBattleSeedCapture(window.__ahToeLiveReseedSession);
            const releaseLive = () => {
                if (seedSubmitNudge != null) {
                    clearInterval(seedSubmitNudge);
                    seedSubmitNudge = null;
                }
                try { uninstallSeedCapture(); } catch (_) { /* ignore */ }
                window.__ahToeSeedSubmitFast = false;
                window.__ahToeNotifyLiveReseed = null;
                window.__ahToeRunnableThread = null;
                const next = (Number(window.AH_TOE_LIVE_BATTLE) || 1) - 1;
                window.AH_TOE_LIVE_BATTLE = next > 0 ? next : 0;
                setTimeout(() => {
                    window.AH_TOE_END_SUBMIT_PENDING = false;
                }, 30000);
            };
            return new Promise((resolve, reject) => {
                let settled = false;
                let timer = null;
                let responseOutcome = null;
                let commandOutcomePending = null;
                const finish = (fn, value) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    toeEndSentHook = null;
                    toeEndResponseHook = null;
                    window.__ahToeEndSentHook = null;
                    if (finishHandler?.proto && finishHandler.key) {
                        finishHandler.proto[finishHandler.key] = finishHandler.fn;
                    }
                    try { unwatchXhr(); } catch (_) { /* ignore */ }
                    if (fn === resolve) {
                        releaseLive();
                    } else {
                        setTimeout(releaseLive, 25000);
                    }
                    fn(value);
                };
                const settleSuccess = (commandOutcome, rpcOutcome) => {
                    const merged = mergeToeOutcomes(commandOutcome, rpcOutcome);
                    console.log(`[${EXTENSION_NAME}] ToE end accepted`, merged);
                    finish(resolve, merged);
                };
                const tFirst = seedFast ? 60000 : 90000;
                const tSecond = seedFast ? 45000 : 45000;
                const arm = (ms) => {
                    clearTimeout(timer);
                    timer = setTimeout(() => {
                        const session = window.__ahToeLiveReseedSession;
                        const thread = primaryToeBattleThread(window.__ahToeLiveThread);
                        if (isToeBattleLoadingForToe()) {
                            console.log(`[${EXTENSION_NAME}] ToE timeout paused — battle preloader`);
                            arm(5000);
                            return;
                        }
                        const ultReseed = !!session?.ultReseed;
                        const reseedReady = toeLiveReseedReady(session);
                        if (ultReseed && !reseedReady && toeUltReseedFightStillActive(thread)
                            && timeoutExtensions < MAX_TIMEOUT_EXTENSIONS) {
                            timeoutExtensions += 1;
                            console.log(
                                `[${EXTENSION_NAME}] ToE timeout extended — battleSeed_next (${timeoutExtensions}/${MAX_TIMEOUT_EXTENSIONS})`,
                                { rs: session.rs?.length || 0, readiness: thread ? toeThreadReadiness(thread) : 0 },
                            );
                            arm(15000);
                            return;
                        }
                        if (toeLiveReseedReady(session) && !thread?.__ahToeFknCalled) {
                            console.warn(`[${EXTENSION_NAME}] ToE timer — reseed ok, forcing submit (rs=${session.rs.length})`);
                            submitLiveToeEndBattle(thread);
                        }
                        forceLiveToeEndAfterTimeout();
                        if (timeoutPhase < 1) {
                            timeoutPhase = 1;
                            arm(tSecond);
                            return;
                        }
                        const detail = session
                            ? `rs=${session.rs?.length ?? 0}, sawReseed=${!!session.sawReseed}, fkn=${!!thread?.__ahToeFknCalled}`
                            : 'no-session';
                        finish(reject, new Error(`ToE battle did not submit (${detail})`));
                    }, ms);
                };
                arm(tFirst);
                if (seedFast) {
                    seedSubmitNudge = setInterval(() => {
                        if (!window.AH_TOE_LIVE_BATTLE) return;
                        const session = window.__ahToeLiveReseedSession;
                        const thread = primaryToeBattleThread(window.__ahToeLiveThread);
                        if (!toeLiveReseedReady(session) || thread?.__ahToeFknCalled) return;
                        submitLiveToeEndBattle(thread);
                    }, 400);
                }
                toeEndSentHook = () => {
                    window.AH_TOE_END_SUBMIT_PENDING = true;
                    arm(30000);
                };
                window.__ahToeEndSentHook = toeEndSentHook;
                toeEndResponseHook = (outcome, error) => {
                    if (error) {
                        const message = error.description || error.name || 'ToE battle was rejected';
                        finish(reject, new Error(message));
                        return;
                    }
                    responseOutcome = outcome;
                    if (commandOutcomePending) {
                        const pending = commandOutcomePending;
                        commandOutcomePending = null;
                        settleSuccess(pending, outcome);
                    } else if (!finishHandler?.key) {
                        settleSuccess(null, outcome);
                    }
                };
                unwatchXhr = installToeEndXhrWatch((outcome, error) => {
                    if (error) {
                        finish(reject, new Error(error.description || error.name || 'ToE battle was rejected'));
                        return;
                    }
                    if (outcome?.attackScore != null || outcome?.attackScoreEarned != null) {
                        settleSuccess(null, outcome);
                    }
                });
                if (finishHandler?.proto && finishHandler.key) {
                    const { proto, key, fn: originalFinish } = finishHandler;
                    proto[key] = function ahToeFinishHook(command) {
                        this.__ahToeCibRan = true;
                        try {
                            return originalFinish.apply(this, arguments);
                        } finally {
                            const commandOutcome = readToeBattleOutcome(command);
                            if (responseOutcome) {
                                settleSuccess(commandOutcome, responseOutcome);
                            } else {
                                commandOutcomePending = commandOutcome;
                            }
                        }
                    };
                }
                try {
                    let started = null;
                    if (typeof liveOpts.gatherStart === 'function') {
                        started = liveOpts.gatherStart();
                        if (started === false || started == null) {
                            finish(reject, new Error(
                                'ToE battle did not start — tap Fight on the team picker (5 titans), leave it open, then Attack here',
                            ));
                            return;
                        }
                    } else if (typeof startBattle === 'function') {
                        started = startBattle.call(arena, enemy, team);
                    } else {
                        finish(reject, new Error('ToE battle start handler was not provided'));
                        return;
                    }
                    if (started && typeof started === 'object' && typeof started.cc === 'function') {
                        started.cc((command) => {
                            const err = typeof command?.C7a === 'function' ? command.C7a() : null;
                            if (err) finish(reject, new Error(`ToE battle did not start (${err})`));
                        });
                    }
                    scheduleKickLiveToeDrive();
                    void waitForToeBattleRunnable(90000).then((runnable) => {
                        if (runnable.ok && runnable.thread) {
                            console.log(
                                `[${EXTENSION_NAME}] ToE battle sim ready (${runnable.reason})`,
                                {
                                    readiness: runnable.readiness,
                                    controllers: runnable.controllers,
                                    screen: runnable.screen,
                                },
                            );
                            window.__ahToeLiveThread = runnable.thread;
                            rememberToeRunnableThread(runnable.thread);
                            beginLiveToeBattleDrive(runnable.thread, null, null);
                            if (toeBattleUiReadyForAuto(runnable.thread)) {
                                enableLiveToeBattleAuto(runnable.thread, { quiet: false });
                            }
                            return;
                        }
                        if (!isToeBattleLoadingForToe()) {
                            console.warn(`[${EXTENSION_NAME}] ToE battle sim wait ended`, runnable);
                        }
                    });
                } catch (error) {
                    finish(reject, error);
                }
            });
        }

        function parseToeRpcResponse(response, ident) {
            if (response?.error) {
                throw new Error(response.error.description || response.error.name || 'ToE RPC failed');
            }
            for (const row of response?.results || []) {
                if (ident && row.ident !== ident) continue;
                if (row?.error) {
                    throw new Error(row.error.description || row.error.name || 'ToE RPC failed');
                }
                if (row?.result?.response != null) return row.result.response;
                if (!ident && row?.result != null) return row.result;
            }
            if (!ident) {
                const row = response?.results?.[0];
                if (row?.error) throw new Error(row.error.description || row.error.name || 'ToE RPC failed');
                return row?.result?.response ?? null;
            }
            return null;
        }

        function readToeAttackScoreFromResp(resp, rivalId) {
            if (!resp || typeof resp !== 'object') return null;
            const nested = resp.rivals?.[String(rivalId)] || resp.enemy || resp.rival || null;
            const raw = resp.attackScore
                ?? resp.attackScoreEarned
                ?? resp.scoreEarned
                ?? nested?.attackScore
                ?? nested?.attackScoreEarned
                ?? null;
            if (raw == null || raw === '') return null;
            const score = Number(raw);
            return Number.isFinite(score) ? score : null;
        }

        function toeSleep(ms) {
            return new Promise((resolve) => setTimeout(resolve, ms));
        }

        function toeCallIsStartBattle(call) {
            return call?.name === 'titanArenaStartBattle';
        }

        /** After API startBattle, skip duplicate start RPCs while the client fight runs battleSeed_next. */
        async function withPrefetchedToeStartResponse(startResponse, fn) {
            const prevSend = window.Send;
            const prevSendRequest = window.SendRequest;
            const cached = structuredClone(startResponse);
            if (typeof prevSend === 'function') {
                window.Send = async function ahPrefetchedToeStartSend(json, pr) {
                    try {
                        const body = typeof json === 'string' ? JSON.parse(json) : json;
                        if (Array.isArray(body?.calls) && body.calls.some(toeCallIsStartBattle)) {
                            console.log(`[${EXTENSION_NAME}] ToE seed-submit — cached startBattle (no second API start)`);
                            return cached;
                        }
                    } catch (_) { /* ignore */ }
                    return prevSend.call(this, json, pr);
                };
            }
            if (typeof prevSendRequest === 'function') {
                window.SendRequest = function ahPrefetchedToeStartRequest(json, callback, pr, isJson) {
                    let intercepted = false;
                    try {
                        const body = typeof json === 'string' ? JSON.parse(json) : json;
                        intercepted = Array.isArray(body?.calls) && body.calls.some(toeCallIsStartBattle);
                    } catch (_) { /* ignore */ }
                    if (intercepted) {
                        console.log(`[${EXTENSION_NAME}] ToE seed-submit — cached startBattle (SendRequest)`);
                        const text = JSON.stringify(cached);
                        return callback(text, pr);
                    }
                    return prevSendRequest.call(this, json, callback, pr, isJson);
                };
            }
            try {
                return await fn();
            } finally {
                if (typeof prevSend === 'function') window.Send = prevSend;
                if (typeof prevSendRequest === 'function') window.SendRequest = prevSendRequest;
            }
        }

        /**
         * Default ToE attack: titanArenaStartBattle → client issues battleSeed_next → titanArenaEndBattle.
         * No salvage / HWH BattleCalc — ult-reseed uses the in-client battle thread only for seed RPCs.
         */
        async function attackTitanArenaSeedSubmit(options = {}, modeLabel = 'api') {
            const titans = (options.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length !== 5) throw new Error('ToE attack needs 5 titans');
            if (options.rivalId == null || options.rivalId === '') throw new Error('ToE rival is missing');
            const rivalId = String(options.rivalId);
            const rivalArg = Number.isFinite(Number(rivalId)) ? Number(rivalId) : rivalId;

            installToeAutoSubmit();

            // Live client fight is opt-in only (broken gather wiring for many builds). Default is RPC like GW/CoW.
            if (options.clientLiveStart === true && modeLabel === 'api') {
                console.log(
                    `[${EXTENSION_NAME}] ToE ${modeLabel}: client startBattle RPC → battleSeed_next → end`,
                    { rivalId, note: 'single server start via game command (no cached prefetch)' },
                );
                await waitForPriorLiveToe();
                const found = await resolveToeRivalForSeedSubmit(rivalId);
                const gatherMediator = findOpenTitanGatherMediator();
                const useGather = toeUseGatherClientFight(gatherMediator, rivalId);
                console.log(`[${EXTENSION_NAME}] ToE ${modeLabel} fight path`, {
                    rivalId,
                    useGather: !!useGather,
                    attackTeamGather: isToeAttackTeamGatherMediator(gatherMediator),
                    gatherRivalMatch: toeGatherMatchesRival(gatherMediator, rivalId),
                });
                const liveOpts = { seedSubmitFast: true, battleData: null };
                const liveOutcome = useGather
                    ? await runToeClientFightFromGather(gatherMediator, titans, rivalId, liveOpts)
                    : await runToeClientFightFromResolved(found, titans, rivalId, liveOpts);
                return {
                    ...liveOutcome,
                    submitted: liveOutcome?.ok !== false,
                    mode: modeLabel,
                };
            }

            const startResponse = await Send({
                calls: [{
                    name: 'titanArenaStartBattle',
                    args: { rivalId: rivalArg, titans },
                    ident: 'body',
                }],
            });
            const battleData = parseToeRpcResponse(startResponse, 'body')?.battle;
            if (!battleData) throw new Error('ToE startBattle did not return battle data');

            console.log(`[${EXTENSION_NAME}] ToE ${modeLabel}: no ultReseed — start → calc → end`);
            installToeEndResponseWatch();
            const calc = await calcTitanArenaBattle(battleData);
            if (!calc?.result || !Array.isArray(calc?.progress)) {
                throw new Error('ToE could not build end progress');
            }
            const progress = calc.progress.slice();
            if (progress[0]) {
                progress[0] = shapeToeProgressWave(progress[0], battleData, null);
            }
            const endArgs = {
                result: calc.result,
                progress,
                rivalId: String(battleData.typeId ?? rivalId),
            };
            window.AH_TOE_END_SUBMIT_PENDING = true;
            let endBody;
            try {
                const endResponse = await Send({
                    calls: [{
                        name: 'titanArenaEndBattle',
                        args: endArgs,
                        ident: 'body',
                    }],
                });
                endBody = parseToeRpcResponse(endResponse, 'body');
            } finally {
                setTimeout(() => { window.AH_TOE_END_SUBMIT_PENDING = false; }, 15000);
            }
            const attackScore = readToeAttackScoreFromResp(endBody, rivalId);
            const lineup = formatTitanLineup(titans, (id) => resolveTitanName(id, cheats, lib));
            return {
                ok: true,
                win: attackScore != null ? attackScore >= 250 : calc.result?.win === true,
                stars: calc.result?.stars ?? null,
                attackScore,
                attackScoreEarned: endBody?.attackScoreEarned ?? null,
                rivalId,
                titans,
                lineup,
                submitted: true,
                mode: modeLabel,
            };
        }

        /**
         * Headless live-reseed Auto-mode BattleInstantPlay:
         * Uses the game's own BattleReseedSession + BattleReseedRandom + BattleEngine.advanceToEnd()
         * to call battleSeed_next on every ult at full CPU speed and return { progress, result } with rs + proof.
         */
        async function calcTitanArenaWithLiveReseed(battleData, battleConfig) {
            const haxe = window.$haxe;
            if (!haxe || typeof haxe !== 'object') {
                throw new Error('window.$haxe unavailable for live ultReseed');
            }
            const findClass = (fullName) => Object.values(haxe).find(
                (v) => typeof v === 'function' && v.j === fullName
            );
            const BattleInstantPlay = findClass('game.battle.controller.instant.BattleInstantPlay');
            const BattlePresets = findClass('game.battle.controller.thread.BattlePresets');
            const BattleConfigStorage = findClass('game.data.storage.battle.BattleConfigStorage');
            const DataStorage = findClass('game.data.storage.DataStorage');
            const BattleReseedSession = findClass('game.battle.controller.reseed.BattleReseedSession');
            const BattleReseedRandom = findClass('game.battle.controller.reseed.BattleReseedRandom');
            const MultiBattleResult = findClass('game.battle.controller.MultiBattleResult');
            if (!BattleInstantPlay || !BattlePresets || !BattleConfigStorage || !DataStorage || !BattleReseedSession || !BattleReseedRandom) {
                throw new Error('Required $haxe battle/reseed classes not found');
            }

            const findPropGetter = (cls, name) => {
                const props = cls?.prototype?.__properties__;
                if (!props) return null;
                const entry = Object.entries(props).find(([, v]) => v === name);
                return entry ? entry[0] : null;
            };
            const cfgStorage = Object.values(DataStorage).find((v) => v instanceof BattleConfigStorage);
            const cfgGetter = findPropGetter(BattleConfigStorage, battleConfig);
            if (!cfgStorage || !cfgGetter || typeof cfgStorage[cfgGetter] !== 'function') {
                throw new Error(`BattleConfigStorage getter not found: ${battleConfig}`);
            }
            const cfg = cfgStorage[cfgGetter]();
            const presets = new BattlePresets(battleData.progress, false, true, cfg, false);
            const instant = new BattleInstantPlay(battleData, presets);

            const reseedSession = BattleReseedSession.create(battleData.effects.ultReseed, ~~battleData.seed);
            const reseedRandom = new BattleReseedRandom(reseedSession, 0, battleData.seed);
            instant.Sxa = { fvh: () => reseedRandom };

            let pendingReseed = null;
            reseedRandom.ffc.add((ultHeroId, ultTime) => {
                pendingReseed = { ultHeroId, ultTime };
            });

            const rs = [];
            let proof = null;

            // Wait for battle assets (same as BattleInstantPlay.pIk -> e1h)
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('ToE asset preload timed out')), 60000);
                instant.e1h = () => {
                    clearTimeout(timer);
                    resolve();
                };
                instant.start();
            });

            const engine = instant.xyj(instant.Yy, 0);
            engine.cEa.add((x) => instant.cEa(x));
            engine.fSa.add(() => instant.fSa());
            engine.R2b = true;

            let safety = 0;
            while (engine.pd.time < engine.Vi.K_b && !engine.data.Y9b() && safety < 50) {
                safety += 1;
                engine.advanceToEnd();
                if (!engine.random.dF()) {
                    if (!pendingReseed) {
                        throw new Error('BattleReseedRandom paused without pending ult reseed event');
                    }
                    const { ultHeroId, ultTime } = pendingReseed;
                    pendingReseed = null;
                    const hist = reseedSession.history;
                    const args = {
                        params: battleData.effects.ultReseed,
                        reseedIndex: hist.count,
                        waveIndex: hist.Hga,
                        ultTime,
                        ultHeroId,
                        prevHistoryHash: hist.zXk.fob(),
                        historyHash: hist.hash.fob(),
                    };
                    const seedResp = await Send({
                        calls: [{
                            name: 'battleSeed_next',
                            args,
                            ident: 'body',
                        }],
                    });
                    const seedErr = seedResp?.error || seedResp?.results?.[0]?.error || null;
                    if (seedErr) {
                        throw new Error(`battleSeed_next RPC error: ${seedErr.name || JSON.stringify(seedErr)}`);
                    }
                    const seedBody = parseToeRpcResponse(seedResp, 'body');
                    if (!seedBody || seedBody.seed == null) {
                        throw new Error(`battleSeed_next returned no seed: ${JSON.stringify(seedBody)}`);
                    }
                    const nextSeed = Number(seedBody.seed);
                    rs.push(nextSeed);
                    if (seedBody.issueProof) {
                        proof = structuredClone(seedBody.issueProof);
                        if (proof.rejectedCount == null) proof.rejectedCount = 0;
                    }
                    console.log(`[${EXTENSION_NAME}] ToE live reseed #${rs.length}: hero=${ultHeroId} t=${ultTime} -> seed=${nextSeed}`);
                    reseedRandom.JQf(nextSeed);
                }
            }

            engine.TJb();
            instant.fPf();
            const mbr = instant.cg();
            const mbrClass = mbr?.__class__ || MultiBattleResult;
            const getProgressFn = mbrClass ? findPropGetter(mbrClass, 'get_progress') : null;
            const getResultFn = mbrClass ? findPropGetter(mbrClass, 'get_result') : null;
            const progress = (getProgressFn && typeof mbr[getProgressFn] === 'function')
                ? mbr[getProgressFn]()
                : null;
            const result = (getResultFn && typeof mbr[getResultFn] === 'function')
                ? mbr[getResultFn]()
                : null;
            try { instant.dispose(); } catch (_) { /* ignore */ }

            if (!Array.isArray(progress) || !result) {
                throw new Error('Live reseed BattleInstantPlay did not return progress/result');
            }
            if (progress[0]) {
                progress[0].rs = rs;
                if (proof) progress[0].proof = proof;
            }
            return { progress, result, battleData };
        }

        /**
         * Simple auto-mode RPC ToE (exact HWH v2.480 + GW/CoW pattern, plus native live ultReseed):
         * titanArenaStartBattle → BattleInstantPlay (+ battleSeed_next when ultReseed) → verbatim titanArenaEndBattle.
         */
        async function attackTitanArenaRpc(options = {}, rpcOpts = {}) {
            const titans = (options.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length !== 5) throw new Error('ToE attack needs 5 titans');
            if (options.rivalId == null || options.rivalId === '') throw new Error('ToE rival is missing');
            const rivalId = String(options.rivalId);
            const rivalArg = Number.isFinite(Number(rivalId)) ? Number(rivalId) : rivalId;
            const delayMs = Math.max(0, Number(rpcOpts.delayMs) || 0);
            const modeLabel = rpcOpts.modeLabel || 'auto';

            installToeLiveSendBypass();
            installToeEndResponseWatch();
            const startResponse = await Send({
                calls: [{
                    name: 'titanArenaStartBattle',
                    args: { rivalId: rivalArg, titans },
                    ident: 'body',
                }],
            });
            const battleData = parseToeRpcResponse(startResponse, 'body')?.battle;
            if (!battleData) throw new Error('ToE startBattle did not return battle data');

            if (delayMs > 0) {
                await toeSleep(delayMs);
            }

            const battleForCalc = structuredClone(battleData);
            const battleConfig = resolveToeBattleConfigKey(battleForCalc);
            let calc;
            if (battleForCalc?.effects?.ultReseed) {
                calc = await calcTitanArenaWithLiveReseed(battleForCalc, battleConfig);
            } else {
                const BattleCalcFn = window.BattleCalc || cheats?.BattleCalc;
                if (typeof BattleCalcFn !== 'function') {
                    throw new Error('ToE BattleCalc is unavailable');
                }
                calc = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('ToE BattleCalc timed out')), 120000);
                    try {
                        BattleCalcFn(battleForCalc, battleConfig, (res) => {
                            clearTimeout(timer);
                            resolve(res);
                        });
                    } catch (err) {
                        clearTimeout(timer);
                        reject(err);
                    }
                });
            }
            if (!calc?.result || !Array.isArray(calc?.progress)) {
                throw new Error('ToE BattleCalc did not return a result');
            }
            console.log(`[${EXTENSION_NAME}] ToE ${modeLabel}: submitting verbatim auto-mode endBattle`, {
                rivalId,
                battleConfig,
                win: calc.result?.win,
                stars: calc.result?.stars,
                v: calc.progress[0]?.v,
                seed: calc.progress[0]?.seed,
                rs: calc.progress[0]?.rs,
                input: calc.progress[0]?.attackers?.input,
            });
            const endArgs = {
                progress: calc.progress,
                result: calc.result,
                rivalId: battleData.typeId ?? rivalId,
            };
            window.AH_TOE_END_SUBMIT_PENDING = true;
            let endBody;
            try {
                const endResponse = await Send({
                    calls: [{
                        name: 'titanArenaEndBattle',
                        args: endArgs,
                        ident: 'body',
                    }],
                });
                const rpcError = endResponse?.error || endResponse?.results?.[0]?.error || null;
                if (rpcError) {
                    console.warn(`[${EXTENSION_NAME}] ToE ${modeLabel}: titanArenaEndBattle RPC error`, rpcError);
                    throw new Error(`titanArenaEndBattle failed: ${rpcError.name || JSON.stringify(rpcError)}`);
                }
                endBody = parseToeRpcResponse(endResponse, 'body');
                if (endBody?.error) {
                    console.warn(`[${EXTENSION_NAME}] ToE ${modeLabel}: titanArenaEndBattle server error`, endBody);
                    throw new Error(
                        `titanArenaEndBattle rejected: ${endBody.error}`
                        + (endBody.serverVersion != null ? ` (serverVersion ${endBody.serverVersion}, sent v=${calc.progress[0]?.v})` : '')
                    );
                }
            } finally {
                setTimeout(() => { window.AH_TOE_END_SUBMIT_PENDING = false; }, 15000);
            }
            const attackScore = readToeAttackScoreFromResp(endBody, rivalId);
            const attackScoreEarned = endBody?.attackScoreEarned ?? null;
            const win = attackScore != null ? attackScore >= 250 : calc.result?.win === true;
            const lineup = formatTitanLineup(titans, (id) => resolveTitanName(id, cheats, lib));
            const outcome = {
                ok: true,
                win,
                stars: calc.result?.stars ?? null,
                attackScore,
                attackScoreEarned,
                rivalId,
                titans,
                lineup,
                submitted: true,
                mode: modeLabel,
            };
            console.log(`[${EXTENSION_NAME}] ToE ${modeLabel} attack finished`, outcome);
            return outcome;
        }

        /**
         * Default ToE attack (Counter Suggest + Auto Daily): same shape as GW/CoW — Send RPC only, no gather popup.
         * titanArenaStartBattle → BattleCalc / ult-reseed salvage → titanArenaEndBattle
         */
        async function attackTitanArenaApiOnly(options = {}) {
            const delayMs = Number(options.reseedDelayMs) > 0 ? Number(options.reseedDelayMs) : 1000;
            console.log(`[${EXTENSION_NAME}] ToE API v${EXTENSION_VERSION} — RPC start → BattleCalc → end`, {
                rivalId: options.rivalId,
                titans: options.titans,
                delayMs,
            });
            return attackTitanArenaRpc(options, { delayMs, modeLabel: 'api' });
        }

        async function attackTitanArenaStaged(options = {}) {
            const delayMs = Number(options.reseedDelayMs) > 0 ? Number(options.reseedDelayMs) : 1000;
            return attackTitanArenaRpc(options, { delayMs, modeLabel: 'staged' });
        }

        /** Immediate calc after start (no delay). */
        async function attackTitanArenaCalc(options = {}) {
            return attackTitanArenaRpc(options, { delayMs: 0, modeLabel: 'calc' });
        }

        async function attackTitanArenaRealtimeAuto(options = {}) {
            console.log(
                `[${EXTENSION_NAME}] ToE submit-auto — live fight, attackers.input auto, wait for battleSeed_next then end`,
                { rivalId: options.rivalId, titans: options.titans },
            );
            installToeAutoSubmit();
            window.__ahToeRealtimeAutoOnly = true;
            window.__ahToeLiveSubmitAuto = true;
            try {
                return await attackTitanArenaLive(options);
            } finally {
                window.__ahToeRealtimeAutoOnly = false;
            }
        }

        async function attackTitanArena(options = {}) {
            if (options.live === true || options.mode === 'live') return attackTitanArenaLive(options);
            if (options.realtimeAuto === true || options.mode === 'realtime') {
                return attackTitanArenaRealtimeAuto(options);
            }
            if (options.fastSkip === true || options.mode === 'fast') {
                return attackTitanArenaLive(options);
            }
            if (options.calc === true || options.mode === 'calc') return attackTitanArenaCalc(options);
            if (options.staged === true || options.mode === 'staged') return attackTitanArenaStaged(options);
            if (options.rpc === true || options.mode === 'rpc') {
                return attackTitanArenaRpc(options, { modeLabel: 'rpc' });
            }
            if (options.api === true || options.mode === 'api') {
                return attackTitanArenaApiOnly(options);
            }
            // Default: RPC API (Auto Daily / Counter Suggest). In-client fight only when mode=live|fast|realtime.
            return attackTitanArenaApiOnly(options);
        }

        async function attackTitanArenaLive(options = {}) {
            const titans = (options.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length !== 5) throw new Error('ToE attack needs 5 titans');
            if (options.rivalId == null || options.rivalId === '') throw new Error('ToE rival is missing');
            installToeAutoSubmit();
            const runAttack = async () => {
            await waitForPriorLiveToe();
            const found = await resolveToeRival(options.rivalId);
            const outcome = await runToeClientFightFromResolved(found, titans, options.rivalId, {
                seedSubmitFast: !!options.seedSubmitFast,
                battleData: options.battleData || null,
            });
            console.log(`[${EXTENSION_NAME}] ToE live attack finished`, {
                rivalId: String(options.rivalId),
                titans: outcome.titans,
                lineup: outcome.lineup,
                ...outcome,
            });
            return outcome;
            };
            const resultPromise = toeLiveAttackTail.then(runAttack);
            toeLiveAttackTail = resultPromise.catch(() => {});
            return resultPromise;
        }

        function pickMaxSuggestTitanLine(payload, minMaxWinRate) {
            const maxRows = (payload?.tried || [])
                .filter((row) => row?.phase === 'max' && filterFiveTitans(row.attackTitans).length === 5)
                .sort((a, b) => Number(b.winRate) - Number(a.winRate));
            const candidates = [
                ...maxRows,
                payload?.bestMax,
            ].filter(Boolean);
            return candidates.find((row) => Number(row.winRate) >= minMaxWinRate && filterFiveTitans(row.attackTitans).length === 5)
                || maxRows[0]
                || payload?.bestMax
                || null;
        }

        async function buildToeDefenseEntry(rivalId) {
            const found = await resolveToeRival(rivalId);
            const titans = defenseTitansFromEnemy(found.enemy, found.raw);
            if (titans.length !== 5) throw new Error('Rival titan defense is incomplete');
            const name = found.raw?.userData?.name || `AoC ${rivalId}`;
            return {
                entry: {
                    id: `aoc-live-${rivalId}`,
                    userId: String(rivalId),
                    label: String(name),
                    titans,
                },
                found,
            };
        }

        /**
         * Before a live ToE attack: sim planned lineup at max→max and your power→max.
         * If power win% trails max training by ≥25 points, switch to the best max-suggest lineup.
         */
        async function resolveToeAttackLineup(options = {}) {
            const gapThreshold = Number(options.powerMaxGapPoints) > 0
                ? Number(options.powerMaxGapPoints)
                : TOE_POWER_MAX_TRAIN_GAP;
            const minMaxWinRate = Number(options.minMaxWinRate) > 0
                ? Number(options.minMaxWinRate)
                : CONSTANTS.DEFAULT_TARGET_WIN_RATE;
            const sims = Number(options.simulationsPerCombo) > 0
                ? Number(options.simulationsPerCombo)
                : TITAN_COUNTER_TRAIN_SIMS;
            const titans = filterFiveTitans(options.titans);
            if (titans.length !== 5) throw new Error('ToE team needs 5 titans');
            if (options.rivalId == null || options.rivalId === '') throw new Error('ToE rival is missing');
            if (typeof training?.runTitanDemoVsDefense !== 'function') {
                return { titans, reason: 'no-demo-api' };
            }

            const { entry: defense } = await buildToeDefenseEntry(options.rivalId);
            const demoBase = {
                attackTitans: titans,
                preferClanPvpTitan: true,
                simulationsPerCombo: sims,
                saveToBridge: options.saveToBridge !== false,
                useRecentTrainCache: options.useRecentTrainCache !== false,
                trainCacheMaxAgeDays: options.trainCacheMaxAgeDays,
                trainMaxCacheMaxAgeDays: options.trainMaxCacheMaxAgeDays,
            };

            HWHFuncs.setProgress?.(
                `${EXTENSION_NAME}: ToE feasibility max→max vs your power…`,
                true
            );
            const maxSim = await training.runTitanDemoFromCacheOrSim(defense, {
                ...demoBase,
                attackMaxUpgrade: true,
            });
            const powerSim = await training.runTitanDemoFromCacheOrSim(defense, {
                ...demoBase,
                attackMaxUpgrade: false,
            });
            const maxWinRate = Number(maxSim.winRate);
            const powerWinRate = Number(powerSim.winRate);
            const gap = Number.isFinite(maxWinRate) && Number.isFinite(powerWinRate)
                ? maxWinRate - powerWinRate
                : null;

            const baseResult = {
                titans,
                maxWinRate,
                powerWinRate,
                gap,
            };

            if (!Number.isFinite(gap) || gap < gapThreshold) {
                console.log(`[${EXTENSION_NAME}] ToE feasibility ok (Δ${Number.isFinite(gap) ? gap.toFixed(1) : '?'}pp < ${gapThreshold}pp)`, baseResult);
                return { ...baseResult, reason: 'feasible' };
            }

            let suggest = null;
            let suggestSource = null;
            const cached = typeof training.fetchTitanCachedMaxCounters === 'function'
                ? await training.fetchTitanCachedMaxCounters(defense.titans, minMaxWinRate)
                : [];
            const cachedRow = cached.find((row) => {
                const ids = filterFiveTitans(row.titans);
                return ids.length === 5 && titanSetKey(ids) !== titanSetKey(titans);
            });
            if (cachedRow) {
                const cachedPick = filterFiveTitans(cachedRow.titans);
                suggest = {
                    attackTitans: cachedPick,
                    winRate: Number(cachedRow.winRate),
                    label: cachedRow.label || 'Cached max counter',
                };
                suggestSource = 'max-suggest-cached';
            }

            if (!suggest && typeof training.runTitanCounterSuggestTrain === 'function') {
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: ToE powerΔ ${gap.toFixed(0)}pp — finding max-suggest lineup…`,
                    true
                );
                const payload = await training.runTitanCounterSuggestTrain(defense, {
                    preferClanPvpTitan: true,
                    simulationsPerCombo: sims,
                    maxTargetWinRate: minMaxWinRate,
                    userTeamTargetWinRate: minMaxWinRate,
                    saveToBridge: false,
                    maxCounterAttempts: Number(options.maxCounterAttempts) > 0
                        ? Number(options.maxCounterAttempts)
                        : 12,
                    onProgress: options.onProgress,
                });
                suggest = pickMaxSuggestTitanLine(payload, minMaxWinRate);
                suggestSource = 'max-suggest-train';
            }

            const suggestTitans = filterFiveTitans(suggest?.attackTitans);
            if (suggestTitans.length !== 5 || titanSetKey(suggestTitans) === titanSetKey(titans)) {
                console.log(`[${EXTENSION_NAME}] ToE feasibility gap ${gap.toFixed(1)}pp but no alternate max lineup — keeping planned team`);
                return { ...baseResult, reason: 'no-max-alternate' };
            }

            console.log(`[${EXTENSION_NAME}] ToE feasibility gap ${gap.toFixed(1)}pp — max-suggest ${suggest.label || ''}`, {
                planned: titans,
                suggest: suggestTitans,
                maxWinRate,
                powerWinRate,
                suggestMaxWinRate: suggest.winRate,
                source: suggestSource,
            });
            return {
                titans: suggestTitans,
                reason: suggestSource || 'max-suggest',
                maxWinRate,
                powerWinRate,
                gap,
                suggestMaxWinRate: Number(suggest.winRate),
                label: suggest.label || null,
            };
        }

        async function trainBestTitanPowerCounter(options = {}) {
            const minWinRate = Number(options.minWinRate) > 0 ? Number(options.minWinRate) : 90;
            if (options.rivalId == null || options.rivalId === '') throw new Error('ToE rival is missing');
            if (typeof training?.runTitanCounterSuggestTrain !== 'function') {
                throw new Error('Titan counter train API missing');
            }
            const { entry: defense } = await buildToeDefenseEntry(options.rivalId);
            const payload = await training.runTitanCounterSuggestTrain(defense, {
                findBestPower: true,
                userTeamTargetWinRate: minWinRate,
                maxTargetWinRate: minWinRate,
                preferClanPvpTitan: true,
                onProgress: (ev) => {
                    const rate = Number(ev?.winRate);
                    const rateText = Number.isFinite(rate) ? ` ${rate.toFixed(0)}%` : '';
                    const text = `ToE train ${ev?.index || '?'}/${ev?.total || '?'} ${ev?.label || ''}${rateText}`;
                    HWHFuncs.setProgress?.(text, true);
                    if (typeof options.onProgress === 'function') options.onProgress(ev);
                },
            });
            const powerRows = (payload?.tried || [])
                .filter((row) => row?.phase === 'power' && Array.isArray(row.attackTitans) && row.attackTitans.length === 5)
                .sort((a, b) => Number(b.winRate) - Number(a.winRate));
            const chosen = payload?.bestPower;
            if (
                chosen
                && Array.isArray(chosen.attackTitans)
                && chosen.attackTitans.length === 5
                && !powerRows.some((row) => titanSetKey(row.attackTitans) === titanSetKey(chosen.attackTitans))
            ) {
                powerRows.push(chosen);
                powerRows.sort((a, b) => Number(b.winRate) - Number(a.winRate));
            }
            const excludeKey = titanSetKey(options.excludeTitans);
            const otherRows = excludeKey
                ? powerRows.filter((row) => titanSetKey(row.attackTitans) !== excludeKey)
                : powerRows;
            const passingOther = otherRows.filter((row) => Number(row.winRate) >= minWinRate);
            const passingAny = powerRows.filter((row) => Number(row.winRate) >= minWinRate);
            // Prefer a lineup other than the one that just fought. If that lineup is the only one at the target, attack with it.
            const best = passingOther[0]
                || passingAny[0]
                || (options.attackBelowTarget === true ? (otherRows[0] || powerRows[0]) : null);
            if (!best) {
                console.log(`[${EXTENSION_NAME}] No ${minWinRate}% power counter for ${options.rivalId}`, payload?.stoppedReason, powerRows.map((row) => ({
                    label: row.label,
                    winRate: row.winRate,
                })));
                return null;
            }
            const belowTarget = Number(best.winRate) < minWinRate;
            const sameAsLastFight = excludeKey && titanSetKey(best.attackTitans) === excludeKey;
            if (sameAsLastFight) {
                console.log(
                    `[${EXTENSION_NAME}] Only ${Number(best.winRate).toFixed(0)}% lineup is the team that just fought — attacking with it again`,
                    best.attackTitans,
                    best.label
                );
            } else if (otherRows.length && otherRows.length !== powerRows.length) {
                console.log(
                    `[${EXTENSION_NAME}] Live fight switches off the team that just lost`,
                    best.attackTitans,
                    best.label
                );
            }
            if (belowTarget) {
                console.log(
                    `[${EXTENSION_NAME}] Power test ${Number(best.winRate).toFixed(0)}% < ${minWinRate}% — attacking in game anyway`,
                    best.label
                );
            }
            return {
                titans: best.attackTitans.map(Number),
                winRate: Number(best.winRate),
                wins: best.wins,
                losses: best.losses,
                label: best.label,
                maxWinRate: best.maxWinRate ?? null,
                belowTarget,
            };
        }

        async function onTitanCounterAttack() {
            if (isBusy()) return;
            const enemy = panelState.enemy;
            if (!isTitanConquestEnemy(enemy)) throw new Error('Open a ToE titan fight first');
            if (enemy.userId == null || enemy.userId === '' || Number(enemy.userId) === 0) {
                throw new Error('Enemy userId missing');
            }
            const combo = resolveSelectedTitanCombo();
            const titans = (combo?.titans || []).map(Number).filter((id) => id >= TITAN_ID_MIN);
            if (titans.length !== 5) throw new Error('Select a titan combo (5 titans)');
            const lineup = formatTitanLineup(titans, (id) => resolveTitanName(id, cheats, lib));

            panelState.attacking = true;
            panelState.status = 'attacking';
            panelState.message = `ToE attack: ${combo.label || lineup}`;
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: ToE attack…`, true);

            try {
                const rivalId = String(enemy.userId);
                console.log(
                    `[${EXTENSION_NAME}] ToE attack v${EXTENSION_VERSION} — RPC (GW/CoW-style, no team picker required)`,
                    { rivalId, titans },
                );
                const outcome = await attackTitanArena({
                    rivalId,
                    titans,
                    mode: 'api',
                });
                const scoreRaw = outcome?.attackScore ?? outcome?.attackScoreEarned;
                const scoreText = Number.isFinite(Number(scoreRaw))
                    ? String(scoreRaw)
                    : (outcome?.ok ? 'done' : '?');
                panelState.status = 'done';
                panelState.message = `ToE attack — score ${scoreText}`;
                panelState.visible = false;
                HWHFuncs.setProgress?.(`${EXTENSION_NAME}: ToE attack — score ${scoreText}`, false);
                console.log(`[${EXTENSION_NAME}] Counter Suggest ToE attack`, {
                    rivalId: String(enemy.userId),
                    titans: outcome?.titans || titans,
                    lineup: outcome?.lineup || lineup,
                    ok: outcome?.ok,
                    mode: outcome?.mode,
                    attackScore: outcome?.attackScore,
                    attackScoreEarned: outcome?.attackScoreEarned,
                });
            } catch (error) {
                console.error(`[${EXTENSION_NAME}] ToE API attack failed (v${EXTENSION_VERSION}):`, error);
                panelState.status = 'error';
                panelState.message = error?.message || String(error);
                throw error;
            } finally {
                panelState.attacking = false;
                panelController?.render();
            }
        }

        async function onSuggestClick(match, source) {
            if (isBusy()) return;
            const enemy = panelState.enemy;
            if (!enemy?.userId) throw new Error('Enemy userId missing');

            const selKey = selectionKey(match, source);
            const sessionSimBest = panelState.simBest?.key === selKey ? panelState.simBest : null;
            let heroes = (match?.myHeroIds || match?.heroes || []).map(Number).filter((id) => id > 0 && id < 6000);
            let pet = Number(sessionSimBest?.pet ?? match?.myPet ?? match?.pet);
            if (heroes.length !== 5) throw new Error('Suggested lineup needs 5 heroes');
            if (!Number.isFinite(pet) || pet < 6000) throw new Error('Suggested lineup needs a pet');

            const isCd = enemy.mode === 'clanDomination' || panelState.mode === 'clanDomination';
            panelState.attacking = true;
            panelState.status = 'attacking';
            panelState.message = isCd
                ? (source === 'max' ? 'Clan Domination: setting max-power team…' : 'Clan Domination: setting my-power team…')
                : (source === 'simlab'
                    ? 'Attack: using selected SimLab loadout…'
                    : 'Attack: preparing…');
            panelController?.render();
            HWHFuncs.setProgress?.(`${EXTENSION_NAME}: attacking…`, true);

            try {
                const support = await fetchTeamSupport();
                const favorMaps = support.favor && typeof support.favor === 'object' ? support.favor : {};
                const arenaFavor = favorMaps.arena || {};

                // Use the selected SimLab option (or a matching one). Never replace a DB
                // counter pick with an unrelated "best" SimLab lineup.
                let priorSimLab = null;
                let usedPriorSimLab = false;
                if (!isCd) {
                    priorSimLab = sessionSimBest
                        ? simLabBestToLoadout(sessionSimBest, match)
                        : (source === 'simlab'
                            ? simLabBestToLoadout(match, match)
                            : findSimOptionForMatch(match, source));
                    if (priorSimLab) {
                        usedPriorSimLab = true;
                        heroes = priorSimLab.heroes;
                        pet = priorSimLab.pet;
                        panelState.simBest = {
                            key: selKey,
                            simId: priorSimLab.simId,
                            heroes,
                            pet,
                            banner: priorSimLab.banner,
                            bannerStones: priorSimLab.bannerStones,
                            favor: priorSimLab.favor,
                            winRate: priorSimLab.winRate,
                            wins: priorSimLab.wins,
                            losses: priorSimLab.losses,
                            heroNames: priorSimLab.heroNames,
                            fromHistory: true,
                        };
                        panelState.message = `Attack: SimLab ${priorSimLab.winRate.toFixed(0)}%…`;
                        panelController?.render();
                        console.log(`[${EXTENSION_NAME}] Attack using selected SimLab loadout`, priorSimLab);
                    } else if (source !== 'simlab') {
                        panelState.message = 'Attack: no SimLab for this pick — attacking to capture defense favor…';
                        panelController?.render();
                        console.log(`[${EXTENSION_NAME}] No matching SimLab for selection — attack-first`);
                    }
                }

                const simBest = panelState.simBest?.key === selKey ? panelState.simBest : null;
                const ownedPets = listOwnedPets(support.heroes, pet, favorMaps, SIMLAB_MAX_PETS);
                const favor = (simBest?.favor && typeof simBest.favor === 'object' && Object.keys(simBest.favor).length)
                    ? simBest.favor
                    : buildSimLabFavor(heroes, ownedPets, {
                        heroes: support.heroes,
                        existingFavor: arenaFavor,
                        petLib: typeof lib?.getData === 'function' ? (lib.getData('pet') || {}) : {},
                    });
                const banner = Number(simBest?.banner) > 0
                    ? Number(simBest.banner)
                    : resolveBanner(
                        support.userInfo,
                        support.teamBanners,
                        isCd ? 'clanDomination' : 'arena'
                    );

                if (isCd) {
                    const setArgs = {
                        units: heroes,
                        pet,
                        favor,
                        banner,
                    };
                    console.log(`[${EXTENSION_NAME}] clanDomination_setDefence`, setArgs, { source });
                    const setResponse = await Send({
                        calls: [{
                            name: 'clanDomination_setDefence',
                            args: setArgs,
                            context: { actionTs: Date.now() },
                            ident: 'clanDomination_setDefence',
                        }],
                    });
                    if (setResponse?.error) {
                        throw new Error(
                            `setDefence failed: ${setResponse.error.name || 'Unknown'}`
                            + (setResponse.error.description ? ` - ${setResponse.error.description}` : '')
                        );
                    }

                    const startArgs = { targetId: String(enemy.userId) };
                    console.log(`[${EXTENSION_NAME}] clanDomination_startBattle`, startArgs, {
                        levelId: enemy.levelId,
                        source,
                    });
                    const startResponse = await Send({
                        calls: [{
                            name: 'clanDomination_startBattle',
                            args: startArgs,
                            context: { actionTs: Date.now() },
                            ident: 'clanDomination_startBattle',
                        }],
                    });
                    if (startResponse?.error) {
                        throw new Error(
                            `startBattle failed: ${startResponse.error.name || 'Unknown'}`
                            + (startResponse.error.description ? ` - ${startResponse.error.description}` : '')
                        );
                    }

                    const cdTarget = readClanDominationTarget();
                    closeGather(cdTarget?.mediator);

                    panelState.message = 'Clan Domination battle started';
                    panelState.status = 'done';
                    panelState.attacking = false;
                    panelState.visible = false;
                    panelController?.render();
                    HWHFuncs.setProgress?.(`${EXTENSION_NAME}: Clan Domination battle started`, false);
                    console.log(`[${EXTENSION_NAME}] clanDomination_startBattle response:`, startResponse);
                    return;
                }

                // Keep gather open until arenaAttack succeeds — closing first cancels the
                // pending challenge and often yields NotAvailable after a long SimLab.
                const normalizeFavor = (map) => {
                    const out = {};
                    if (!map || typeof map !== 'object') return out;
                    for (const [key, value] of Object.entries(map)) {
                        const heroId = Number(key);
                        const petId = Number(value);
                        if (heroId > 0 && heroId < 6000 && petId >= 6000 && petId < 7000) {
                            out[String(heroId)] = petId;
                        }
                    }
                    return out;
                };

                const extractSendError = (response) => {
                    if (response?.error) return response.error;
                    for (const item of response?.results || []) {
                        if (item?.error) return item.error;
                        if (item?.result?.error) return item.result.error;
                    }
                    return null;
                };

                const isNotAvailable = (err) => {
                    const text = `${err?.name || ''} ${err?.description || ''}`.toLowerCase();
                    return text.includes('notavailable') || text.includes('not available');
                };

                // Only end a demo if one may still be open — blind endBattle can itself upset attack state.
                const forceCloseOpenDemoBattle = async () => {
                    try {
                        const response = await Send({
                            calls: [{
                                name: 'demoBattles_endBattle',
                                args: {
                                    result: { win: false, stars: 0 },
                                    progress: null,
                                },
                                context: { actionTs: Date.now() },
                                ident: 'demoBattles_endBattle',
                            }],
                        });
                        const err = extractSendError(response);
                        if (err) {
                            console.log(
                                `[${EXTENSION_NAME}] demoBattles_endBattle before retry:`,
                                err.name || err
                            );
                        } else {
                            console.log(`[${EXTENSION_NAME}] closed dangling demo before arenaAttack retry`);
                        }
                    } catch (error) {
                        console.log(`[${EXTENSION_NAME}] demo close before retry skipped:`, error?.message || error);
                    }
                };

                let gather = readEnemyFromGather();
                if (!gather?.enemy?.userId) {
                    throw new Error('Keep the Arena gather popup open on this enemy, then click Attack.');
                }

                // Gather is already open — trust its userId. Do not call arenaFindEnemies
                // (it rotates the 3-foe list and often drops this gather target).
                panelState.message = 'Attack: confirming gather target…';
                panelController?.render();
                let refreshed;
                try {
                    refreshed = await refreshArenaAttackTarget({
                        userId: gather.enemy.userId,
                        heroes: gather.enemy.heroes || enemy.heroes,
                        pet: gather.enemy.pet || enemy.pet,
                    }, { gatherOpen: true });
                } catch (refreshError) {
                    console.warn(`[${EXTENSION_NAME}] refreshArenaAttackTarget failed:`, refreshError);
                    refreshed = {
                        userId: Number(gather.enemy.userId || enemy.userId),
                        onList: true,
                        inRange: null,
                        matchedBy: 'gather-fallback',
                        listCount: 0,
                    };
                }

                console.log(`[${EXTENSION_NAME}] Attack target refresh`, {
                    gatherUserId: gather.enemy.userId,
                    panelUserId: enemy.userId,
                    refreshed,
                });

                // Soft range warn only — gather challenge is authoritative while the popup is open.
                if (refreshed.inRange === false) {
                    console.warn(
                        `[${EXTENSION_NAME}] arenaCheckTargetRange=false for gather ${refreshed.userId}`
                        + ' — attacking anyway while gather stays open'
                    );
                }

                const attackUserId = Number(
                    gather.enemy.userId || refreshed.userId || enemy.userId
                );
                if (!Number.isFinite(attackUserId) || attackUserId <= 0) {
                    throw new Error('Could not resolve a valid Arena attack userId');
                }
                if (String(attackUserId) !== String(enemy.userId) && panelState.enemy) {
                    console.warn(
                        `[${EXTENSION_NAME}] correcting panel userId ${enemy.userId} → ${attackUserId}`
                        + ` (matched by ${refreshed.matchedBy})`
                    );
                    panelState.enemy = { ...panelState.enemy, userId: attackUserId };
                }

                // Re-read gather after the refresh RPCs — must still be the same challenge.
                gather = readEnemyFromGather();
                if (!gather?.enemy?.userId) {
                    throw new Error('Gather closed during target refresh — reopen gather, then Attack.');
                }

                const sendArenaAttack = async (args, label) => {
                    gather = readEnemyFromGather();
                    if (!gather?.enemy?.userId) {
                        return {
                            response: null,
                            error: {
                                name: 'NotAvailable',
                                description: 'Gather challenge closed before arenaAttack',
                            },
                        };
                    }
                    console.log(`[${EXTENSION_NAME}] arenaAttack`, args, {
                        source,
                        label,
                        gatherUserId: gather.enemy.userId,
                        refreshedUserId: attackUserId,
                        matchedBy: refreshed.matchedBy,
                        inRange: refreshed.inRange,
                    });
                    const response = await Send({
                        calls: [{
                            name: 'arenaAttack',
                            args,
                            context: { actionTs: Date.now() },
                            ident: 'body',
                        }],
                    });
                    return { response, error: extractSendError(response) };
                };

                let args = {
                    userId: attackUserId,
                    heroes,
                    pet,
                    favor: normalizeFavor(favor),
                    banners: [banner],
                };

                console.log(
                    `[${EXTENSION_NAME}] v${EXTENSION_VERSION} arenaAttack starting`,
                    { attackUserId, heroes, pet, banner, favorKeys: Object.keys(args.favor || {}) }
                );

                let { response, error: attackError } = await sendArenaAttack(args, 'primary');

                // NotAvailable: close leftover demo, retry equipped banner/favor while gather stays open.
                if (attackError && isNotAvailable(attackError)) {
                    await forceCloseOpenDemoBattle();
                    const safeBanner = resolveBanner(
                        support.userInfo,
                        support.teamBanners,
                        'arena'
                    );
                    const safeFavor = normalizeFavor(pickFavor(heroes, arenaFavor));
                    const retryArgs = {
                        userId: attackUserId,
                        heroes,
                        pet,
                        favor: Object.keys(safeFavor).length ? safeFavor : args.favor,
                        banners: [safeBanner || banner || 1],
                    };
                    console.warn(
                        `[${EXTENSION_NAME}] arenaAttack NotAvailable — retry with safe loadout`,
                        { primary: args, retry: retryArgs, refreshed }
                    );
                    args = retryArgs;
                    ({ response, error: attackError } = await sendArenaAttack(args, 'safe-loadout-retry'));
                }

                // Still NotAvailable: close gather and attack from the fresh list (Auto Daily style).
                if (attackError && isNotAvailable(attackError) && refreshed.onList) {
                    console.warn(
                        `[${EXTENSION_NAME}] arenaAttack still NotAvailable — closing gather and retrying list attack`,
                        { attackUserId, refreshed }
                    );
                    closeGather(gather?.mediator);
                    gather = null;
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    const response2 = await Send({
                        calls: [{
                            name: 'arenaAttack',
                            args,
                            context: { actionTs: Date.now() },
                            ident: 'body',
                        }],
                    });
                    response = response2;
                    attackError = extractSendError(response2);
                    console.log(`[${EXTENSION_NAME}] list-attack retry result:`, attackError || 'ok');
                }

                if (attackError) {
                    const name = attackError.name || 'Unknown';
                    const desc = attackError.description || '';
                    if (isNotAvailable(attackError)) {
                        const gatherStillOpen = !!readEnemyFromGather()?.enemy?.userId;
                        let hint;
                        if (refreshed.inRange === false) {
                            hint = 'Enemy failed arenaCheckTargetRange — refresh Arena list and reopen gather.';
                        } else if (refreshed.onList === false) {
                            hint = 'Enemy missing from fresh arenaFindEnemies — refresh Arena list and reopen gather.';
                        } else if (gatherStillOpen) {
                            hint = 'Gather still open after failed retries — try closing gather and Attack again,'
                                + ' or check peace time / attempts / demo battles.';
                        } else {
                            hint = 'May be peace time, no attempts left, arena locked, or a demo still open.';
                        }
                        throw new Error(
                            `arenaAttack failed: ${name}${desc ? ` - ${desc}` : ''} (${hint})`
                            + ` [v${EXTENSION_VERSION}]`
                        );
                    }
                    throw new Error(
                        `arenaAttack failed: ${name}${desc ? ` - ${desc}` : ''} [v${EXTENSION_VERSION}]`
                    );
                }

                if (gather?.mediator) closeGather(gather.mediator);

                const responseBody = response.results?.[0]?.result?.response
                    || response.results?.[0]?.response
                    || response.results?.[0]?.result
                    || null;
                const win = responseBody?.win;
                const defenceFromFight = extractDefenceFromArenaAttackResponse(responseBody);
                console.log(`[${EXTENSION_NAME}] arenaAttack response:`, responseBody || response);
                console.log(`[${EXTENSION_NAME}] defence from fight:`, defenceFromFight);

                if (Object.keys(defenceFromFight.favor || {}).length && panelState.enemy) {
                    panelState.enemy = {
                        ...panelState.enemy,
                        favor: {
                            ...(panelState.enemy.favor || {}),
                            ...defenceFromFight.favor,
                        },
                        banner: defenceFromFight.banner || panelState.enemy.banner,
                        bannerStones: hasBannerStones(defenceFromFight.bannerStones)
                            ? defenceFromFight.bannerStones
                            : panelState.enemy.bannerStones,
                        pet: defenceFromFight.pet || panelState.enemy.pet,
                    };
                }

                const shouldSimAfterAttack = !usedPriorSimLab || win === false;
                if (shouldSimAfterAttack) {
                    const reason = !usedPriorSimLab
                        ? 'after first attack'
                        : 'after loss';
                    const resultLabel = win === true ? 'Victory' : win === false ? 'Defeat' : 'Attack sent';
                    panelState.attacking = false;
                    panelState.message = `${resultLabel} — starting SimLab ${reason}…`;
                    panelState.status = 'simming';
                    panelState.visible = true;
                    panelController?.render();
                    HWHFuncs.setProgress?.(
                        `${EXTENSION_NAME}: ${resultLabel}, running SimLab…`,
                        true
                    );

                    const simMatch = {
                        myHeroIds: heroes,
                        myPet: pet,
                        myHeroNames: match?.myHeroNames || priorSimLab?.heroNames,
                    };
                    await onSimLabClick(simMatch, source, {
                        forceWhileBusy: true,
                        reason,
                        defenceOverride: {
                            favor: defenceFromFight.favor,
                            banner: defenceFromFight.banner || enemy.banner || 1,
                            bannerStones: defenceFromFight.bannerStones,
                            pet: defenceFromFight.pet || enemy.pet,
                            name: enemy.name,
                            place: enemy.place,
                            power: enemy.power,
                        },
                    });
                    return;
                }

                const msg = win === true ? 'Victory' : win === false ? 'Defeat' : 'Attack sent';
                panelState.message = usedPriorSimLab
                    ? `${msg} (SimLab loadout)`
                    : msg;
                panelState.status = 'done';
                panelState.attacking = false;
                panelState.visible = false;
                panelController?.render();
                HWHFuncs.setProgress?.(`${EXTENSION_NAME}: ${msg}`, false);
            } catch (error) {
                panelState.attacking = false;
                panelState.simming = false;
                throw error;
            }
        }

        function hidePanel() {
            if (!panelState.visible && !panelState.enemy && !panelState.pinned) return;
            panelState.visible = false;
            panelState.pinned = false;
            panelState.enemy = null;
            panelState.counters = null;
            panelState.pickerOpponents = [];
            clearSelection();
            panelState.message = '';
            panelState.status = 'idle';
            panelState.mode = 'arena';
            lastComboKey = null;
            lastRenderSignature = '';
            panelController?.render();
        }

        function enemyFromPickerOpponent(meta) {
            const raw = meta?.raw && typeof meta.raw === 'object' ? meta.raw : meta;
            const heroes = (Array.isArray(meta?.heroes) ? meta.heroes : [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000)
                .slice(0, 5);
            const pet = Number(meta?.pet) || 0;
            const banner = Number(meta?.banner) || 1;
            const favor = {};
            const sourceFavor = raw?.favor && typeof raw.favor === 'object' ? raw.favor : null;
            if (sourceFavor) {
                for (const [key, value] of Object.entries(sourceFavor)) {
                    const heroId = Number(key);
                    const petId = Number(
                        value && typeof value === 'object'
                            ? (value.favorPetId ?? value.petId ?? value.id ?? value.pet)
                            : value
                    );
                    if (heroId > 0 && heroId < 6000 && petId >= 6000 && petId < 7000) {
                        favor[String(heroId)] = petId;
                    }
                }
            }
            return {
                mode: 'arena',
                userId: meta?.userId,
                heroes,
                pet,
                banner,
                favor,
                bannerStones: raw?.bannerStones || raw?.defenceBannerStones || {},
                name: meta?.name || null,
                place: meta?.place ?? null,
                power: meta?.power != null ? Number(meta.power) : null,
                comboKey: buildComboKey(heroes, pet, banner),
                source: 'menu-picker',
            };
        }

        function selectPickerOpponent(meta) {
            const enemy = enemyFromPickerOpponent(meta);
            if (!enemy.userId || enemy.heroes.length !== 5) {
                panelState.status = 'error';
                panelState.message = 'Selected opponent has an incomplete defense';
                panelController?.render(true);
                return;
            }
            panelState.pinned = true;
            showEnemyPanel(enemy, 'arena');
            HWHFuncs.setProgress?.(
                `${EXTENSION_NAME}: counters for ${enemy.name || enemy.userId}`,
                false
            );
        }

        async function openOpponentPicker() {
            panelState.pinned = true;
            panelState.visible = true;
            panelState.mode = 'arena';
            panelState.status = 'loading';
            panelState.message = 'Loading arena top opponents…';
            panelState.enemy = null;
            panelState.counters = null;
            panelState.pickerOpponents = [];
            clearSelection();
            panelController?.render(true);
            setPollDelay(POLL_IDLE_MS);

            try {
                if (typeof training?.getOpponents !== 'function') {
                    throw new Error('Arena Training opponents API unavailable');
                }
                const list = await training.getOpponents(true, {
                    opponentSource: 'topGet',
                    topLimit: COUNTERS_PICKER_LIMIT,
                });
                if (!panelState.pinned) return;
                panelState.pickerOpponents = (Array.isArray(list) ? list : [])
                    .filter((opp) => Array.isArray(opp?.heroes) && opp.heroes.length === 5)
                    .slice(0, COUNTERS_PICKER_LIMIT);
                panelState.status = panelState.pickerOpponents.length ? 'pick' : 'idle';
                panelState.message = panelState.pickerOpponents.length
                    ? 'Pick an opponent to view counters / SimLab / Train'
                    : 'No arena opponents loaded — open Arena gather or try again';
                panelController?.render(true);
                HWHFuncs.setProgress?.(
                    panelState.pickerOpponents.length
                        ? `${EXTENSION_NAME}: pick a top-arena defense`
                        : `${EXTENSION_NAME}: no arena opponents available`,
                    false
                );
            } catch (error) {
                if (!panelState.pinned) return;
                panelState.status = 'error';
                panelState.message = error?.message || 'Failed to load arena opponents';
                panelState.pickerOpponents = [];
                panelController?.render(true);
                HWHFuncs.setProgress?.(
                    `${EXTENSION_NAME}: ${panelState.message}`,
                    false
                );
            }
        }

        function showEnemyPanel(enemy, mode) {
            panelState.visible = true;
            panelState.mode = mode;
            if (enemy?.comboKey !== panelState.enemy?.comboKey) {
                clearSelection();
                panelState.titanDemoResults = {};
            }
            panelState.enemy = enemy;
            // Keep picker list available as a back-reference when pinned from menu.
            if (!panelState.pinned) {
                panelState.pickerOpponents = [];
            }
            const needsFetch = enemy.comboKey !== lastComboKey
                || (!panelState.counters && panelState.status !== 'loading');
            panelController?.render();
            if (needsFetch && Date.now() - lastFetchAt > 250) {
                loadCountersForEnemy(enemy);
            }
        }

        function setPollDelay(nextMs) {
            pollDelayMs = nextMs;
        }

        function schedulePoll(delay = pollDelayMs) {
            if (pollTimer) clearTimeout(pollTimer);
            pollTimer = setTimeout(() => {
                try {
                    tick();
                } catch (error) {
                    console.warn(`[${EXTENSION_NAME}] poll tick failed:`, error);
                } finally {
                    schedulePoll(pollDelayMs);
                }
            }, delay);
        }

        function openCounters() {
            const gather = readEnemyFromGather();
            if (gather?.enemy) {
                panelState.pinned = false;
                const gatherMode = isTitanConquestEnemy(gather.enemy) ? 'titanArena' : 'arena';
                showEnemyPanel({ ...gather.enemy, mode: gatherMode }, gatherMode);
                setPollDelay(POLL_ACTIVE_MS);
                HWHFuncs.setProgress?.(
                    gatherMode === 'titanArena'
                        ? `${EXTENSION_NAME}: Counters — live ToE / titan gather`
                        : `${EXTENSION_NAME}: Counters — live Arena gather`,
                    false
                );
                return;
            }
            const cdTarget = readClanDominationTarget();
            if (cdTarget?.levelId) {
                panelState.pinned = false;
                panelState.mode = 'clanDomination';
                panelState.visible = true;
                panelState.message = `Loading Domination enemy @${cdTarget.levelId}…`;
                panelController?.render(true);
                setPollDelay(POLL_ACTIVE_MS);
                fetchClanDominationEnemy(cdTarget.levelId)
                    .then((enemy) => showEnemyPanel(enemy, 'clanDomination'))
                    .catch((error) => {
                        HWHFuncs.setProgress?.(
                            `${EXTENSION_NAME}: ${error?.message || 'Domination enemy failed'}`,
                            false
                        );
                    });
                return;
            }

            // No live target: toggle closed if the menu-pinned panel is already open.
            if (panelState.pinned && panelState.visible) {
                hidePanel();
                HWHFuncs.setProgress?.(`${EXTENSION_NAME}: Counters closed`, false);
                return;
            }

            openOpponentPicker().catch((error) => {
                console.warn(`[${EXTENSION_NAME}] Counters picker failed:`, error);
            });
        }

        /**
         * Public entry for Auto Daily (and others): run SimLab vs a defender that already
         * includes fight-level favor / flag / slots (gold-quality defense data).
         */
        async function runForDefender(options = {}) {
            const userId = options.userId != null ? String(options.userId) : '';
            if (!userId) throw new Error('SimLab runForDefender: userId required');

            const heroes = (options.heroes || [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000)
                .slice(0, 5);
            if (heroes.length !== 5) throw new Error('SimLab runForDefender: defender needs 5 heroes');

            const myHeroIds = (options.myHeroIds || [])
                .map(Number)
                .filter((id) => id > 0 && id < 6000)
                .slice(0, 5);
            const myPet = Number(options.myPet);
            if (myHeroIds.length !== 5) throw new Error('SimLab runForDefender: attack team needs 5 heroes');
            if (!Number.isFinite(myPet) || myPet < 6000) {
                throw new Error('SimLab runForDefender: attack team needs a pet');
            }

            const pet = Number(options.pet) || 0;
            const banner = Number(options.banner) || 0;
            const favor = options.favor && typeof options.favor === 'object' ? options.favor : {};
            const bannerStones = options.bannerStones && typeof options.bannerStones === 'object'
                ? options.bannerStones
                : {};
            const reason = options.reason || 'after Auto Daily loss';

            panelState.mode = 'arena';
            panelState.visible = true;
            panelState.enemy = {
                mode: 'arena',
                userId,
                heroes,
                pet,
                banner,
                favor,
                bannerStones,
                name: options.name || null,
                place: options.place ?? null,
                power: options.power != null ? Number(options.power) : null,
                comboKey: buildComboKey(heroes, pet, banner),
                source: options.source || 'auto-daily-loss',
            };
            clearSelection();
            panelController?.render();
            setPollDelay(POLL_ACTIVE_MS);

            await onSimLabClick(
                {
                    myHeroIds,
                    myPet,
                    myHeroNames: options.myHeroNames,
                },
                'power',
                {
                    forceWhileBusy: true,
                    reason,
                    defenceOverride: {
                        favor,
                        banner: banner || 1,
                        bannerStones,
                        pet,
                        name: options.name || null,
                        place: options.place ?? null,
                        power: options.power != null ? Number(options.power) : null,
                    },
                }
            );
        }

        /**
         * Auto Daily Arena loss hook: merge fight-level defender detail with the
         * pre-fight lineup, then run SimLab.
         */
        async function runAfterArenaLoss({
            responseBody = null,
            opponent = null,
            attackTeam = null,
            opponentTeamConfig = null,
            reason = 'after Auto Daily loss',
        } = {}) {
            const defence = extractDefenceFromArenaAttackResponse(responseBody);
            const opp = opponent?.opponent || opponent || {};
            const preHeroes = Array.isArray(opponentTeamConfig?.heroes) ? opponentTeamConfig.heroes : [];
            const fightHeroes = Array.isArray(defence?.heroes) ? defence.heroes : [];
            const heroes = (preHeroes.length === 5 ? preHeroes : fightHeroes)
                .map(Number)
                .filter((id) => id > 0 && id < 6000)
                .slice(0, 5);
            if (heroes.length !== 5) {
                throw new Error('SimLab after loss: could not resolve 5 defender heroes');
            }

            const myHeroIds = Array.isArray(attackTeam?.heroes) ? attackTeam.heroes : [];
            const myPet = Number(attackTeam?.pet);
            if (myHeroIds.length !== 5 || !Number.isFinite(myPet) || myPet < 6000) {
                throw new Error('SimLab after loss: attack team incomplete');
            }

            const userId = opp.id ?? opp.userId ?? opponent?.id;
            if (userId == null) {
                throw new Error('SimLab after loss: missing opponent userId');
            }

            const favor = defence?.favor && Object.keys(defence.favor).length
                ? defence.favor
                : (opponentTeamConfig?.favor || {});
            const banner = Number(defence?.banner)
                || Number(opponentTeamConfig?.banner)
                || 1;
            const bannerStones = (defence?.bannerStones && Object.keys(defence.bannerStones).length)
                ? defence.bannerStones
                : (opponentTeamConfig?.bannerStones || {});
            const pet = Number(defence?.pet)
                || Number(opponentTeamConfig?.pet)
                || 0;

            return runForDefender({
                userId,
                heroes,
                pet,
                banner,
                favor,
                bannerStones,
                name: opp.name || opp.nick || null,
                place: opponent?.rank ?? opp.place ?? null,
                power: opp.power ?? opp.teamPower ?? null,
                myHeroIds,
                myPet,
                reason,
                source: 'auto-daily-loss',
            });
        }

        window.AHSimLab = {
            version: EXTENSION_VERSION,
            extractDefenceFromAttackResponse: extractDefenceFromArenaAttackResponse,
            runForDefender,
            runAfterArenaLoss,
            attackTitanArena,
            trainBestTitanPowerCounter,
            resolveToeAttackLineup,
        };

        function tick() {
            if (isBusy()) {
                setPollDelay(POLL_ACTIVE_MS);
                return;
            }

            const gather = readEnemyFromGather();
            if (gather) {
                setPollDelay(POLL_ACTIVE_MS);
                panelState.mode = 'arena';
                panelState.visible = true;
                // Live gather wins over a menu-pinned picker.
                panelState.pinned = false;
                if (!gather.enemy) {
                    panelState.enemy = null;
                    panelState.counters = null;
                    panelState.status = 'error';
                    panelState.message = 'Could not read enemy lineup from gather popup'
                        + ' (heroes or titans)';
                    panelController?.render();
                    return;
                }
                const gatherMode = isTitanConquestEnemy(gather.enemy) ? 'titanArena' : 'arena';
                showEnemyPanel({ ...gather.enemy, mode: gatherMode }, gatherMode);
                return;
            }

            if (isClanDominationMapOpen()) {
                setPollDelay(POLL_ACTIVE_MS);

                // Only show Counters when the attack-target popup is open.
                const cdTarget = readClanDominationTarget();
                if (cdTarget?.enemy) {
                    panelState.pinned = false;
                    showEnemyPanel(cdTarget.enemy, 'clanDomination');
                    return;
                }
                if (cdTarget?.levelId) {
                    panelState.pinned = false;
                    panelState.mode = 'clanDomination';
                    panelState.visible = true;
                    const cached = getCachedClanDominationEnemy(cdTarget.levelId);
                    if (cached) {
                        showEnemyPanel(cached, 'clanDomination');
                        return;
                    }

                    panelState.message = `Loading Domination enemy @${cdTarget.levelId}…`;
                    panelState.status = 'loading';
                    panelController?.render();
                    fetchClanDominationEnemy(cdTarget.levelId)
                        .then((enemy) => {
                            if (isBusy()) return;
                            if (!isClanDominationMapOpen()) return;
                            const still = readClanDominationTarget();
                            if (still?.levelId != null && Number(still.levelId) !== Number(cdTarget.levelId)) return;
                            showEnemyPanel(enemy, 'clanDomination');
                        })
                        .catch((error) => {
                            console.warn(`[${EXTENSION_NAME}] Clan Domination enemy fetch failed:`, error);
                            if (isBusy()) return;
                            panelState.enemy = null;
                            panelState.counters = null;
                            panelState.status = 'error';
                            panelState.message = error?.message || 'Failed to load Domination enemy';
                            panelController?.render();
                        });
                    return;
                }

                // Map/castle open but no attack target — keep a menu-pinned panel.
                if (panelState.pinned) {
                    setPollDelay(POLL_IDLE_MS);
                    return;
                }
                hidePanel();
                return;
            }

            // No gather / CD map: keep menu-pinned Counters open; otherwise hide.
            setPollDelay(POLL_IDLE_MS);
            if (panelState.pinned) {
                return;
            }
            hidePanel();
        }

        installClanDominationEnemyObserver();
        panelController = createPanel();
        schedulePoll(POLL_IDLE_MS);
        const onResize = () => panelController?.place();
        window.addEventListener('resize', onResize);

        window.__ahCounterSuggestTeardown = () => {
            try {
                if (pollTimer) clearTimeout(pollTimer);
                pollTimer = null;
                stopTrainStatusPolling();
                window.removeEventListener('resize', onResize);
                document.getElementById(HOST_ID)?.remove();
                if (typeof window.__ahCounterSuggestCdRestore === 'function') {
                    window.__ahCounterSuggestCdRestore();
                }
            } catch (error) {
                console.warn(`[${EXTENSION_NAME}] instance teardown error:`, error);
            }
            if (window.AHSimLab?.version === EXTENSION_VERSION) {
                delete window.AHSimLab;
            }
            delete window.__ahCounterSuggestTeardown;
        };

        function scheduleToeHookWarmup() {
            let attempts = 0;
            const tick = () => {
                installToeAutoSubmit();
                const Thread = findClass('game.battle.controller.thread.TitanArenaBattleThread');
                if (Thread?.prototype?.__ahToeDriveVer === TOE_DRIVE_VER || attempts >= 120) return;
                attempts += 1;
                setTimeout(tick, 500);
            };
            tick();
        }
        scheduleToeHookWarmup();

        console.log(`${EXTENSION_NAME}: polling for ${POPUP_CLASS}, ${CD_ATTACK_POPUP_CLASS}, and ${CD_MAP_POPUP_CLASS} (observe getEnemyTeams); AHSimLab API ready`);
        return {
            openCounters,
            isActiveWork: isBusy,
            cancelActiveWork,
            setTitanTrainingPage(page) {
                titanTrainingPageRef = page || null;
            },
        };
    }

    const reseedApi = {
        getTestFightCount,
        calcBattleCopy,
        runLocalSeededDemo,
    };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = reseedApi;
    }
    if (typeof process !== 'undefined' && process.release?.name === 'node') {
        globalThis.__arenaTrainingReseedTest = reseedApi;
    }
})();
