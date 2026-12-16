#!/usr/bin/env node
/**
 * Local bridge server for Cursor -> Hero Wars (LLMHWH).
 *
 * Usage:
 *   npm install
 *   node llm-bridge-server.mjs
 *
 * Environment:
 *   DATABASE_URL=postgresql://user:pass@localhost:5432/autohero
 *
 * Cursor / shell:
 *   curl http://127.0.0.1:9876/health
 *   curl -X POST http://127.0.0.1:9876/run -H "Content-Type: application/json" -d "{\"method\":\"getUserInfo\",\"args\":[]}"
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    initDatabase,
    saveTrainingRound,
    getTrainingSummary,
    getMatchups,
    getTrainingResults,
    getTrainingResultCount,
    getTrainingResultStats,
    getTrainingTesters,
    getOpponentSkipCheck,
    getUserCounterSkipCheck,
    getTrainingCounters,
    getSimLabRounds,
    getSimLabRoundCount,
    getSimLabRoundBySession,
    getSimLabGroupDetail,
    getSimLabBestForCombo,
    getSimLabOptionsForCombo,
    getSimLabTesters,
    groupSimLabRoundsByTarget,
    getMetaTeamSnapshots,
    getMetaTeamSnapshotById,
    getMetaTeamCountForSnapshot,
    getMetaTeamsForSnapshot,
    getMetaTeamCandidates,
    getDatabaseStatus,
    saveTitanTrainingRun,
    getTitanTrainingResults,
    getTitanTrainingResultCount,
    getTitanTrainingTesters,
    getTitanTrainingCounters,
    getTitanTrainingInsights,
    getTitanTrainingRecentRun,
    closeDatabase,
} from './training-db.mjs';
import {
    formatTrainingResultRow,
    renderTrainingResultsPage,
    renderSimLabPage,
    renderSimLabDetailPage,
    renderMetaTeamsPage,
    renderHwdailyTitanTeamsPage,
    renderTitanTrainingViewPage,
    parseHeroFilterParams,
    parseTitanTeamFilters,
} from './training-view.mjs';
import { ICONS_DIR, LOCAL_ICON_WEB_PATH } from './hero-icons.mjs';

const PORT = 9876;
const HOST = '127.0.0.1';
const DEFAULT_TIMEOUT_MS = 120000;
const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));

let commandQueue = [];
let lastBrowserPollAt = 0;
const waiters = new Map();
let databaseReady = false;

function sendJson(res, status, body) {
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end(JSON.stringify(body));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', chunk => { data += chunk; });
        req.on('end', () => {
            if (!data) return resolve({});
            try {
                resolve(JSON.parse(data));
            } catch (e) {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function isBrowserConnected() {
    return Date.now() - lastBrowserPollAt < 5000;
}

function serveCachedIcon(req, res, url) {
    if (req.method !== 'GET' || !url.pathname.startsWith(`${LOCAL_ICON_WEB_PATH}/`)) {
        return false;
    }

    const filename = decodeURIComponent(url.pathname.slice(`${LOCAL_ICON_WEB_PATH}/`.length));
    if (!filename || filename.includes('/') || filename.includes('..') || !/^[\w-]+\.png$/i.test(filename)) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Invalid icon path');
        return true;
    }

    const filePath = path.join(ICONS_DIR, filename);
    const resolvedDir = path.resolve(ICONS_DIR);
    if (!path.resolve(filePath).startsWith(resolvedDir)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return true;
    }

    if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Icon not found');
        return true;
    }

    res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=604800',
        'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
}

function listRepoUserscripts() {
    return fs.readdirSync(REPO_ROOT)
        .filter((name) => name.endsWith('.user.js'))
        .sort((a, b) => a.localeCompare(b));
}

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Read Tampermonkey @version from the userscript header (first few KB). */
function readUserscriptVersion(filePath) {
    try {
        const head = fs.readFileSync(filePath, 'utf8').slice(0, 8192);
        const match = head.match(/^\s*\/\/\s*@version\s+(\S+)/m);
        return match ? match[1].trim() : '—';
    } catch {
        return '—';
    }
}

/** Tampermonkey dev: GET /scripts index; GET /scripts/<name>.user.js from repo root (no cache). */
function serveUserscriptIndex(req, res, url) {
    if (req.method !== 'GET' || (url.pathname !== '/scripts' && url.pathname !== '/scripts/')) {
        return false;
    }

    const files = listRepoUserscripts();
    const rows = files.map((name) => {
        const href = `/scripts/${encodeURIComponent(name)}`;
        const filePath = path.join(REPO_ROOT, name);
        const version = readUserscriptVersion(filePath);
        return `<tr><td><a href="${href}">${escapeHtml(name)}</a></td><td><code>${escapeHtml(version)}</code></td></tr>`;
    }).join('\n');

    const html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><title>AutoHero userscripts</title>
<style>
body{font-family:system-ui,sans-serif;margin:1.5rem;max-width:960px}
code{font-size:0.85em;word-break:break-all}
table{border-collapse:collapse;width:100%;margin-top:1rem}
th,td{border:1px solid #ccc;padding:0.4rem 0.6rem;text-align:left;vertical-align:top}
th{background:#f4f4f4}
</style>
</head><body>
<h1>Local userscripts</h1>
<p>Served from repo root with <code>Cache-Control: no-store</code>. Use these URLs in Tampermonkey <code>@updateURL</code> / <code>@downloadURL</code> while developing.</p>
<p>${files.length} script(s) · bridge <a href="/health">/health</a> · <a href="/training">training</a></p>
<p><strong>Dev update:</strong> click a script link below → Tampermonkey shows <em>Install</em>/<em>Update</em> on the extension icon → confirm → hard-refresh Hero Wars.</p>
<p>Quick: <a href="/scripts/HeroWarsHelper%20-%20Auto%20Daily%20Extension.user.js">Auto Daily</a> · <a href="/scripts/Arena%20Training%20HwH%20Ext.user.js">Arena Training</a></p>
<table>
<thead><tr><th>File</th><th>Version</th></tr></thead>
<tbody>
${rows || '<tr><td colspan="2">No <code>.user.js</code> files in repo root.</td></tr>'}
</tbody>
</table>
</body></html>`;

    res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(html);
    return true;
}

function serveUserscript(req, res, url) {
    if (req.method !== 'GET' || !url.pathname.startsWith('/scripts/')) {
        return false;
    }

    const raw = decodeURIComponent(url.pathname.slice('/scripts/'.length));
    if (!raw || raw.includes('/') || raw.includes('..') || !raw.endsWith('.user.js')) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Invalid script path');
        return true;
    }

    const filePath = path.join(REPO_ROOT, raw);
    const resolvedRoot = path.resolve(REPO_ROOT);
    if (!path.resolve(filePath).startsWith(resolvedRoot)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return true;
    }

    if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Script not found');
        return true;
    }

    res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
    }

    try {
        const url = new URL(req.url, `http://${HOST}`);

        if (serveCachedIcon(req, res, url)) {
            return;
        }

        if (serveUserscriptIndex(req, res, url)) {
            return;
        }

        if (serveUserscript(req, res, url)) {
            return;
        }

        if (req.method === 'GET' && url.pathname === '/health') {
            return sendJson(res, 200, {
                ok: true,
                browserConnected: isBrowserConnected(),
                lastBrowserPollAt,
                queuedCommands: commandQueue.length,
                port: PORT,
                database: getDatabaseStatus(),
            });
        }

        if (req.method === 'GET' && url.pathname === '/poll') {
            lastBrowserPollAt = Date.now();
            if (commandQueue.length > 0) {
                const command = commandQueue.shift();
                return sendJson(res, 200, command);
            }
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
            });
            return res.end();
        }

        if (req.method === 'GET' && (
            url.pathname === '/'
            || url.pathname === '/training'
            || url.pathname === '/training/view'
        )) {
            if (!databaseReady) {
                res.writeHead(503, { 'Content-Type': 'text/plain' });
                return res.end('Database not ready');
            }
            const comboKey = url.searchParams.get('comboKey') || undefined;
            const opponentHeroIds = parseHeroFilterParams(url.searchParams, 'opponentHero');
            const myHeroIds = parseHeroFilterParams(url.searchParams, 'myHero');
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || undefined;
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const limitParam = url.searchParams.get('limit');
            const pageSize = limitParam == null ? 100 : Math.max(0, Number(limitParam) || 0);
            const sort = url.searchParams.get('sort') || 'when';
            const order = url.searchParams.get('order') || 'desc';
            const filterArgs = { comboKey, opponentHeroIds, myHeroIds, testerUserId, sort, order };
            try {
                const [rows, summary, total, stats, testers] = await Promise.all([
                    getTrainingResults({
                        ...filterArgs,
                        offset,
                        limit: pageSize > 0 ? pageSize : undefined,
                    }),
                    getTrainingSummary(),
                    getTrainingResultCount(filterArgs),
                    getTrainingResultStats(filterArgs),
                    getTrainingTesters(),
                ]);
                const results = rows.map(formatTrainingResultRow);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(renderTrainingResultsPage(results, summary, {
                    total,
                    offset,
                    pageSize: pageSize > 0 ? pageSize : total,
                    comboKey,
                    opponentHeroIds,
                    myHeroIds,
                    testerUserId,
                    testers,
                    stats,
                    sort,
                    order,
                }));
            } catch (error) {
                console.error('[training/view] failed:', error);
                return sendJson(res, 500, {
                    ok: false,
                    error: error?.message || String(error),
                });
            }
        }

        if (req.method === 'GET' && url.pathname === '/training/simlab-view') {
            if (!databaseReady) {
                res.writeHead(503, { 'Content-Type': 'text/plain' });
                return res.end('Database not ready');
            }
            const groupId = url.searchParams.get('groupId')
                || url.searchParams.get('sessionId')
                || undefined;
            const opponentHeroIds = parseHeroFilterParams(url.searchParams, 'opponentHero');
            const myHeroIds = parseHeroFilterParams(url.searchParams, 'myHero');
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || undefined;
            try {
                if (groupId) {
                    const detail = await getSimLabGroupDetail(groupId);
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    return res.end(renderSimLabDetailPage(detail, { minWinRate: 90 }));
                }

                const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
                const limitParam = url.searchParams.get('limit');
                const pageSize = limitParam == null ? 100 : Math.max(0, Number(limitParam) || 0);
                const filterArgs = { testerUserId, opponentHeroIds, myHeroIds };
                const [rounds, total, testers] = await Promise.all([
                    getSimLabRounds({
                        ...filterArgs,
                        offset,
                        limit: pageSize > 0 ? pageSize : 500,
                    }),
                    getSimLabRoundCount(filterArgs),
                    getSimLabTesters(),
                ]);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(renderSimLabPage(rounds, {
                    total,
                    offset,
                    pageSize: pageSize > 0 ? pageSize : total,
                    minWinRate: 90,
                    testerUserId,
                    opponentHeroIds,
                    myHeroIds,
                    testers,
                }));
            } catch (error) {
                console.error('[training/simlab-view] failed:', error);
                return sendJson(res, 500, {
                    ok: false,
                    error: error?.message || String(error),
                });
            }
        }

        if (req.method === 'GET' && url.pathname === '/training/simlab') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const groupId = url.searchParams.get('groupId') || undefined;
            const sessionId = url.searchParams.get('sessionId') || undefined;
            const comboKey = url.searchParams.get('comboKey') || undefined;
            if (groupId) {
                const detail = await getSimLabGroupDetail(groupId);
                if (!detail) {
                    return sendJson(res, 404, { ok: false, error: 'SimLab group not found' });
                }
                return sendJson(res, 200, { ok: true, ...detail });
            }
            if (sessionId) {
                const round = await getSimLabRoundBySession(sessionId);
                if (!round) {
                    return sendJson(res, 404, { ok: false, error: 'SimLab session not found' });
                }
                return sendJson(res, 200, { ok: true, round });
            }
            if (comboKey) {
                const testerUserId = url.searchParams.get('tester')
                    || url.searchParams.get('testerUserId')
                    || undefined;
                const maxAgeDays = Number(url.searchParams.get('maxAgeDays'));
                const limit = Number(url.searchParams.get('limit'));
                const lookup = await getSimLabOptionsForCombo({
                    comboKey,
                    testerUserId,
                    maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 30,
                    limit: Number.isFinite(limit) && limit > 0 ? limit : 8,
                });
                return sendJson(res, 200, lookup);
            }
            const limit = Number(url.searchParams.get('limit'));
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const opponentHeroIds = parseHeroFilterParams(url.searchParams, 'opponentHero');
            const myHeroIds = parseHeroFilterParams(url.searchParams, 'myHero');
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || undefined;
            const filterArgs = { testerUserId, opponentHeroIds, myHeroIds };
            const [rounds, total] = await Promise.all([
                getSimLabRounds({
                    ...filterArgs,
                    offset,
                    limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
                }),
                getSimLabRoundCount(filterArgs),
            ]);
            const groups = groupSimLabRoundsByTarget(rounds);
            return sendJson(res, 200, {
                ok: true,
                total,
                offset,
                rounds,
                groups,
                filters: { testerUserId: testerUserId || null, opponentHeroIds, myHeroIds },
            });
        }

        if (req.method === 'GET' && url.pathname === '/training/results') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const comboKey = url.searchParams.get('comboKey') || undefined;
            const opponentHeroIds = parseHeroFilterParams(url.searchParams, 'opponentHero');
            const myHeroIds = parseHeroFilterParams(url.searchParams, 'myHero');
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || undefined;
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const limitParam = url.searchParams.get('limit');
            const limit = limitParam == null ? 100 : Math.max(0, Number(limitParam) || 0);
            const filterArgs = { comboKey, opponentHeroIds, myHeroIds, testerUserId };
            const [rows, total] = await Promise.all([
                getTrainingResults({
                    ...filterArgs,
                    offset,
                    limit: limit > 0 ? limit : undefined,
                }),
                getTrainingResultCount(filterArgs),
            ]);
            const results = rows.map(formatTrainingResultRow);
            return sendJson(res, 200, {
                ok: true,
                count: results.length,
                total,
                offset,
                limit: limit > 0 ? limit : total,
                filters: {
                    opponentHeroIds,
                    myHeroIds,
                    testerUserId,
                },
                results,
            });
        }

        if (req.method === 'GET' && url.pathname === '/training/skip-check') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const comboKey = url.searchParams.get('comboKey');
            if (!comboKey) {
                return sendJson(res, 400, { ok: false, error: 'comboKey query param is required' });
            }
            const maxAgeDays = Number(url.searchParams.get('maxAgeDays')) || 30;
            const mode = url.searchParams.get('mode') || 'max';

            if (mode === 'user') {
                const testerUserId = url.searchParams.get('testerUserId');
                const myHeroIds = parseHeroFilterParams(url.searchParams, 'myHero');
                const myPet = Number(url.searchParams.get('myPet')) || undefined;
                const skip = await getUserCounterSkipCheck({
                    comboKey,
                    testerUserId,
                    myHeroIds,
                    myPet,
                    maxAgeDays,
                });
                return sendJson(res, 200, { ok: true, ...skip });
            }

            const minWinRate = Number(url.searchParams.get('minWinRate')) || 90;
            const opponentHeroIds = parseHeroFilterParams(url.searchParams, 'opponentHero');
            const skip = await getOpponentSkipCheck({
                comboKey,
                opponentHeroIds,
                minWinRate,
                maxAgeDays,
            });
            return sendJson(res, 200, { ok: true, ...skip });
        }

        if (req.method === 'GET' && url.pathname === '/training/counters') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const comboKey = url.searchParams.get('comboKey');
            if (!comboKey) {
                return sendJson(res, 400, { ok: false, error: 'comboKey query param is required' });
            }
            const testerUserId = url.searchParams.get('testerUserId')
                || url.searchParams.get('tester')
                || undefined;
            const minWinRate = Number(url.searchParams.get('minWinRate'));
            const maxAgeDays = Number(url.searchParams.get('maxAgeDays'));
            const counters = await getTrainingCounters({
                comboKey,
                testerUserId,
                minWinRate: Number.isFinite(minWinRate) && minWinRate > 0 ? minWinRate : 50,
                maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 30,
            });
            return sendJson(res, 200, counters);
        }

        if (req.method === 'GET' && url.pathname === '/training/titan/recent-run') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready',
                    database: getDatabaseStatus(),
                });
            }
            const comboToIds = (key) => {
                const raw = String(key || '').replace(/^titan:/, '');
                const ids = raw.split(',').map(Number).filter((id) => id >= 4000 && id < 5000);
                return [...new Set(ids)].sort((a, b) => a - b);
            };
            const defenderTitanIds = comboToIds(url.searchParams.get('defenseKey') || url.searchParams.get('defense'));
            const attackTitanIds = comboToIds(url.searchParams.get('attackKey') || url.searchParams.get('attack'));
            const attackMaxUpgrade = ['1', 'true', 'yes'].includes(
                String(url.searchParams.get('attackMaxUpgrade') || '').toLowerCase()
            );
            const maxAgeDays = Number(url.searchParams.get('maxAgeDays'));
            const testerUserId = url.searchParams.get('testerUserId')
                || url.searchParams.get('tester')
                || undefined;
            const payload = await getTitanTrainingRecentRun({
                defenderTitanIds,
                attackTitanIds,
                attackMaxUpgrade,
                testerUserId,
                maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 7,
            });
            return sendJson(res, payload.ok === false ? 400 : 200, payload);
        }

        if (req.method === 'GET' && url.pathname === '/training/titan/counters') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready',
                    database: getDatabaseStatus(),
                });
            }
            const comboKey = url.searchParams.get('comboKey') || '';
            const testerUserId = url.searchParams.get('testerUserId')
                || url.searchParams.get('tester')
                || undefined;
            const minWinRate = Number(url.searchParams.get('minWinRate'));
            const limit = Number(url.searchParams.get('limit'));
            const counters = await getTitanTrainingCounters({
                comboKey,
                testerUserId,
                minWinRate: Number.isFinite(minWinRate) && minWinRate > 0 ? minWinRate : 90,
                limit: Number.isFinite(limit) && limit > 0 ? limit : 24,
            });
            return sendJson(res, counters.ok === false ? 400 : 200, counters);
        }

        if (req.method === 'GET' && url.pathname === '/training/titan-results') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready',
                    database: getDatabaseStatus(),
                });
            }
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const limitParam = url.searchParams.get('limit');
            const limit = limitParam == null ? 100 : Math.max(0, Number(limitParam) || 0);
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || undefined;
            const { defenderTitanIds, attackTitanIds } = parseTitanTeamFilters(url.searchParams);
            const [rows, total] = await Promise.all([
                getTitanTrainingResults({
                    offset,
                    limit: limit > 0 ? limit : undefined,
                    testerUserId,
                    defenderTitanIds,
                    attackTitanIds,
                }),
                getTitanTrainingResultCount({ testerUserId, defenderTitanIds, attackTitanIds }),
            ]);
            return sendJson(res, 200, {
                ok: true,
                total,
                offset,
                testerUserId: testerUserId || null,
                defenderTitanIds,
                attackTitanIds,
                results: rows,
            });
        }

        if (req.method === 'POST' && url.pathname === '/training/titan/save') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const body = await readBody(req);
            const saved = await saveTitanTrainingRun(body);
            return sendJson(res, 200, { ok: true, ...saved });
        }

        if (req.method === 'GET' && url.pathname === '/training/titan-view') {
            let teams = [];
            try {
                const embedPath = path.join(process.cwd(), 'hwdaily-titan-teams.embed.json');
                teams = JSON.parse(fs.readFileSync(embedPath, 'utf8'));
            } catch (error) {
                console.warn('[training/titan-view] embed load failed:', error.message);
            }
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const limitParam = url.searchParams.get('limit');
            const pageSize = limitParam == null ? 100 : Math.max(0, Number(limitParam) || 0);
            const testerUserId = url.searchParams.get('tester')
                || url.searchParams.get('testerUserId')
                || '';
            const sort = url.searchParams.get('sort') || 'when';
            const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc';
            const { defenderTitanIds, attackTitanIds } = parseTitanTeamFilters(url.searchParams);
            let rows = [];
            let total = 0;
            let testers = [];
            let stats = { minWinRate: 90, topTeams: [], topTitans: [] };
            if (databaseReady) {
                try {
                    const filter = {
                        testerUserId: testerUserId || undefined,
                        defenderTitanIds,
                        attackTitanIds,
                        logOnly: true,
                    };
                    [rows, total, testers, stats] = await Promise.all([
                        getTitanTrainingResults({
                            ...filter,
                            offset,
                            limit: pageSize > 0 ? pageSize : undefined,
                            sort,
                            order,
                        }),
                        getTitanTrainingResultCount(filter),
                        getTitanTrainingTesters(),
                        getTitanTrainingInsights(filter),
                    ]);
                } catch (error) {
                    console.warn('[training/titan-view] DB read failed:', error.message);
                }
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(renderTitanTrainingViewPage(rows, teams, {
                total,
                offset,
                pageSize: pageSize > 0 ? pageSize : total,
                testerUserId,
                testers,
                defenderTitanIds,
                attackTitanIds,
                stats,
                sort,
                order,
            }));
        }

        if (req.method === 'GET' && url.pathname === '/training/meta-view') {
            if (!databaseReady) {
                res.writeHead(503, { 'Content-Type': 'text/plain' });
                return res.end('Database not ready');
            }

            const snapshots = await getMetaTeamSnapshots({ limit: 50 });
            if (!snapshots.length) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(renderMetaTeamsPage([], null, [], { total: 0 }));
            }

            const requestedId = Number(url.searchParams.get('snapshotId'));
            const snapshot = requestedId
                ? await getMetaTeamSnapshotById(requestedId)
                : snapshots[0];
            if (!snapshot) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                return res.end('Snapshot not found');
            }

            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const limitParam = url.searchParams.get('limit');
            const pageSize = limitParam == null ? 500 : Math.max(0, Number(limitParam) || 0);
            const [teams, total] = await Promise.all([
                getMetaTeamsForSnapshot(snapshot.id, {
                    offset,
                    limit: pageSize > 0 ? pageSize : undefined,
                }),
                getMetaTeamCountForSnapshot(snapshot.id),
            ]);

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(renderMetaTeamsPage(teams, snapshot, snapshots, {
                total,
                offset,
                pageSize: pageSize > 0 ? pageSize : total,
            }));
        }

        if (req.method === 'GET' && url.pathname === '/training/meta-candidates') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const snapshotId = Number(url.searchParams.get('snapshotId')) || undefined;
            const limitParam = url.searchParams.get('limit');
            const limit = limitParam == null ? undefined : Math.max(0, Number(limitParam) || 0);
            const result = await getMetaTeamCandidates({
                snapshotId,
                limit: limit > 0 ? limit : undefined,
            });
            return sendJson(res, 200, {
                ok: true,
                snapshotId: result.snapshotId,
                count: result.candidates.length,
                candidates: result.candidates,
            });
        }

        if (req.method === 'GET' && url.pathname === '/training/meta-snapshots') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const limit = Number(url.searchParams.get('limit')) || 20;
            const snapshots = await getMetaTeamSnapshots({ limit });
            return sendJson(res, 200, { ok: true, count: snapshots.length, snapshots });
        }

        if (req.method === 'GET' && url.pathname === '/training/meta-teams') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const snapshotId = Number(url.searchParams.get('snapshotId'));
            if (!snapshotId) {
                return sendJson(res, 400, { ok: false, error: 'snapshotId query param is required' });
            }
            const limit = Number(url.searchParams.get('limit')) || 500;
            const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
            const teams = await getMetaTeamsForSnapshot(snapshotId, { limit, offset });
            return sendJson(res, 200, { ok: true, snapshotId, count: teams.length, teams });
        }

        if (req.method === 'GET' && url.pathname === '/training/matchups') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const comboKey = url.searchParams.get('comboKey') || undefined;
            const limit = Number(url.searchParams.get('limit')) || 50;
            const matchups = await getMatchups({ comboKey, limit });
            return sendJson(res, 200, { ok: true, matchups });
        }

        if (req.method === 'GET' && url.pathname === '/training/summary') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const summary = await getTrainingSummary();
            return sendJson(res, 200, { ok: true, ...summary });
        }

        if (req.method === 'POST' && url.pathname === '/training/save') {
            if (!databaseReady) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Database not ready. Check DATABASE_URL and PostgreSQL.',
                    database: getDatabaseStatus(),
                });
            }
            const body = await readBody(req);
            const saved = await saveTrainingRound(body);
            return sendJson(res, 200, { ok: true, ...saved });
        }

        if (req.method === 'POST' && url.pathname === '/result') {
            const body = await readBody(req);
            const waiter = waiters.get(body.id);
            if (waiter) {
                clearTimeout(waiter.timer);
                waiters.delete(body.id);
                waiter.resolve(body);
            }
            return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && url.pathname === '/run') {
            const body = await readBody(req);
            const method = body.method;
            const args = Array.isArray(body.args) ? body.args : [];
            const timeoutMs = Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : DEFAULT_TIMEOUT_MS;

            if (!method || typeof method !== 'string') {
                return sendJson(res, 400, { ok: false, error: 'method is required' });
            }

            if (!isBrowserConnected()) {
                return sendJson(res, 503, {
                    ok: false,
                    error: 'Browser bridge not connected. Open Hero Wars with LLM Controller loaded.',
                });
            }

            const id = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const command = { id, method, args };

            const resultPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    waiters.delete(id);
                    commandQueue = commandQueue.filter(c => c.id !== id);
                    reject(new Error(`Command timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                waiters.set(id, { resolve, reject, timer });
            });

            commandQueue.push(command);

            try {
                const result = await resultPromise;
                if (!result.ok) {
                    return sendJson(res, 500, { ok: false, error: result.error || 'Command failed', id });
                }
                return sendJson(res, 200, { ok: true, id, result: result.result });
            } catch (e) {
                return sendJson(res, 504, { ok: false, error: e.message, id });
            }
        }

        sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (e) {
        sendJson(res, 500, { ok: false, error: e.message });
    }
});

async function startServer() {
    try {
        await initDatabase();
        databaseReady = true;
        console.log('PostgreSQL connected:', getDatabaseStatus().url);
    } catch (error) {
        databaseReady = false;
        console.error('PostgreSQL init failed:', error.message);
        console.error('Set DATABASE_URL or start PostgreSQL, then restart the bridge.');
    }

    server.on('error', (error) => {
        console.error('Bridge server error:', error.message);
        process.exit(1);
    });

    server.listen(PORT, HOST, () => {
        console.log(`LLM bridge listening on http://${HOST}:${PORT}`);
        console.log(`Userscripts (Tampermonkey): GET /scripts (index), GET /scripts/<file>.user.js (repo root, no-cache)`);
        console.log('Arena training: GET /training, /training/view, /training/titan-view (HTML), /training/titan-results (JSON), POST /training/titan/save, /training/simlab-view, /training/meta-view, /training/results, /training/counters');
        console.log('Waiting for Hero Wars tab (LLM Controller) to poll /poll ...');
    });
}

startServer();

process.on('SIGINT', async () => {
    await closeDatabase();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await closeDatabase();
    process.exit(0);
});
